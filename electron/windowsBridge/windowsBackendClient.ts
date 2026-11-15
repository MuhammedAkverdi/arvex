import {
  APP_TOOL,
  CLIENT_INFO,
  KEYBOARD_TOOL,
  UI_CLICK_TOOL,
  UI_TYPE_TOOL,
  MAX_UI_PAYLOAD_CHARS,
  UI_CONTENT_ROLES,
  UI_SNAPSHOT_TOOL,
  HANDLE_WINDOW_ACTIONS,
  MCP_PROTOCOL_VERSION,
  READ_ONLY_WINDOW_ACTIONS,
  SAFE_HANDLE_PATTERN,
  WINDOW_TOOL,
  assertInitializeResult,
  boundText,
  decodeLine,
  encodeMethodNotFound,
  encodeNotification,
  encodeRequest,
  parseForegroundWindow,
  parseToolOutcome,
  parseToolPayload,
  parseToolsList,
  parseWindowList,
  toSafeWindow,
  type HandleWindowAction,
  type LooseToolOutcome,
  type ReadOnlyWindowAction,
} from './windowsBackendProtocol';
import { AppRegistry } from './windowsAppRegistry';
import { DEFAULT_ACTION_TIMING, createWindowsActions, type WindowsActionPort } from './windowsActions';
import { TargetRegistry } from './windowsTargetRegistry';
import { ElementRegistry } from './windowsElementRegistry';
import { createExclusive, createWindowsUiRead, type WindowsUiPort } from './windowsUiRead';
import { createWindowsUiAct, type ActOutcome, type WindowsUiActPort } from './windowsUiAct';
import { resolveUiLimits, sanitizeName, sanitizeRole } from './windowsUiModel';
import {
  WindowsBridgeError,
  type ClickUiElementResult,
  type CloseWindowResult,
  type FindUiElementsResult,
  type SendUiKeyResult,
  type KeyboardTypeIntoUiElementResult,
  type TypeIntoUiElementResult,
  type UiDiagnosticSnapshotResult,
  type UiKey,
  type UiReadLimits,
  type FocusWindowResult,
  type ReadUiElementResult,
  type UiElementQuery,
  type UiSnapshotResult,
  type OpenApplicationResult,
  type ResolveApplicationResult,
  type SafeToolDescriptor,
  type SafeWindowInfo,
  type WindowsBackendClientOptions,
  type WindowsBackendTransport,
  type WindowsBridge,
  type WindowsBridgeErrorCode,
} from './windowsBackendTypes';

const DEFAULT_REQUEST_TIMEOUT_MS = 8_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_SHUTDOWN_GRACE_MS = 2_000;
const LOG_TITLE_MAX = 80;
const LOG_PROCESS_MAX = 40;

type ClientState = 'disconnected' | 'connecting' | 'connected';

interface PendingRequest {
  resolve: (result: unknown) => void;
  reject: (error: WindowsBridgeError) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Real MCP stdio client for the Windows backend.
 *
 * v0.5.0A: connect / listTools / listWindows / getForegroundWindow / disconnect.
 * v0.5.0B: openApplication / resolveApplicationWindow / focusWindow / closeWindow, addressed only
 * by ARVEX-side opaque targetIds and approved appIds.
 *
 * Generic request and tool-call machinery is `#private` (runtime-private, not just a TypeScript
 * modifier). Backend calls are hard-restricted to `window_management`
 * (list / get_foreground / get_state / activate / close) and `app` (launch of a registry app).
 * Callers can never supply executable paths, arguments, handles, pids or tool names.
 */
export class WindowsBackendClient implements WindowsBridge {
  readonly #transportFactory: WindowsBackendClientOptions['transportFactory'];
  readonly #requestTimeoutMs: number;
  readonly #connectTimeoutMs: number;
  readonly #shutdownGraceMs: number;
  readonly #logSink: (line: string) => void;

  #state: ClientState = 'disconnected';
  #transport: WindowsBackendTransport | null = null;
  #generation = 0;
  #nextId = 1;
  #pending = new Map<number, PendingRequest>();
  #connecting: Promise<void> | null = null;
  #closing: Promise<void> | null = null;
  readonly #launchRequestTimeoutMs: number;
  readonly #uiSnapshotTimeoutMs: number;
  readonly #uiLimits: UiReadLimits;
  readonly #uiActEnabled: boolean;
  readonly #uiAct: ReturnType<typeof createWindowsUiAct>;
  readonly #actions: ReturnType<typeof createWindowsActions>;
  readonly #ui: ReturnType<typeof createWindowsUiRead>;

