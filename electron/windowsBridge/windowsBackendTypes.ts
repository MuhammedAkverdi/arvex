/**
 * ARVEX v0.5.0A — Windows Bridge (connection only).
 *
 * Safe, bounded shapes exposed by the bridge. Raw backend/MCP payloads never leave this module.
 */

export type WindowsBridgeErrorCode =
  | 'BACKEND_UNAVAILABLE'
  | 'SPAWN_FAILED'
  | 'INITIALIZE_FAILED'
  | 'MISSING_TOOL'
  | 'NOT_CONNECTED'
  | 'TIMEOUT'
  | 'BACKEND_EXITED'
  | 'BACKEND_ERROR'
  | 'TOOL_FAILED'
  | 'PROTOCOL_ERROR'
  | 'INVALID_RESPONSE'
  | 'UNKNOWN_APP'
  | 'INVALID_INPUT'
  | 'NO_WINDOW'
  | 'CAPABILITY_DISABLED'
  | 'TARGET_MISMATCH';

export class WindowsBridgeError extends Error {
  readonly code: WindowsBridgeErrorCode;

  constructor(code: WindowsBridgeErrorCode, message: string) {
    super(message);
    this.name = 'WindowsBridgeError';
    this.code = code;
  }
}

export interface SafeToolDescriptor {
  name: string;
  description: string;
}

export type SafeWindowState = 'normal' | 'minimized' | 'maximized' | 'hidden';

export interface SafeWindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SafeWindowInfo {
  /**
   * Opaque backend window handle. Internal bridge identity only: v0.5.0A is read-only and
   * never acts on it. It must not be forwarded to Gemini or the renderer yet.
   */
  handle: string;
  title: string;
  processName: string;
  pid: number | null;
  bounds: SafeWindowBounds | null;
  state: SafeWindowState | null;
}

// ---------------------------------------------------------------- v0.5.0B safe window actions

/** Why an action did not run or complete. Reuses the bridge error codes. */
export type ActionFailureCode = WindowsBridgeErrorCode;

/**
 * Caller-visible description of a bridge-registered window. The backend handle, pid and any
 * executable information stay inside the bridge; callers only ever hold `targetId`.
 */
export interface WindowTargetInfo {
  /** Opaque ARVEX-side id, e.g. `win_0123456789abcdef`. */
  targetId: string;
  appId: string;
  displayName: string;
  title: string;
  processName: string;
  /** `launched`: opened by this bridge. `existing`: adopted from an already-running window. */
  origin: 'launched' | 'existing';
  createdAt: number;
}

export type OpenApplicationResult =
  | { status: 'OPENED' | 'EXISTING'; target: WindowTargetInfo }
  | { status: 'AMBIGUOUS'; candidates: number }
  | { status: 'REJECTED'; code: 'UNKNOWN_APP' | 'INVALID_INPUT' }
  | { status: 'FAILED'; code: ActionFailureCode };

export type ResolveApplicationResult =
  | { status: 'RESOLVED'; target: WindowTargetInfo }
  | { status: 'NOT_FOUND' }
  | { status: 'AMBIGUOUS'; candidates: number }
  | { status: 'REJECTED'; code: 'UNKNOWN_APP' | 'INVALID_INPUT' }
  | { status: 'FAILED'; code: ActionFailureCode };

export type FocusWindowResult =
  | { status: 'FOCUSED' | 'FOCUS_REQUESTED'; target: WindowTargetInfo }
  | { status: 'STALE_TARGET' }
  | { status: 'AMBIGUOUS' }
  | { status: 'FAILED'; code: ActionFailureCode };

export type CloseWindowResult =
  | { status: 'CLOSED'; alreadyClosed?: boolean }
  /** Close was sent but the window is still there (e.g. an unsaved-work prompt). Never forced. */
  | { status: 'CLOSE_REQUESTED' }
  | { status: 'STALE_TARGET' }
  | { status: 'AMBIGUOUS' }
  | { status: 'FAILED'; code: ActionFailureCode };

/** Trusted, locally configured application. Never supplied by callers of the bridge. */
export interface ApprovedApp {
  appId: string;
  displayName: string;
  /** Backend launch identity (executable name), fixed by configuration. */
  programPath: string;
  /** Fixed launch arguments from configuration, if any. */
  launchArguments?: string;
  /** Expected backend process names (case-insensitive, without `.exe`). */
  processNames: readonly string[];
  /** Optional extra display evidence: window title must contain this (case-insensitive). */
  titleContains?: string;
  /**
   * How UI read observes this app's window (trusted configuration, never a caller choice).
   * `default`: bounded depth-limited snapshot. `content`: for Chromium/WebView2 apps whose default
   * snapshot is a useless stub: a fixed, role-filtered, full-depth snapshot (see UI_CONTENT_ROLES).
   */
  uiView?: 'default' | 'content';
}

