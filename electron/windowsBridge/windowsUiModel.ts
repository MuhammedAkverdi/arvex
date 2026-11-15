import { boundText } from './windowsBackendProtocol';
import type { UiElementQuery, UiReadLimits } from './windowsBackendTypes';

/**
 * Pure model for v0.5.0C1 (Windows UI read). No I/O. Everything returned to callers passes
 * through here: bounded, control-character-free, and with secure-field values stripped.
 */

export const DEFAULT_UI_LIMITS: UiReadLimits = {
  maxDepth: 8,
  maxElements: 300,
  maxNameChars: 200,
  maxValueChars: 500,
  snapshotTimeoutMs: 15_000,
};

/** Hard ceilings: configuration can lower these limits but never exceed them. */
export const UI_LIMIT_CEILINGS: UiReadLimits = {
  maxDepth: 20,
  maxElements: 1_000,
  maxNameChars: 400,
  maxValueChars: 2_000,
  snapshotTimeoutMs: 30_000,
};

export function resolveUiLimits(overrides: Partial<UiReadLimits> = {}): UiReadLimits {
  const merged = { ...DEFAULT_UI_LIMITS, ...overrides };
  const clamp = (value: number, ceiling: number, fallback: number): number =>
    Number.isFinite(value) && value >= 1 ? Math.min(Math.floor(value), ceiling) : fallback;
  return {
    maxDepth: clamp(merged.maxDepth, UI_LIMIT_CEILINGS.maxDepth, DEFAULT_UI_LIMITS.maxDepth),
    maxElements: clamp(merged.maxElements, UI_LIMIT_CEILINGS.maxElements, DEFAULT_UI_LIMITS.maxElements),
    maxNameChars: clamp(merged.maxNameChars, UI_LIMIT_CEILINGS.maxNameChars, DEFAULT_UI_LIMITS.maxNameChars),
    maxValueChars: clamp(merged.maxValueChars, UI_LIMIT_CEILINGS.maxValueChars, DEFAULT_UI_LIMITS.maxValueChars),
    snapshotTimeoutMs: clamp(merged.snapshotTimeoutMs, UI_LIMIT_CEILINGS.snapshotTimeoutMs, DEFAULT_UI_LIMITS.snapshotTimeoutMs),
  };
}

const ROLE_PATTERN = /^[A-Za-z][A-Za-z0-9 ._-]{0,39}$/;
const BACKEND_ID_PATTERN = /^\d{1,9}$/;

/** Same normalisation for everything that compares or returns a role/name. */
export function sanitizeRole(raw: unknown): string {
  const rawRole = typeof raw === 'string' ? boundText(raw, 40) : '';
  return ROLE_PATTERN.test(rawRole) ? rawRole : 'Unknown';
}

export function sanitizeName(raw: unknown, maxChars: number): string {
  return boundText(raw, maxChars);
}

/**
 * Roles whose text content could be a secret. The backend exposes no IsPassword flag, so
 * detection is ARVEX-side and deliberately conservative (false positives only hide a value).
 */
const TEXT_INPUT_ROLES: ReadonlySet<string> = new Set(['edit', 'document', 'combobox', 'spinner']);
const SENSITIVE_NAME = /pass(word|wd|code|phrase)?|pwd|parola|[sş]ifre|passwort|contrase[nñ]a|secret|\bpin\b|cvv|cvc|token|\botp\b|api[\s_-]?key/i;
const MASK_ONLY = /^[•●○·∙*]+$/;

export function isSensitiveInput(role: string, name: string, value: string | undefined): boolean {
  if (!TEXT_INPUT_ROLES.has(role.toLowerCase())) return false;
  if (SENSITIVE_NAME.test(name)) return true;
  return value !== undefined && value.length > 0 && MASK_ONLY.test(value);
}

