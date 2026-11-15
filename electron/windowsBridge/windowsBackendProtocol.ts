import {
  WindowsBridgeError,
  type SafeToolDescriptor,
  type SafeWindowBounds,
  type SafeWindowInfo,
  type SafeWindowState,
} from './windowsBackendTypes';

/** JSON-RPC 2.0 / MCP framing and defensive response mapping. No I/O here. */

export const MCP_PROTOCOL_VERSION = '2025-06-18';
export const CLIENT_INFO = { name: 'arvex-windows-bridge', version: '0.5.0a' } as const;

// A legitimate, bounded UI snapshot of a large window must not tear the connection down.
export const MAX_FRAME_BYTES = 8 * 1024 * 1024;
/** Per-payload cap for UI snapshots: larger payloads are rejected as INVALID_RESPONSE. */
export const MAX_UI_PAYLOAD_CHARS = 2 * 1024 * 1024;
export const MAX_WINDOWS = 200;
export const MAX_TOOLS = 64;
const MAX_TITLE = 200;
const MAX_PROCESS_NAME = 128;
const MAX_DESCRIPTION = 300;
const MAX_ERROR_TEXT = 200;
const HANDLE_PATTERN = /^\d{1,20}$/;
const TOOL_NAME_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;
const SAFE_CODE_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const WINDOW_STATES: ReadonlySet<string> = new Set(['normal', 'minimized', 'maximized', 'hidden']);

/**
 * The only backend tools and window actions this bridge may ever call.
 * `close` is never sent with `discardChanges`; there is no process/mouse/keyboard/clipboard path.
 */
export const WINDOW_TOOL = 'window_management';
export const APP_TOOL = 'app';
/** The only UI tool enabled for reading. No click/type/keyboard/mouse/read(OCR)/find tool is ever enabled. */
export const UI_SNAPSHOT_TOOL = 'ui_snapshot';
/**
 * Content view for Chromium/WebView2 apps (verified on WhatsApp Desktop): the backend's default
 * depth handling returns a stub tree for these, while a role-filtered snapshot at full depth
 * returns the real page. The role list is FIXED here (read-only structure roles); callers and
 * apps cannot supply their own filter.
 */
export const UI_CONTENT_MAX_DEPTH = 20;
export const UI_CONTENT_ROLES = 'Document,Group,Text,Button,Edit,Tab,TabItem,DataGrid,DataItem,List,ListItem,Table,Hyperlink,Image,StatusBar';
/**
 * Opt-in interaction tools (v0.5.0C2). Only ever addressed with an element handle that ARVEX
 * itself re-located in a fresh snapshot of the verified target, or (keyboard) with `press` of one
 * enum key into the verified, foreground target. `mouse_control` / clipboard are never used.
 */
export const UI_CLICK_TOOL = 'ui_click';
export const UI_TYPE_TOOL = 'ui_type';
export const KEYBOARD_TOOL = 'keyboard_control';

/** The complete key vocabulary and how it maps to the backend `press` action. */
export const UI_KEY_MAP: ReadonlyMap<string, { key: string; modifiers?: string }> = new Map([
  ['ENTER', { key: 'enter' }],
  ['ESCAPE', { key: 'escape' }],
  ['TAB', { key: 'tab' }],
  ['SHIFT_TAB', { key: 'tab', modifiers: 'shift' }],
  ['SPACE', { key: 'space' }],
]);
export type ReadOnlyWindowAction = 'list' | 'get_foreground';
export const READ_ONLY_WINDOW_ACTIONS: readonly ReadOnlyWindowAction[] = ['list', 'get_foreground'];
export type HandleWindowAction = 'get_state' | 'activate' | 'close';
export const HANDLE_WINDOW_ACTIONS: readonly HandleWindowAction[] = ['get_state', 'activate', 'close'];

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: number;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: Record<string, unknown>;
}

export type IncomingMessage =
  | { kind: 'response'; id: number; result: unknown }
  | { kind: 'error'; id: number; code: number | null; message: string }
  | { kind: 'server-request'; id: number | string; method: string }
  | { kind: 'notification' }
  | { kind: 'invalid' };