export interface WindowActionTiming {
  pollIntervalMs: number;
  launchResolveTimeoutMs: number;
  focusVerifyTimeoutMs: number;
  closeVerifyTimeoutMs: number;
  /** Per-request timeout for the backend `app` launch call. */
  launchRequestTimeoutMs: number;
}

// ---------------------------------------------------------------- v0.5.0C1 UI read (read-only)

/**
 * ARVEX-safe UI element. `elementId` is opaque (`el_…`) and bound to exactly one target window.
 * No backend ids, coordinates, automation objects, or secure-field values are ever included.
 */
export interface SafeUiElement {
  elementId: string;
  role: string;
  name: string;
  /** Visible text/value where the control exposes one. Never present when `isPassword`. */
  value?: string;
  /** The value was cut at the configured maximum. */
  valueTruncated?: true;
  enabled?: boolean;
  /** Secure/sensitive input: only role, name and this flag are returned, never the value. */
  isPassword?: true;
  depth: number;
  /** ARVEX id of the parent element, or null for a root. */
  parentElementId: string | null;
}

export interface UiSnapshot {
  targetId: string;
  elements: SafeUiElement[];
  /** Number of elements returned. */
  elementCount: number;
  /** The tree was cut by a depth/element limit (or the backend reported more elements). */
  truncated: boolean;
  takenAt: number;
}

/** Strict structured query. At least one of name / nameContains / role is required. */
export interface UiElementQuery {
  /** Exact name, case-insensitive. */
  name?: string;
  /** Substring of the name, case-insensitive. */
  nameContains?: string;
  /** Control role, e.g. Button, Edit, Text. */
  role?: string;
  enabledOnly?: boolean;
  /** Maximum candidates returned (default 20, max 50). */
  limit?: number;
}

export interface UiReadLimits {
  maxDepth: number;
  maxElements: number;
  maxNameChars: number;
  maxValueChars: number;
  snapshotTimeoutMs: number;
}

type UiTargetFailure =
  | { status: 'STALE_TARGET' }
  | { status: 'AMBIGUOUS' }
  | { status: 'FAILED'; code: ActionFailureCode };

export type UiSnapshotResult = { status: 'OK'; snapshot: UiSnapshot } | UiTargetFailure;

export type FindUiElementsResult =
  | {
      status: 'OK';
      /** Every candidate is returned (up to the limit). The bridge never silently picks one. */
      matches: SafeUiElement[];
      totalMatches: number;
      /** More matches exist than were returned, or the snapshot itself was truncated. */
      truncated: boolean;
    }
  | { status: 'REJECTED'; code: 'INVALID_INPUT' }
  | UiTargetFailure;

export type ReadUiElementResult =
  | { status: 'OK'; element: SafeUiElement }
  | { status: 'STALE_ELEMENT' }
  | { status: 'REJECTED'; code: 'WRONG_TARGET' }
  | UiTargetFailure;

/**
 * Dev-diagnostics snapshot (opt-in via `layoutDiagnostics`): the ordinary safe elements plus the
 * normalized CENTRE ratio of each element inside its window. Ratios only, never coordinates.
 */
export type UiDiagnosticSnapshotResult =
  | {
      status: 'OK';
      elements: SafeUiElement[];
      /** elementId -> centre ratio (0..1). Elements whose position cannot be established are absent. */
      layout: Record<string, { x: number; y: number }>;
      truncated: boolean;
    }
  | UiTargetFailure;

// ---------------------------------------------------------------- v0.5.0C2 UI act (opt-in)

/** The complete keyboard vocabulary. There is no free-form key, chord or sequence syntax. */
export type UiKey = 'ENTER' | 'ESCAPE' | 'TAB' | 'SHIFT_TAB' | 'SPACE';

type UiActTargetFailure =
  | { status: 'STALE_TARGET' }
  | { status: 'AMBIGUOUS' }
  | { status: 'FAILED'; code: ActionFailureCode };

/** Element-level failures shared by click and type. Nothing was sent to the backend. */
type UiActElementFailure =
  | { status: 'STALE_ELEMENT' }
  | { status: 'AMBIGUOUS_ELEMENT' }
  | { status: 'DISABLED' }
  | { status: 'NOT_VISIBLE' }
  | { status: 'REJECTED_SENSITIVE_TARGET' }
  | { status: 'REJECTED'; code: 'WRONG_TARGET' | 'INVALID_INPUT' };

