import type { VerifiedTarget } from './windowsActions';
import {
  WindowsBridgeError,
  type ActionFailureCode,
  type ClickUiElementResult,
  type SafeWindowInfo,
  type KeyboardTypeIntoUiElementResult,
  type SendUiKeyResult,
  type TypeIntoUiElementResult,
  type UiKey,
} from './windowsBackendTypes';
import { UI_KEY_MAP } from './windowsBackendProtocol';
import type { Exclusive, LocatedElement } from './windowsUiRead';
import { isElementVisible, parseKeyboardText, parseTypedText, type FlatUiNode } from './windowsUiModel';

/** What the backend reports about the element it acted on (pre-action target), sanitised. */
export interface ActOutcome {
  ok: boolean;
  /** Role/name of the element the backend says it acted on, or null when it did not say. */
  role: string | null;
  name: string | null;
}

export interface KeyOutcome {
  ok: boolean;
  /** Handle of the window the backend says received the key. */
  targetHandle: string | null;
}

/**
 * What the act layer may ask of the backend. Implemented privately by WindowsBackendClient, which
 * builds every backend argument itself from these typed values. `backendElementId` is the id of
 * the element ARVEX just re-located in a fresh snapshot of the same window, under the UI lock.
 */
export interface WindowsUiActPort {
  click(handle: string, backendElementId: string): Promise<ActOutcome>;
  /**
   * Replaces the element's text. `value` (default) = ValuePattern only (no key events, no clipboard).
   * `keyboard` = the backend focuses that exact element and types literal Unicode key events; only
   * typeIntoUiElementByKeyboard uses it, after proving the target is the foreground window.
   */
  setText(handle: string, backendElementId: string, text: string, mode?: 'value' | 'keyboard'): Promise<ActOutcome>;
  press(handle: string, key: { key: string; modifiers?: string }): Promise<KeyOutcome>;
  activate(handle: string): Promise<{ ok: boolean; code: string | null }>;
  getForeground(): Promise<SafeWindowInfo | null>;
}

export interface WindowsUiActDeps {
  enabled: boolean;
  port: WindowsUiActPort;
  locate: (targetId: string, elementId: string) => Promise<LocatedElement>;
  verifyTarget: (targetId: string) => Promise<VerifiedTarget>;
  exclusive: Exclusive;
  timing: { pollIntervalMs: number; focusVerifyTimeoutMs: number };
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  log: (message: string) => void;
}

const WRITABLE_ROLES: ReadonlySet<string> = new Set(['edit', 'document']);

function failureCode(error: unknown): ActionFailureCode {
  return error instanceof WindowsBridgeError ? error.code : 'INVALID_RESPONSE';
}

function isWindowChrome(nodes: FlatUiNode[], index: number): boolean {
  for (let i = index; i >= 0; i = nodes[i].parentIndex) {
    if (nodes[i].role.toLowerCase() === 'titlebar') return true;
  }
  return false;
}

function isVisible(window: SafeWindowInfo, nodes: FlatUiNode[], node: FlatUiNode): boolean {
  if (window.state === 'minimized' || window.state === 'hidden') return false;
  return isElementVisible(nodes, node, window.bounds);
}

/**
 * v0.5.0C2: controlled UI interaction on the accepted targetId + elementId model.
 *
 * Every interaction runs entirely inside the UI lock:
 *   verify exact target -> fresh snapshot -> re-locate the element by structural identity ->
 *   safety gates -> ONE backend call addressed to that element (or, for keys, to the verified
 *   foreground target) -> check the backend acted on the element we expected.
 *
 * There is NO coordinate/mouse path, NO clipboard path, NO keyboard fallback for text, and NO
 * "first match" selection anywhere in this file. Typed text is never logged, echoed or stored.
 */
