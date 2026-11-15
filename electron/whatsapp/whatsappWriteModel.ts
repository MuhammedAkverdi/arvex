import { parseKeyboardText, type SafeUiElement } from '../windowsBridge';
import { cleanText, normalizeForCompare } from './whatsappModel';
import type { UiaNode } from './whatsappUiaTree';

/**
 * v0.5.3 WhatsApp WRITE — pure models (no I/O, no logging).
 *
 * GROUNDING (observed 2026-09-22 on the owner's self chat; structure/masks only, nothing sent):
 *  - the composer is an `Edit` whose accessible NAME contains the conversation title (e.g. the
 *    contact name / number followed by a placeholder phrase). The chat-list search box is also an
 *    Edit but does not carry the title, so the title is what binds a composer to a conversation;
 *  - the composer bar holds branches [attach Button][emoji Button][composer Edit][trailing slot];
 *  - with an EMPTY composer the trailing slot holds the voice-message Button (nested twice, same
 *    name); once text is present it holds exactly ONE Button with a different name: the send
 *    action. Whitespace-only text reverts it to the voice button;
 *  - the backend's ValuePattern typing fails on this editor; keyboard-path typing into the exact
 *    Edit works and the typed text is readable back through the direct UIA reader.
 */

export const MAX_WHATSAPP_TEXT_CHARS = 1_000;
export const MAX_RECIPIENT_TITLE_CHARS = 120;

export type MessageTextParse = { ok: true; text: string } | { ok: false };

/**
 * Plain single-line text only: bounded, not blank, no control/format characters, no line break
 * (would be ENTER = send) and none of the key-syntax characters { } ~ ^ %.
 */
export function parseMessageText(input: unknown): MessageTextParse {
  if (typeof input !== 'string') return { ok: false };
  const text = input.trim();
  if (text.length === 0 || text.length > MAX_WHATSAPP_TEXT_CHARS) return { ok: false };
  const parsed = parseKeyboardText(text);
  return parsed.ok ? { ok: true, text: parsed.text } : { ok: false };
}

/** Title used for composer binding: the display title without a trailing "(...)" tag such as "(Sen)". */
export function titleCore(title: string): string {
  return cleanText(title, MAX_RECIPIENT_TITLE_CHARS).replace(/\s*\([^()]*\)\s*$/u, '').trim();
}

/** Canonical comparison of composer content with the intended text. */
export function sameText(a: string, b: string): boolean {
  return cleanText(a, MAX_WHATSAPP_TEXT_CHARS * 2) === cleanText(b, MAX_WHATSAPP_TEXT_CHARS * 2);
}

// ------------------------------------------------------------------ composer analysis (shared)

/** Minimal tree shape shared by the raw UIA tree and the bridge snapshot. */
export interface SimpleNode {
  role: string;
  name: string;
  parent: number;
  enabled?: boolean;
  isPassword?: boolean;
}

export type ComposerAnalysis =
  | {
      ok: true;
      edit: number;
      /** Concatenated names of the Edit's Text descendants (the composer content). PRIVATE. */
      text: string;
      /** Buttons in the trailing slot of the composer bar, in tree order. */
      trailingButtons: number[];
    }
  | { ok: false; reason: 'COMPOSER_NOT_FOUND' | 'COMPOSER_AMBIGUOUS' | 'COMPOSER_BAR_NOT_FOUND' | 'COMPOSER_SENSITIVE' };

function children(nodes: SimpleNode[]): number[][] {
  const kids: number[][] = nodes.map(() => []);
  nodes.forEach((n, i) => {
    if (n.parent >= 0) kids[n.parent].push(i);
  });
  return kids;
}

function subtree(kids: number[][], start: number): number[] {
  const out: number[] = [];
  const stack = [...kids[start]].reverse();
  while (stack.length) {
    const i = stack.pop() as number;
    out.push(i);
    for (let k = kids[i].length - 1; k >= 0; k -= 1) stack.push(kids[i][k]);
  }
  return out;
}

const hasButton = (nodes: SimpleNode[], kids: number[][], i: number): boolean => nodes[i].role === 'Button' || subtree(kids, i).some((k) => nodes[k].role === 'Button');