export function encodeRequest(id: number, method: string, params?: Record<string, unknown>): string {
  const message: JsonRpcRequest = { jsonrpc: '2.0', id, method };
  if (params) message.params = params;
  return JSON.stringify(message);
}

export function encodeNotification(method: string, params?: Record<string, unknown>): string {
  const message: JsonRpcNotification = { jsonrpc: '2.0', method };
  if (params) message.params = params;
  return JSON.stringify(message);
}

export function encodeMethodNotFound(id: number | string): string {
  return JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
}

export function boundText(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  // Strip control characters so window titles cannot inject terminal/log escapes.
  // eslint-disable-next-line no-control-regex
  const cleaned = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim();
  return cleaned.length > max ? cleaned.slice(0, max) : cleaned;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function decodeLine(line: string): IncomingMessage {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return { kind: 'invalid' };
  }
  if (!isRecord(parsed) || parsed.jsonrpc !== '2.0') return { kind: 'invalid' };

  const { id, method } = parsed;
  const idIsValid = typeof id === 'number' || typeof id === 'string';

  if (typeof method === 'string') {
    return idIsValid ? { kind: 'server-request', id: id as number | string, method } : { kind: 'notification' };
  }

  if (typeof id !== 'number' || !Number.isSafeInteger(id)) return { kind: 'invalid' };

  if (isRecord(parsed.error)) {
    const code = typeof parsed.error.code === 'number' ? parsed.error.code : null;
    return { kind: 'error', id, code, message: boundText(parsed.error.message, MAX_ERROR_TEXT) || 'backend error' };
  }
  if ('result' in parsed) return { kind: 'response', id, result: parsed.result };
  return { kind: 'invalid' };
}

/** Validates the `initialize` result. Anything that is not a structured MCP handshake fails. */
export function assertInitializeResult(result: unknown): void {
  if (!isRecord(result) || typeof result.protocolVersion !== 'string' || !isRecord(result.serverInfo)) {
    throw new WindowsBridgeError('INITIALIZE_FAILED', 'Backend returned an invalid initialize result.');
  }
}

export function parseToolsList(result: unknown): SafeToolDescriptor[] {
  if (!isRecord(result) || !Array.isArray(result.tools)) {
    throw new WindowsBridgeError('INVALID_RESPONSE', 'tools/list result has no tools array.');
  }
  const tools: SafeToolDescriptor[] = [];
  for (const entry of result.tools.slice(0, MAX_TOOLS)) {
    if (!isRecord(entry) || typeof entry.name !== 'string' || !TOOL_NAME_PATTERN.test(entry.name)) continue;
    tools.push({ name: entry.name, description: boundText(entry.description, MAX_DESCRIPTION) });
  }
  return tools;
}

/**
 * Extracts the structured JSON payload from an MCP `tools/call` result and enforces that the
 * backend reported success. Never parses free text heuristically: the payload must be JSON.
 */
export function parseToolPayload(result: unknown, maxChars: number = MAX_FRAME_BYTES): Record<string, unknown> {
  if (!isRecord(result)) {
    throw new WindowsBridgeError('INVALID_RESPONSE', 'tools/call result is not an object.');
  }

  let payload: unknown = result.structuredContent;
  if (!isRecord(payload)) {
    const content = Array.isArray(result.content) ? result.content : [];
    const textPart = content.find((c): c is Record<string, unknown> => isRecord(c) && c.type === 'text' && typeof c.text === 'string');
    if (textPart && (textPart.text as string).length > maxChars) {
      throw new WindowsBridgeError('INVALID_RESPONSE', 'tools/call payload exceeds the size limit.');
    }
    if (textPart) {
      try {
        payload = JSON.parse(textPart.text as string);
      } catch {
        payload = undefined;
      }
    }
  }

  if (result.isError === true && !isRecord(payload)) {
    throw new WindowsBridgeError('TOOL_FAILED', 'Backend tool reported an error.');
  }
  if (!isRecord(payload)) {
    throw new WindowsBridgeError('INVALID_RESPONSE', 'tools/call result carries no structured JSON payload.');
  }
  if (result.isError === true || payload.success !== true) {
    const rawCode = typeof payload.errorCode === 'string' ? payload.errorCode : '';
    const code = SAFE_CODE_PATTERN.test(rawCode) ? rawCode : 'Unknown';
    throw new WindowsBridgeError('TOOL_FAILED', `Backend tool failed (${code}).`);
  }
  return payload;
}