  constructor(options: WindowsBackendClientOptions) {
    this.#transportFactory = options.transportFactory;
    this.#requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.#connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.#shutdownGraceMs = options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;
    this.#logSink = options.log ?? ((line) => console.log(line));

    const now = options.now ?? Date.now;
    const timing = { ...DEFAULT_ACTION_TIMING, ...options.actionTiming };
    this.#launchRequestTimeoutMs = timing.launchRequestTimeoutMs;
    const targets = new TargetRegistry(now);
    this.#actions = createWindowsActions({
      port: this.#createActionPort(),
      apps: new AppRegistry(options.approvedApps),
      targets,
      timing,
      sleep: options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms))),
      now,
      log: (message) => this.#log(message),
    });
    const uiLimits = resolveUiLimits(options.uiLimits);
    this.#uiLimits = uiLimits;
    this.#uiSnapshotTimeoutMs = uiLimits.snapshotTimeoutMs;
    this.#uiActEnabled = options.uiAct === true;
    // One lock for every UI observation AND every interaction: the backend's element ids are
    // session-global, so nothing may observe another window between a snapshot and its click.
    const exclusive = createExclusive();
    const verifyTarget = (targetId: string) => this.#actions.verifyTarget(targetId);
    this.#ui = createWindowsUiRead({
      port: this.#createUiPort(),
      verifyTarget,
      elements: new ElementRegistry(now),
      limits: uiLimits,
      exclusive,
      layoutDiagnostics: options.layoutDiagnostics === true,
      now,
      log: (message) => this.#log(message),
    });
    this.#uiAct = createWindowsUiAct({
      enabled: this.#uiActEnabled,
      port: this.#createUiActPort(),
      locate: (targetId, elementId) => this.#ui.locateForAct(targetId, elementId),
      verifyTarget,
      exclusive,
      timing: { pollIntervalMs: timing.pollIntervalMs, focusVerifyTimeoutMs: timing.focusVerifyTimeoutMs },
      sleep: options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms))),
      now,
      log: (message) => this.#log(message),
    });
  }

  async connect(): Promise<void> {
    if (this.#closing) await this.#closing;
    if (this.#state === 'connected') return;
    if (this.#connecting) return this.#connecting;
    this.#connecting = this.#doConnect().finally(() => {
      this.#connecting = null;
    });
    return this.#connecting;
  }

  async listTools(): Promise<SafeToolDescriptor[]> {
    this.#requireConnected();
    try {
      return parseToolsList(await this.#request('tools/list', {}, this.#requestTimeoutMs));
    } catch (error) {
      throw this.#report(error);
    }
  }

  async listWindows(): Promise<SafeWindowInfo[]> {
    try {
      const windows = await this.#fetchWindows();
      this.#log(`windows=${windows.length}`);
      return windows;
    } catch (error) {
      throw this.#report(error);
    }
  }

  async getForegroundWindow(): Promise<SafeWindowInfo | null> {
    try {
      const window = parseForegroundWindow(await this.#callWindowTool('get_foreground'));
      if (window) {
        this.#log(
          `foreground process=${boundText(window.processName, LOG_PROCESS_MAX)} title=${boundText(window.title, LOG_TITLE_MAX)}`,
        );
      } else {
        this.#log('foreground none');
      }
      return window;
    } catch (error) {
      throw this.#report(error);
    }
  }

  /** Launches an approved application and resolves its exact window. Never throws. */
  openApplication(appId: string): Promise<OpenApplicationResult> {
    return this.#actions.openApplication(appId);
  }

  /** Adopts an already-running approved-app window only if exactly one exists. Never throws. */
  resolveApplicationWindow(appId: string): Promise<ResolveApplicationResult> {
    return this.#actions.resolveApplicationWindow(appId);
  }

  /** Focuses exactly the stored target. Never throws. */
  focusWindow(targetId: string): Promise<FocusWindowResult> {
    return this.#actions.focusWindow(targetId);
  }

  /** Requests close of exactly the stored target. No force, no fallback. Never throws. */
  closeWindow(targetId: string): Promise<CloseWindowResult> {
    return this.#actions.closeWindow(targetId);
  }

  /** Bounded read-only UI tree of exactly the stored target. Never throws. */
  getUiSnapshot(targetId: string): Promise<UiSnapshotResult> {
    return this.#ui.getUiSnapshot(targetId);
  }

  /** Dev-only (opt-in): safe elements plus normalized centre ratios. Never coordinates. Never throws. */
  getUiDiagnosticSnapshot(targetId: string): Promise<UiDiagnosticSnapshotResult> {
    return this.#ui.getUiDiagnosticSnapshot(targetId);
  }

  /** Structured search inside the exact target. Returns all candidates, never a silent first pick. */
  findUiElements(targetId: string, query: UiElementQuery): Promise<FindUiElementsResult> {
    return this.#ui.findUiElements(targetId, query);
  }

  /** Fresh safe properties of one opaque element of the exact target. Never throws. */
  readUiElement(targetId: string, elementId: string): Promise<ReadUiElementResult> {
    return this.#ui.readUiElement(targetId, elementId);
  }

  /** Clicks exactly one re-located, enabled, visible element of the exact target. Opt-in. Never throws. */
  clickUiElement(targetId: string, elementId: string): Promise<ClickUiElementResult> {
    return this.#uiAct.clickUiElement(targetId, elementId);
  }

  /** Replaces the text of exactly one re-located, writable, non-sensitive element. Opt-in. Never throws. */
  typeIntoUiElement(targetId: string, elementId: string, text: string): Promise<TypeIntoUiElementResult> {
    return this.#uiAct.typeIntoUiElement(targetId, elementId, text);
  }

  /**
   * Keyboard-path typing into exactly one re-located, writable, non-sensitive element, only while the
   * exact target is proven foreground. Single-line, no key syntax. Opt-in. Never throws.
   */
  typeIntoUiElementByKeyboard(targetId: string, elementId: string, text: string): Promise<KeyboardTypeIntoUiElementResult> {
    return this.#uiAct.typeIntoUiElementByKeyboard(targetId, elementId, text);
  }

  /** Sends one enum key to the exact target after proving it is the foreground window. Opt-in. Never throws. */
  sendUiKey(targetId: string, key: UiKey): Promise<SendUiKeyResult> {
    return this.#uiAct.sendUiKey(targetId, key);
  }

  disconnect(): Promise<void> {
    if (this.#closing) return this.#closing;
    if (!this.#transport) {
      this.#state = 'disconnected';
      return Promise.resolve();
    }
    this.#closing = this.#teardown(new WindowsBridgeError('NOT_CONNECTED', 'Windows backend disconnected.'), true).finally(() => {
      this.#closing = null;
    });
    return this.#closing;
  }

  // ---------------------------------------------------------------- internals

  async #doConnect(): Promise<void> {
    this.#state = 'connecting';
    this.#log('backend_start');

    let transport: WindowsBackendTransport;
    try {
      transport = this.#transportFactory();
    } catch (error) {
      this.#state = 'disconnected';
      throw this.#report(
        error instanceof WindowsBridgeError ? error : new WindowsBridgeError('SPAWN_FAILED', 'Windows backend could not be started.'),
      );
    }

    const generation = ++this.#generation;
    this.#transport = transport;
    transport.onMessageLine((line) => this.#onLine(generation, line));
    transport.onExit(() => this.#onExit(generation));
    transport.onOversizedFrame(() => this.#onOversized(generation));

    try {
      const init = await this.#request(
        'initialize',
        { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { ...CLIENT_INFO } },
        this.#connectTimeoutMs,
      );
      assertInitializeResult(init);
      this.#sendNotification('notifications/initialized');

      const tools = parseToolsList(await this.#request('tools/list', {}, this.#connectTimeoutMs));
      if (!tools.some((tool) => tool.name === WINDOW_TOOL)) {
        throw new WindowsBridgeError('MISSING_TOOL', 'Backend does not expose the window tool.');
      }

      if (generation !== this.#generation || this.#transport !== transport) {
        throw new WindowsBridgeError('NOT_CONNECTED', 'Windows backend disconnected during connect.');
      }
      this.#state = 'connected';
      this.#log('connected');
      this.#log(`tools=${tools.length}`);
    } catch (error) {
      const normalized = this.#normalizeConnectError(error);
      await this.#teardown(normalized, false);
      throw this.#report(normalized);
    }
  }

  #normalizeConnectError(error: unknown): WindowsBridgeError {
    if (error instanceof WindowsBridgeError) {
      const passthrough: WindowsBridgeErrorCode[] = ['TIMEOUT', 'BACKEND_EXITED', 'MISSING_TOOL', 'NOT_CONNECTED', 'PROTOCOL_ERROR', 'INITIALIZE_FAILED'];
      if (passthrough.includes(error.code)) return error;
    }
    return new WindowsBridgeError('INITIALIZE_FAILED', 'Windows backend handshake failed.');
  }

  #requireConnected(): void {
    if (this.#state !== 'connected' || !this.#transport) {
      throw new WindowsBridgeError('NOT_CONNECTED', 'Windows backend is not connected.');
    }
  }

  async #fetchWindows(): Promise<SafeWindowInfo[]> {
    return parseWindowList(await this.#callWindowTool('list'));
  }

  /** Read-only window tool call (list / get_foreground). */
  async #callWindowTool(action: ReadOnlyWindowAction): Promise<Record<string, unknown>> {
    if (!READ_ONLY_WINDOW_ACTIONS.includes(action)) {
      throw new WindowsBridgeError('PROTOCOL_ERROR', 'Action is not permitted in this bridge phase.');
    }
    this.#requireConnected();
    const result = await this.#request(
      'tools/call',
      { name: WINDOW_TOOL, arguments: { action } },
      this.#requestTimeoutMs,
    );
    return parseToolPayload(result);
  }

  /** Tool call whose backend-reported failure is returned as data (never throws for success:false). */
  async #callLoose(
    tool: string,
    args: Record<string, unknown>,
    timeoutMs: number,
    maxChars?: number,
  ): Promise<LooseToolOutcome> {
    const isActTool = tool === UI_CLICK_TOOL || tool === UI_TYPE_TOOL || tool === KEYBOARD_TOOL;
    if (tool !== WINDOW_TOOL && tool !== APP_TOOL && tool !== UI_SNAPSHOT_TOOL && !isActTool) {
      throw new WindowsBridgeError('PROTOCOL_ERROR', 'Tool is not permitted.');
    }
    if (isActTool && !this.#uiActEnabled) {
      throw new WindowsBridgeError('CAPABILITY_DISABLED', 'UI interaction is not enabled.');
    }
    this.#requireConnected();
    return parseToolOutcome(await this.#request('tools/call', { name: tool, arguments: args }, timeoutMs), maxChars);
  }

  /**
   * The interaction backend calls. Each is addressed by the window handle of a verified target and
   * (click/type) the backend id ARVEX just obtained from a fresh snapshot of that same window.
   * Arguments are built here from typed values only: no selectors, coordinates, modes or free text
   * other than the validated `text`, which is only ever set literally through ValuePattern.
   */
  #createUiActPort(): WindowsUiActPort {
    const backendIdPattern = /^\d{1,9}$/;
    const check = (handle: string, backendId?: string): void => {
      if (!SAFE_HANDLE_PATTERN.test(handle) || (backendId !== undefined && !backendIdPattern.test(backendId))) {
        throw new WindowsBridgeError('INVALID_INPUT', 'Invalid UI action request.');
      }
    };
    const toOutcome = (outcome: LooseToolOutcome): ActOutcome => {
      const first: unknown = Array.isArray(outcome.payload.items) ? outcome.payload.items[0] : undefined;
      if (!outcome.ok || typeof first !== 'object' || first === null || Array.isArray(first)) {
        return { ok: outcome.ok, role: null, name: null };
      }
      const item = first as Record<string, unknown>;
      return {
        ok: true,
        role: typeof item.type === 'string' ? sanitizeRole(item.type) : null,
        name: typeof item.name === 'string' ? sanitizeName(item.name, this.#uiLimits.maxNameChars) : null,
      };
    };
    return {
      click: async (handle, backendId) => {
        check(handle, backendId);
        // Exactly these two arguments: no selectors, no doubleClick, no coordinates.
        return toOutcome(await this.#callLoose(UI_CLICK_TOOL, { windowHandle: handle, elementId: backendId }, this.#requestTimeoutMs));
      },
      setText: async (handle, backendId, text, mode = 'value') => {
        check(handle, backendId);
        // `value` = direct ValuePattern only. `keyboard` = backend focuses THAT element and types literal
        // Unicode (used only by typeIntoUiElementByKeyboard after proving foreground). Never clipboard.
        return toOutcome(
          await this.#callLoose(
            UI_TYPE_TOOL,
            { windowHandle: handle, elementId: backendId, text, inputMode: mode === 'keyboard' ? 'keyboard' : 'value', clearFirst: true },
            this.#requestTimeoutMs,
          ),
        );
      },
      press: async (handle, mapped) => {
        check(handle);
        const args: Record<string, unknown> = { windowHandle: handle, action: 'press', key: mapped.key };
        if (mapped.modifiers) args.modifiers = mapped.modifiers;
        const outcome = await this.#callLoose(KEYBOARD_TOOL, args, this.#requestTimeoutMs);
        const target = outcome.payload.targetWindow;
        const raw = typeof target === 'object' && target !== null && !Array.isArray(target) ? (target as Record<string, unknown>).handle : undefined;
        const targetHandle = typeof raw === 'number' ? String(raw) : typeof raw === 'string' && SAFE_HANDLE_PATTERN.test(raw) ? raw : null;
        return { ok: outcome.ok, targetHandle };
      },
      activate: async (handle) => {
        const { ok, code } = await this.#callHandleAction('activate', handle);
        return { ok, code };
      },
      getForeground: async () => parseForegroundWindow(await this.#callWindowTool('get_foreground')),
    };
  }

  /** The single UI backend call: a bounded `ui_snapshot` of one exact window handle. */
  #createUiPort(): WindowsUiPort {
    return {
      snapshot: async (handle, maxDepth, view) => {
        if (!SAFE_HANDLE_PATTERN.test(handle) || !Number.isInteger(maxDepth) || maxDepth < 1 || maxDepth > 20) {
          throw new WindowsBridgeError('INVALID_INPUT', 'Invalid UI snapshot request.');
        }
        // Fixed argument shapes only. The content view adds the FIXED role filter from the protocol
        // constants; there is never a caller-supplied filter, parent element id or backend element id.
        const args: Record<string, unknown> =
          view === 'content'
            ? { windowHandle: handle, mode: 'full', maxDepth, controlTypeFilter: UI_CONTENT_ROLES }
            : { windowHandle: handle, mode: 'full', maxDepth };
        const outcome = await this.#callLoose(UI_SNAPSHOT_TOOL, args, this.#uiSnapshotTimeoutMs, MAX_UI_PAYLOAD_CHARS);
        if (!outcome.ok) throw new WindowsBridgeError('TOOL_FAILED', 'Backend UI snapshot failed.');
        const count = outcome.payload.elementCount;
        return {
          tree: outcome.payload.tree,
          backendElementCount: typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 ? count : null,
        };
      },
    };
  }

  /** window_management call on one exact handle. Arguments are exactly `{ action, handle }`. */
  async #callHandleAction(action: HandleWindowAction, handle: string): Promise<LooseToolOutcome> {
    if (!HANDLE_WINDOW_ACTIONS.includes(action) || !SAFE_HANDLE_PATTERN.test(handle)) {
      throw new WindowsBridgeError('INVALID_INPUT', 'Invalid window action request.');
    }
    return this.#callLoose(WINDOW_TOOL, { action, handle }, this.#requestTimeoutMs);
  }

  #createActionPort(): WindowsActionPort {
    return {
      listWindows: () => this.#fetchWindows(),
      getForeground: async () => parseForegroundWindow(await this.#callWindowTool('get_foreground')),
      getState: async (handle) => {
        const outcome = await this.#callHandleAction('get_state', handle);
        if (outcome.ok) {
          const window = toSafeWindow(outcome.payload.window);
          return window ? { kind: 'present', window } : { kind: 'failed' };
        }
        return outcome.code === 'WindowNotFound' ? { kind: 'gone' } : { kind: 'failed' };
      },
      activate: async (handle) => {
        const { ok, code } = await this.#callHandleAction('activate', handle);
        return { ok, code };
      },
      // Never sends discardChanges: an unsaved-work prompt is left for the user.
      close: async (handle) => {
        const { ok, code } = await this.#callHandleAction('close', handle);
        return { ok, code };
      },
      launch: async (app) => {
        const args: Record<string, unknown> = { programPath: app.programPath, waitForWindow: true, timeoutMs: 5_000 };
        if (app.launchArguments) args.arguments = app.launchArguments;
        const outcome = await this.#callLoose(APP_TOOL, args, this.#launchRequestTimeoutMs);
        const reported = toSafeWindow(outcome.payload.window);
        return { ok: outcome.ok, handle: reported ? reported.handle : null };
      },
    };
  }

  #request(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    const transport = this.#transport;
    if (!transport) {
      return Promise.reject(new WindowsBridgeError('NOT_CONNECTED', 'Windows backend is not connected.'));
    }
    const id = this.#nextId++;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.#pending.delete(id)) return;
        // Best effort: tell the backend we no longer care. A late response is ignored.
        this.#sendNotification('notifications/cancelled', { requestId: id, reason: 'timeout' });
        reject(new WindowsBridgeError('TIMEOUT', `Windows backend request timed out (${method}).`));
      }, timeoutMs);
      this.#pending.set(id, { resolve, reject, timer });
      try {
        transport.send(encodeRequest(id, method, params));
      } catch {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(new WindowsBridgeError('BACKEND_EXITED', 'Windows backend connection is closed.'));
      }
    });
  }

  #sendNotification(method: string, params?: Record<string, unknown>): void {
    try {
      this.#transport?.send(encodeNotification(method, params));
    } catch {
      // A dead pipe is surfaced through the exit handler.
    }
  }

  #onLine(generation: number, line: string): void {
    if (generation !== this.#generation) return;
    const message = decodeLine(line);
    switch (message.kind) {
      case 'response': {
        const pending = this.#pending.get(message.id);
        if (!pending) return; // unknown or already-timed-out id: ignored, never cross-delivered
        this.#pending.delete(message.id);
        clearTimeout(pending.timer);
        pending.resolve(message.result);
        return;
      }
      case 'error': {
        const pending = this.#pending.get(message.id);
        if (!pending) return;
        this.#pending.delete(message.id);
        clearTimeout(pending.timer);
        pending.reject(new WindowsBridgeError('BACKEND_ERROR', `Backend error: ${message.message}`));
        return;
      }
      case 'server-request':
        // This client offers no server-side capabilities.
        try {
          this.#transport?.send(encodeMethodNotFound(message.id));
        } catch {
          // ignored
        }
        return;
      default:
        return;
    }
  }

  #onExit(generation: number): void {
    if (generation !== this.#generation) return;
    const error = new WindowsBridgeError('BACKEND_EXITED', 'Windows backend exited unexpectedly.');
    // Pending requests report the failure themselves; only log here if nobody is waiting.
    if (this.#pending.size === 0) this.#report(error);
    this.#failFast(error);
  }

  #onOversized(generation: number): void {
    if (generation !== this.#generation) return;
    const error = new WindowsBridgeError('PROTOCOL_ERROR', 'Windows backend sent an oversized frame.');
    this.#report(error);
    void this.#teardown(error, true);
  }

  /** Backend is already gone: drop state synchronously and fail everything pending. */
  #failFast(error: WindowsBridgeError): void {
    const transport = this.#transport;
    this.#transport = null;
    this.#state = 'disconnected';
    this.#generation++;
    this.#rejectAllPending(error);
    if (transport) void transport.close(0).catch(() => undefined);
    this.#log('disconnected');
  }

  async #teardown(error: WindowsBridgeError, logDisconnected: boolean): Promise<void> {
    const transport = this.#transport;
    this.#transport = null;
    this.#state = 'disconnected';
    this.#generation++;
    this.#rejectAllPending(error);
    if (transport) {
      try {
        await transport.close(this.#shutdownGraceMs);
      } catch {
        // close() must never reject; be defensive anyway.
      }
    }
    if (logDisconnected && transport) this.#log('disconnected');
  }

  #rejectAllPending(error: WindowsBridgeError): void {
    const entries = [...this.#pending.values()];
    this.#pending.clear();
    for (const entry of entries) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
  }

  #report(error: unknown): WindowsBridgeError {
    const normalized =
      error instanceof WindowsBridgeError ? error : new WindowsBridgeError('INVALID_RESPONSE', 'Unexpected bridge failure.');
    this.#log(`error code=${normalized.code}`);
    return normalized;
  }

  #log(message: string): void {
    try {
      this.#logSink(`[WINDOWS BRIDGE] ${message}`);
    } catch {
      // Logging must never break the bridge.
    }
  }
}