/**
 * The composer of the conversation titled `title`: the ONE Edit whose name contains the title core
 * and which sits in a bar with Button branches before and after it. Never "the only Edit".
 */
export function analyzeComposer(nodes: SimpleNode[], title: string): ComposerAnalysis {
  const core = normalizeForCompare(titleCore(title));
  if (core.length < 2) return { ok: false, reason: 'COMPOSER_NOT_FOUND' };
  const candidates = nodes
    .map((n, i) => (n.role === 'Edit' && normalizeForCompare(cleanText(n.name, 400)).includes(core) ? i : -1))
    .filter((i) => i >= 0);
  if (candidates.length === 0) return { ok: false, reason: 'COMPOSER_NOT_FOUND' };
  if (candidates.length > 1) return { ok: false, reason: 'COMPOSER_AMBIGUOUS' };
  const edit = candidates[0];
  if (nodes[edit].isPassword) return { ok: false, reason: 'COMPOSER_SENSITIVE' };
  const kids = children(nodes);

  // walk up (bounded) to the bar: the first ancestor whose child branch holding the Edit has a
  // Button-bearing sibling before AND after it
  let branch = edit;
  for (let level = 0; level < 5 && nodes[branch].parent >= 0; level += 1) {
    const bar = nodes[branch].parent;
    const siblings = kids[bar];
    const at = siblings.indexOf(branch);
    const before = siblings.slice(0, at).some((s) => hasButton(nodes, kids, s));
    const after = siblings.slice(at + 1);
    if (before && after.length > 0 && hasButton(nodes, kids, after[0])) {
      const slot = after[0];
      const trailingButtons = [slot, ...subtree(kids, slot)].filter((i) => nodes[i].role === 'Button');
      const text = subtree(kids, edit).filter((i) => nodes[i].role === 'Text').map((i) => nodes[i].name).join('');
      return { ok: true, edit, text, trailingButtons };
    }
    branch = bar;
  }
  return { ok: false, reason: 'COMPOSER_BAR_NOT_FOUND' };
}

export type SendButtonDecision = { ok: true; button: number } | { ok: false; reason: 'SEND_BUTTON_NOT_FOUND' | 'SEND_BUTTON_AMBIGUOUS' | 'SEND_BUTTON_UNCHANGED' | 'SEND_BUTTON_DISABLED' };

/**
 * The send action, proven by the observed state change: with the exact text in the composer the
 * trailing slot holds exactly ONE Button, enabled, named, and its name is not any name the slot had
 * while the composer was empty (the voice button). Anything else => no send.
 */
export function decideSendButton(nodes: SimpleNode[], analysis: Extract<ComposerAnalysis, { ok: true }>, emptySlotNames: readonly string[]): SendButtonDecision {
  const buttons = analysis.trailingButtons;
  if (buttons.length === 0) return { ok: false, reason: 'SEND_BUTTON_NOT_FOUND' };
  if (buttons.length > 1) return { ok: false, reason: 'SEND_BUTTON_AMBIGUOUS' };
  const button = nodes[buttons[0]];
  const name = normalizeForCompare(cleanText(button.name, 200));
  if (!name || emptySlotNames.map((n) => normalizeForCompare(cleanText(n, 200))).includes(name)) return { ok: false, reason: 'SEND_BUTTON_UNCHANGED' };
  if (button.enabled === false) return { ok: false, reason: 'SEND_BUTTON_DISABLED' };
  return { ok: true, button: buttons[0] };
}

// ------------------------------------------------------------------ adapters

/** Bridge snapshot (flat, tree-ordered, parentElementId) -> SimpleNode[] (index-linked). */
export function simpleFromSnapshot(elements: SafeUiElement[]): SimpleNode[] {
  const index = new Map<string, number>();
  elements.forEach((el, i) => index.set(el.elementId, i));
  return elements.map((el) => ({
    role: el.role,
    name: el.name,
    parent: el.parentElementId ? index.get(el.parentElementId) ?? -1 : -1,
    enabled: el.enabled,
    isPassword: el.isPassword === true,
  }));
}

export function simpleFromUia(nodes: UiaNode[]): SimpleNode[] {
  return nodes.map((n) => ({ role: n.role, name: n.name, parent: n.parent }));
}