function toBounds(value: unknown): SafeWindowBounds | null {
  if (!Array.isArray(value) || value.length !== 4) return null;
  const [x, y, width, height] = value;
  if (![x, y, width, height].every((n) => typeof n === 'number' && Number.isFinite(n))) return null;
  return { x: x as number, y: y as number, width: width as number, height: height as number };
}

/** Maps one raw backend window record to a SafeWindowInfo, or null if it lacks a valid handle. */
export function toSafeWindow(raw: unknown): SafeWindowInfo | null {
  if (!isRecord(raw)) return null;
  const handle = typeof raw.handle === 'number' ? String(raw.handle) : raw.handle;
  if (typeof handle !== 'string' || !HANDLE_PATTERN.test(handle)) return null;
  const pid = typeof raw.pid === 'number' && Number.isSafeInteger(raw.pid) && raw.pid >= 0 ? raw.pid : null;
  const state = typeof raw.state === 'string' && WINDOW_STATES.has(raw.state) ? (raw.state as SafeWindowState) : null;
  return {
    handle,
    title: boundText(raw.title, MAX_TITLE),
    processName: boundText(raw.processName, MAX_PROCESS_NAME),
    pid,
    bounds: toBounds(raw.bounds),
    state,
  };
}

export function parseWindowList(payload: Record<string, unknown>): SafeWindowInfo[] {
  if (!Array.isArray(payload.windows)) {
    throw new WindowsBridgeError('INVALID_RESPONSE', 'window list has no windows array.');
  }
  const windows: SafeWindowInfo[] = [];
  for (const entry of payload.windows.slice(0, MAX_WINDOWS)) {
    const safe = toSafeWindow(entry);
    if (safe) windows.push(safe);
  }
  return windows;
}

export function parseForegroundWindow(payload: Record<string, unknown>): SafeWindowInfo | null {
  if (payload.window === undefined || payload.window === null) return null;
  return toSafeWindow(payload.window);
}

export const SAFE_HANDLE_PATTERN = HANDLE_PATTERN;

export interface LooseToolOutcome {
  ok: boolean;
  /** Backend `errorCode` when it matches a safe identifier, else null. */
  code: string | null;
  payload: Record<string, unknown>;
}

function extractPayload(result: unknown): Record<string, unknown> | null {
  if (!isRecord(result)) return null;
  if (isRecord(result.structuredContent)) return result.structuredContent;
  const content = Array.isArray(result.content) ? result.content : [];
  const textPart = content.find((c): c is Record<string, unknown> => isRecord(c) && c.type === 'text' && typeof c.text === 'string');
  if (!textPart) return null;
  try {
    const parsed: unknown = JSON.parse(textPart.text as string);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Like parseToolPayload, but a backend-reported failure (`success:false`) is returned as data
 * instead of thrown, so action code can react to codes such as WindowNotFound / CloseFailed.
 * Still requires a structured JSON payload; free text is never interpreted.
 */
export function parseToolOutcome(result: unknown, maxChars: number = MAX_FRAME_BYTES): LooseToolOutcome {
  try {
    return { ok: true, code: null, payload: parseToolPayload(result, maxChars) };
  } catch (error) {
    if (!(error instanceof WindowsBridgeError) || error.code !== 'TOOL_FAILED') throw error;
    const payload = extractPayload(result);
    if (!payload) return { ok: false, code: null, payload: {} };
    const rawCode = typeof payload.errorCode === 'string' ? payload.errorCode : '';
    return { ok: false, code: SAFE_CODE_PATTERN.test(rawCode) ? rawCode : null, payload };
  }
}