/** One node of the bounded, flattened tree. Internal: carries the path used for identity. */
export interface FlatUiNode {
  role: string;
  name: string;
  value?: string;
  valueTruncated?: true;
  enabled?: boolean;
  isPassword?: true;
  depth: number;
  /** Index of the parent in the flattened list, or -1 for a root. */
  parentIndex: number;
  /** Structural identity independent of backend ids: role:name#ordinal per ancestor. */
  pathKey: string;
  /**
   * INTERNAL, never returned to callers. The backend's positional id in THIS observation; only
   * valid for an interaction issued under the UI lock right after this exact snapshot.
   */
  backendId?: string;
  /** INTERNAL. Backend click point, used only for a visibility check; never returned or sent back. */
  clickPoint?: { x: number; y: number };
  /** Another sibling shares this role+name: identity could drift, so it is not actionable. */
  duplicateSiblings?: true;
}

export interface FlattenResult {
  nodes: FlatUiNode[];
  truncated: boolean;
  backendElementCount: number | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Flattens the backend tree (`[{ id, name, type, enabled, value?, children? }]`) into a bounded
 * list. Backend ids are intentionally ignored: they are positional and clobbered by any later
 * observation, so they are never used as identity or sent back to the backend.
 */
export function flattenUiTree(tree: unknown, limits: UiReadLimits, backendElementCount: number | null = null): FlattenResult {
  const nodes: FlatUiNode[] = [];
  let truncated = false;

  const visitSiblings = (siblings: unknown[], depth: number, parentIndex: number, parentPath: string): void => {
    const ordinals = new Map<string, number>();
    // Count same role+name siblings over the WHOLE sibling list (independent of any element cut).
    const groupCounts = new Map<string, number>();
    for (const raw of siblings) {
      if (!isRecord(raw)) continue;
      const key = `${sanitizeRole(raw.type)}\u0000${depth === 0 ? '' : sanitizeName(raw.name, limits.maxNameChars)}`;
      groupCounts.set(key, (groupCounts.get(key) ?? 0) + 1);
    }
    for (const raw of siblings) {
      if (!isRecord(raw)) continue;
      if (nodes.length >= limits.maxElements) {
        truncated = true;
        return;
      }
      const role = sanitizeRole(raw.type);
      const name = sanitizeName(raw.name, limits.maxNameChars);
      const rawValue = typeof raw.value === 'string' ? raw.value : undefined;

      const node: FlatUiNode = { role, name, depth, parentIndex, pathKey: '' };
      // The window's own title changes (e.g. unsaved marker); it must not affect identity.
      const nameForKey = depth === 0 ? '' : name;
      const ordinalKey = `${role}\u0000${nameForKey}`;
      const ordinal = ordinals.get(ordinalKey) ?? 0;
      ordinals.set(ordinalKey, ordinal + 1);
      node.pathKey = `${parentPath}/${role}:${nameForKey}#${ordinal}`;
      if ((groupCounts.get(ordinalKey) ?? 0) > 1) node.duplicateSiblings = true;

      const rawId = typeof raw.id === 'number' ? String(raw.id) : raw.id;
      if (typeof rawId === 'string' && BACKEND_ID_PATTERN.test(rawId)) node.backendId = rawId;
      if (Array.isArray(raw.click) && raw.click.length >= 2) {
        const [x, y] = raw.click;
        if (typeof x === 'number' && typeof y === 'number' && Number.isFinite(x) && Number.isFinite(y)) node.clickPoint = { x, y };
      }

      if (typeof raw.enabled === 'boolean') node.enabled = raw.enabled;

      if (rawValue !== undefined) {
        if (isSensitiveInput(role, name, rawValue)) {
          node.isPassword = true; // value is dropped, never returned
        } else {
          const cleaned = boundText(rawValue, limits.maxValueChars + 1);
          if (cleaned.length > limits.maxValueChars) {
            node.value = cleaned.slice(0, limits.maxValueChars);
            node.valueTruncated = true;
          } else {
            node.value = cleaned;
          }
        }
      } else if (isSensitiveInput(role, name, undefined)) {
        node.isPassword = true;
      }

      const index = nodes.push(node) - 1;
      const children = Array.isArray(raw.children) ? raw.children : [];
      if (children.length > 0) {
        if (depth + 1 >= limits.maxDepth) truncated = true;
        else visitSiblings(children, depth + 1, index, node.pathKey);
      }
    }
  };

  if (Array.isArray(tree)) visitSiblings(tree, 0, -1, '');
  if (backendElementCount !== null && backendElementCount > nodes.length) truncated = true;
  return { nodes, truncated, backendElementCount };
}

// ------------------------------------------------------------------ find queries

const QUERY_KEYS: ReadonlySet<string> = new Set(['name', 'nameContains', 'role', 'enabledOnly', 'limit']);
export const MAX_QUERY_TEXT = 200;
export const DEFAULT_FIND_LIMIT = 20;
export const MAX_FIND_LIMIT = 50;

export type QueryParse = { ok: true; query: Required<Pick<UiElementQuery, 'limit'>> & UiElementQuery } | { ok: false };

/**
 * Strict structured query: only known keys, bounded text, no regex/selector/handle/id fields.
 * At least one of name / nameContains / role is required (use the snapshot to enumerate).
 */
export function parseUiQuery(input: unknown): QueryParse {
  if (!isRecord(input) || Object.getPrototypeOf(input) !== Object.prototype) return { ok: false };
  for (const key of Object.keys(input)) if (!QUERY_KEYS.has(key)) return { ok: false };

  const text = (value: unknown): string | undefined | 'invalid' => {
    if (value === undefined) return undefined;
    if (typeof value !== 'string') return 'invalid';
    const trimmed = value.trim();
    return trimmed.length === 0 || trimmed.length > MAX_QUERY_TEXT ? 'invalid' : trimmed;
  };
  const name = text(input.name);
  const nameContains = text(input.nameContains);
  const role = text(input.role);
  if (name === 'invalid' || nameContains === 'invalid' || role === 'invalid') return { ok: false };
  if (role !== undefined && !ROLE_PATTERN.test(role)) return { ok: false };
  if (name === undefined && nameContains === undefined && role === undefined) return { ok: false };

  let enabledOnly: boolean | undefined;
  if (input.enabledOnly !== undefined) {
    if (typeof input.enabledOnly !== 'boolean') return { ok: false };
    enabledOnly = input.enabledOnly;
  }
  let limit = DEFAULT_FIND_LIMIT;
  if (input.limit !== undefined) {
    if (typeof input.limit !== 'number' || !Number.isInteger(input.limit) || input.limit < 1 || input.limit > MAX_FIND_LIMIT) {
      return { ok: false };
    }
    limit = input.limit;
  }
  return { ok: true, query: { name, nameContains, role, enabledOnly, limit } };
}

export function nodeMatchesQuery(node: FlatUiNode, query: UiElementQuery): boolean {
  if (query.role !== undefined && node.role.toLowerCase() !== query.role.toLowerCase()) return false;
  if (query.name !== undefined && node.name.toLowerCase() !== query.name.toLowerCase()) return false;
  if (query.nameContains !== undefined && !node.name.toLowerCase().includes(query.nameContains.toLowerCase())) return false;
  if (query.enabledOnly === true && node.enabled === false) return false;
  return true;
}

// ------------------------------------------------------------------ typed text (v0.5.0C2)

export const MAX_TYPED_CHARS = 4_000;

export type TypedTextParse = { ok: true; text: string } | { ok: false };

/**
 * Bounded plain text only. Newline (LF) is the single permitted control character; CRLF is
 * normalised to LF. Every other control/format character (including bidi overrides) is rejected,
 * and there is no key-sequence syntax: the text is only ever set literally (ValuePattern).
 */
// eslint-disable-next-line no-control-regex
const FORBIDDEN_TEXT_CHARS = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/;

export const MAX_KEYBOARD_TYPED_CHARS = 1_000;

/**
 * Keyboard-path text (typeIntoUiElementByKeyboard): everything parseTypedText rejects, plus ANY line
 * break (a newline typed as a key event is ENTER) and the characters that mean keys/modifiers in
 * common key-sequence syntaxes: { } ~ ^ %. The backend types literal Unicode; this is defence in depth.
 */
export function parseKeyboardText(input: unknown): TypedTextParse {
  const parsed = parseTypedText(input);
  if (!parsed.ok || parsed.text.length > MAX_KEYBOARD_TYPED_CHARS || /[\n{}~^%]/.test(parsed.text)) return { ok: false };
  return parsed;
}

export function parseTypedText(input: unknown): TypedTextParse {
  if (typeof input !== 'string') return { ok: false };
  const text = input.replace(/\r\n/g, '\n');
  if (text.length === 0 || text.length > MAX_TYPED_CHARS) return { ok: false };
  if (FORBIDDEN_TEXT_CHARS.test(text)) return { ok: false };
  return { ok: true, text };
}

type Bounds = { x: number; y: number; width: number; height: number };

/**
 * The backend reports each element's click point in a scaled space that is NOT the physical space
 * of the window bounds (verified: ~0.8x at 125% display scaling). The root window node's click point
 * is the window's centre in that same space, so comparing it with the centre of the verified
 * physical bounds yields the scale. Returns null when it cannot be established sensibly.
 */
function calibrateScale(nodes: FlatUiNode[], bounds: Bounds | null): number | null {
  if (!bounds || bounds.width <= 0 || bounds.height <= 0) return null;
  const root = nodes.find((candidate) => candidate.depth === 0 && candidate.clickPoint);
  if (!root || !root.clickPoint) return null;
  const cx = bounds.x + bounds.width / 2;
  const cy = bounds.y + bounds.height / 2;
  if (Math.abs(cx) < 50 || Math.abs(cy) < 50) return null; // scale is not determinable near the origin
  const sx = root.clickPoint.x / cx;
  const sy = root.clickPoint.y / cy;
  if (!(sx > 0.4 && sx < 4 && sy > 0.4 && sy < 4)) return null;
  if (Math.abs(sx - sy) > 0.1 * Math.max(sx, sy)) return null; // non-uniform: do not guess
  return (sx + sy) / 2;
}

/**
 * INTERNAL visibility check: the element's point, converted to physical space, must lie inside the
 * verified window bounds. Fails closed when the scale cannot be established. Points never leave
 * this module.
 */
export function isElementVisible(nodes: FlatUiNode[], node: FlatUiNode, bounds: Bounds | null): boolean {
  if (!bounds || !node.clickPoint) return false;
  const scale = calibrateScale(nodes, bounds);
  if (scale === null) return false;
  const px = node.clickPoint.x / scale;
  const py = node.clickPoint.y / scale;
  const slackX = 6 + bounds.width * 0.015;
  const slackY = 6 + bounds.height * 0.015;
  return px >= bounds.x - slackX && px <= bounds.x + bounds.width + slackX && py >= bounds.y - slackY && py <= bounds.y + bounds.height + slackY;
}

export interface LayoutRatio {
  /** Element CENTRE as a fraction of the window width (0 = left edge), two decimals. */
  x: number;
  /** Element CENTRE as a fraction of the window height (0 = top edge), two decimals. */
  y: number;
}

const round2 = (value: number): number => Math.round(value * 100) / 100;

/**
 * Dev-diagnostics only: normalized centre position of every node inside the window (null when it
 * cannot be computed). Ratios only: no absolute coordinates, and the backend exposes no sizes.
 */
export function computeLayoutRatios(nodes: FlatUiNode[], bounds: Bounds | null): Array<LayoutRatio | null> {
  const scale = calibrateScale(nodes, bounds);
  if (scale === null || !bounds) return nodes.map(() => null);
  return nodes.map((node) => {
    if (!node.clickPoint) return null;
    const x = (node.clickPoint.x / scale - bounds.x) / bounds.width;
    const y = (node.clickPoint.y / scale - bounds.y) / bounds.height;
    const clamp = (v: number): number => Math.min(1.5, Math.max(-0.5, v));
    return { x: round2(clamp(x)), y: round2(clamp(y)) };
  });
}