export function createWindowsUiAct(deps: WindowsUiActDeps) {
  const { enabled, port, locate, verifyTarget, exclusive, timing, sleep, now, log } = deps;

  const disabled = { status: 'FAILED', code: 'CAPABILITY_DISABLED' } as const;

  /** Backend echoed a different element than the one we located: report it, never hide it. */
  function acted(outcome: ActOutcome, node: FlatUiNode): boolean {
    // Compare whatever the backend reported; a field it did not report cannot contradict us.
    return (outcome.role === null || outcome.role === node.role) && (outcome.name === null || outcome.name === node.name);
  }

  // ------------------------------------------------------------------ click

  function clickUiElement(targetId: string, elementId: string): Promise<ClickUiElementResult> {
    if (!enabled) return Promise.resolve(disabled);
    return exclusive(async () => {
      try {
        const located = await locate(targetId, elementId);
        if (located.status !== 'OK') {
          log(`ui click status=${located.status}`);
          return located;
        }
        const { record, window, nodes, index, node, element } = located;

        if (node.isPassword) return refuse('ui click', { status: 'REJECTED_SENSITIVE_TARGET' });
        // Window chrome (minimize/maximize/close) is window management, which has its own verified path.
        if (isWindowChrome(nodes, index)) return refuse('ui click', { status: 'REJECTED_WINDOW_CHROME' });
        if (node.duplicateSiblings) return refuse('ui click', { status: 'AMBIGUOUS_ELEMENT' });
        if (node.enabled !== true) return refuse('ui click', { status: 'DISABLED' });
        if (!isVisible(window, nodes, node)) return refuse('ui click', { status: 'NOT_VISIBLE' });
        if (!node.backendId) return refuse('ui click', { status: 'FAILED', code: 'INVALID_RESPONSE' });

        const outcome = await port.click(record.handle, node.backendId);
        if (!outcome.ok) return refuse('ui click', { status: 'FAILED', code: 'TOOL_FAILED' });
        if (!acted(outcome, node)) return refuse('ui click', { status: 'FAILED', code: 'TARGET_MISMATCH' });
        log('ui click status=CLICKED');
        return { status: 'CLICKED', elementId: element.elementId } satisfies ClickUiElementResult;
      } catch (error) {
        return refuse('ui click', { status: 'FAILED', code: failureCode(error) });
      }
    });
  }

  // ------------------------------------------------------------------ type

  function typeIntoUiElement(targetId: string, elementId: string, textInput: string): Promise<TypeIntoUiElementResult> {
    if (!enabled) return Promise.resolve(disabled);
    const parsed = parseTypedText(textInput);
    if (!parsed.ok) {
      log('ui type status=REJECTED code=INVALID_INPUT'); // never the text, not even its length
      return Promise.resolve({ status: 'REJECTED', code: 'INVALID_INPUT' });
    }
    const { text } = parsed;
    return exclusive(async () => {
      try {
        const located = await locate(targetId, elementId);
        if (located.status !== 'OK') {
          log(`ui type status=${located.status}`);
          return located;
        }
        const { record, window, nodes, node, element } = located;

        // Sensitive first: a password/secret field never receives text, whatever its role.
        if (node.isPassword) return refuse('ui type', { status: 'REJECTED_SENSITIVE_TARGET' });
        if (!WRITABLE_ROLES.has(node.role.toLowerCase())) return refuse('ui type', { status: 'NOT_WRITABLE' });
        if (node.duplicateSiblings) return refuse('ui type', { status: 'AMBIGUOUS_ELEMENT' });
        if (node.enabled !== true) return refuse('ui type', { status: 'DISABLED' });
        if (!isVisible(window, nodes, node)) return refuse('ui type', { status: 'NOT_VISIBLE' });
        if (!node.backendId) return refuse('ui type', { status: 'FAILED', code: 'INVALID_RESPONSE' });

        const outcome = await port.setText(record.handle, node.backendId, text);
        if (!outcome.ok) return refuse('ui type', { status: 'FAILED', code: 'TOOL_FAILED' });
        if (!acted(outcome, node)) return refuse('ui type', { status: 'FAILED', code: 'TARGET_MISMATCH' });
        log(`ui type status=TYPED chars=${text.length}`);
        return { status: 'TYPED', elementId: element.elementId, length: text.length } satisfies TypeIntoUiElementResult;
      } catch (error) {
        return refuse('ui type', { status: 'FAILED', code: failureCode(error) });
      }
    });
  }

  // ------------------------------------------------------------------ keyboard-path type (v0.5.3)

  /**
   * For editors whose ValuePattern is read-only (Chromium/React, e.g. WhatsApp's composer). Same
   * element gates as typeIntoUiElement; additionally the exact target is activated and PROVEN to be
   * the foreground window before typing, and proven again afterwards (a focus change during typing
   * is reported, never hidden). Single-line text, no key syntax, bounded. No retry, no fallback.
   */
  function typeIntoUiElementByKeyboard(targetId: string, elementId: string, textInput: string): Promise<KeyboardTypeIntoUiElementResult> {
    if (!enabled) return Promise.resolve(disabled);
    const parsed = parseKeyboardText(textInput);
    if (!parsed.ok) {
      log('ui type-keyboard status=REJECTED code=INVALID_INPUT'); // never the text, not even its length
      return Promise.resolve({ status: 'REJECTED', code: 'INVALID_INPUT' });
    }
    const { text } = parsed;
    return exclusive(async () => {
      try {
        const located = await locate(targetId, elementId);
        if (located.status !== 'OK') {
          log(`ui type-keyboard status=${located.status}`);
          return located;
        }
        const { record, window, nodes, node, element } = located;
        if (node.isPassword) return refuse('ui type-keyboard', { status: 'REJECTED_SENSITIVE_TARGET' });
        if (!WRITABLE_ROLES.has(node.role.toLowerCase())) return refuse('ui type-keyboard', { status: 'NOT_WRITABLE' });
        if (node.duplicateSiblings) return refuse('ui type-keyboard', { status: 'AMBIGUOUS_ELEMENT' });
        if (node.enabled !== true) return refuse('ui type-keyboard', { status: 'DISABLED' });
        if (!isVisible(window, nodes, node)) return refuse('ui type-keyboard', { status: 'NOT_VISIBLE' });
        if (!node.backendId) return refuse('ui type-keyboard', { status: 'FAILED', code: 'INVALID_RESPONSE' });

        const before = await proveForeground(record.handle);
        if (before !== 'OK') return refuse('ui type-keyboard', before === 'STALE_TARGET' ? { status: 'STALE_TARGET' } : before === 'NOT_FOREGROUND' ? { status: 'NOT_FOREGROUND' } : { status: 'FAILED', code: 'TOOL_FAILED' });

        const outcome = await port.setText(record.handle, node.backendId, text, 'keyboard');
        if (!outcome.ok) return refuse('ui type-keyboard', { status: 'FAILED', code: 'TOOL_FAILED' });
        if (!acted(outcome, node)) return refuse('ui type-keyboard', { status: 'FAILED', code: 'TARGET_MISMATCH' });
        const current = await port.getForeground();
        if (!current || current.handle !== record.handle) return refuse('ui type-keyboard', { status: 'FAILED', code: 'TARGET_MISMATCH' });
        log(`ui type-keyboard status=TYPED chars=${text.length}`);
        return { status: 'TYPED', elementId: element.elementId, length: text.length } satisfies KeyboardTypeIntoUiElementResult;
      } catch (error) {
        return refuse('ui type-keyboard', { status: 'FAILED', code: failureCode(error) });
      }
    });
  }

  /** Activates the exact window and polls until it IS the foreground window (bounded). */
  async function proveForeground(handle: string): Promise<'OK' | 'STALE_TARGET' | 'NOT_FOREGROUND' | 'FAILED'> {
    const activation = await port.activate(handle);
    if (!activation.ok) return activation.code === 'WindowNotFound' ? 'STALE_TARGET' : 'FAILED';
    const deadline = now() + timing.focusVerifyTimeoutMs;
    for (;;) {
      const current = await port.getForeground();
      if (current && current.handle === handle) return 'OK';
      if (now() >= deadline) return 'NOT_FOREGROUND';
      await sleep(timing.pollIntervalMs);
    }
  }

  // ------------------------------------------------------------------ key

  function sendUiKey(targetId: string, keyInput: UiKey): Promise<SendUiKeyResult> {
    if (!enabled) return Promise.resolve(disabled);
    const mapped = typeof keyInput === 'string' ? UI_KEY_MAP.get(keyInput) : undefined;
    if (!mapped) {
      log('ui key status=REJECTED code=INVALID_INPUT');
      return Promise.resolve({ status: 'REJECTED', code: 'INVALID_INPUT' });
    }
    return exclusive(async () => {
      try {
        const verified = await verifyTarget(targetId);
        if (verified.status !== 'OK') {
          log(`ui key status=${verified.status}`);
          return verified;
        }
        const { record } = verified;

        // The backend's own "activate then send" can race and silently drop the key, so the exact
        // target is focused explicitly and PROVEN to be the foreground window before anything is sent.
        const activation = await port.activate(record.handle);
        if (!activation.ok) {
          const status = activation.code === 'WindowNotFound' ? 'STALE_TARGET' : 'FAILED';
          log(`ui key status=${status}`);
          return status === 'STALE_TARGET'
            ? ({ status: 'STALE_TARGET' } satisfies SendUiKeyResult)
            : ({ status: 'FAILED', code: 'TOOL_FAILED' } satisfies SendUiKeyResult);
        }
        const deadline = now() + timing.focusVerifyTimeoutMs;
        let foreground = false;
        for (;;) {
          const current = await port.getForeground();
          if (current && current.handle === record.handle) {
            foreground = true;
            break;
          }
          if (now() >= deadline) break;
          await sleep(timing.pollIntervalMs);
        }
        if (!foreground) {
          log('ui key status=NOT_FOREGROUND');
          return { status: 'NOT_FOREGROUND' } satisfies SendUiKeyResult;
        }

        const outcome = await port.press(record.handle, mapped);
        if (!outcome.ok) return refuse('ui key', { status: 'FAILED', code: 'TOOL_FAILED' });
        if (outcome.targetHandle !== record.handle) return refuse('ui key', { status: 'FAILED', code: 'TARGET_MISMATCH' });
        log(`ui key key=${keyInput} status=KEY_SENT`);
        return { status: 'KEY_SENT', key: keyInput } satisfies SendUiKeyResult;
      } catch (error) {
        return refuse('ui key', { status: 'FAILED', code: failureCode(error) });
      }
    });
  }

  /** Logs the outcome (status/code only) and returns it unchanged. */
  function refuse<const T extends { status: string; code?: string }>(label: string, result: T): T {
    log(`${label} status=${result.status}${result.code ? ` code=${result.code}` : ''}`);
    return result;
  }

  return { clickUiElement, typeIntoUiElement, typeIntoUiElementByKeyboard, sendUiKey };
}