export type ClickUiElementResult =
  | { status: 'CLICKED'; elementId: string }
  | { status: 'REJECTED_WINDOW_CHROME' }
  | UiActElementFailure
  | UiActTargetFailure;

export type TypeIntoUiElementResult =
  /** The field content was REPLACED. Only the length is reported, never the text. */
  | { status: 'TYPED'; elementId: string; length: number }
  | { status: 'NOT_WRITABLE' }
  | UiActElementFailure
  | UiActTargetFailure;

/**
 * Keyboard-path typing (v0.5.3, for Chromium/React editors whose ValuePattern is read-only). Same
 * element gates as typeIntoUiElement, plus: the exact target must be PROVEN foreground before and
 * after, and the text is single-line with no key-syntax characters.
 */
export type KeyboardTypeIntoUiElementResult = TypeIntoUiElementResult | { status: 'NOT_FOREGROUND' };

export type SendUiKeyResult =
  | { status: 'KEY_SENT'; key: UiKey }
  /** The exact target could not be brought to the foreground; nothing was sent. */
  | { status: 'NOT_FOREGROUND' }
  | { status: 'REJECTED'; code: 'INVALID_INPUT' }
  | UiActTargetFailure;

/** Narrow public surface of the bridge. Nothing else is exposed. */
export interface WindowsBridge {
  connect(): Promise<void>;
  listTools(): Promise<SafeToolDescriptor[]>;
  listWindows(): Promise<SafeWindowInfo[]>;
  getForegroundWindow(): Promise<SafeWindowInfo | null>;
  openApplication(appId: string): Promise<OpenApplicationResult>;
  resolveApplicationWindow(appId: string): Promise<ResolveApplicationResult>;
  focusWindow(targetId: string): Promise<FocusWindowResult>;
  closeWindow(targetId: string): Promise<CloseWindowResult>;
  getUiSnapshot(targetId: string): Promise<UiSnapshotResult>;
  findUiElements(targetId: string, query: UiElementQuery): Promise<FindUiElementsResult>;
  readUiElement(targetId: string, elementId: string): Promise<ReadUiElementResult>;
  getUiDiagnosticSnapshot(targetId: string): Promise<UiDiagnosticSnapshotResult>;
  clickUiElement(targetId: string, elementId: string): Promise<ClickUiElementResult>;
  typeIntoUiElement(targetId: string, elementId: string, text: string): Promise<TypeIntoUiElementResult>;
  typeIntoUiElementByKeyboard(targetId: string, elementId: string, text: string): Promise<KeyboardTypeIntoUiElementResult>;
  sendUiKey(targetId: string, key: UiKey): Promise<SendUiKeyResult>;
  disconnect(): Promise<void>;
}

export interface WindowsBackendExitInfo {
  code: number | null;
  signal: string | null;
}

/**
 * Newline-delimited stdio transport to the backend process. Implemented by the real process
 * wrapper and by fakes in tests.
 */
export interface WindowsBackendTransport {
  /** Write one already-serialised JSON-RPC message (no trailing newline). */
  send(message: string): void;
  onMessageLine(handler: (line: string) => void): void;
  onExit(handler: (info: WindowsBackendExitInfo) => void): void;
  onOversizedFrame(handler: () => void): void;
  /** Ask the process to stop (close stdin, then terminate after `graceMs`). Never rejects. */
  close(graceMs: number): Promise<void>;
}

export type WindowsBackendTransportFactory = () => WindowsBackendTransport;

export interface WindowsBackendClientOptions {
  transportFactory: WindowsBackendTransportFactory;
  /** Bounded default per-request timeout. */
  requestTimeoutMs?: number;
  /** Bounded timeout for initialize + tools/list during connect(). */
  connectTimeoutMs?: number;
  shutdownGraceMs?: number;
  /** Trusted local application registry (configuration, not caller input). Defaults to notepad + chrome. */
  approvedApps?: readonly ApprovedApp[];
  actionTiming?: Partial<WindowActionTiming>;
  /** Bounds for UI read (depth / element count / text length). Can lower, never exceed, the ceilings. */
  uiLimits?: Partial<UiReadLimits>;
  /**
   * Opt in to UI interaction (click / type / key). Default false: without it the bridge is
   * read-only and the act methods fail with CAPABILITY_DISABLED without touching the backend.
   * The launcher must also start the backend with the matching act allowlist.
   */
  uiAct?: boolean;
  /** Dev-only: enables getUiDiagnosticSnapshot (normalized layout ratios). Default false. */
  layoutDiagnostics?: boolean;
  /** Injectable clock/sleep so polling is deterministic in tests. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Safe diagnostic sink. Defaults to console.log. */
  log?: (line: string) => void;
}
