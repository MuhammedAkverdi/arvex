import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import { WindowsBackendClient } from './windowsBackendClient';
import { createProcessTransport } from './windowsBackendProcess';
import { WindowsBridgeError, type ApprovedApp, type UiReadLimits, type WindowActionTiming, type WindowsBackendClientOptions } from './windowsBackendTypes';

export const WINDOWS_BACKEND_PATH_ENV = 'ARVEX_WINDOWS_BACKEND_PATH';

/**
 * Narrowest supported backend allowlist for v0.5.0C1: `window_management`, `app` and `ui_snapshot`.
 *
 * `ui_snapshot` is the only UI tool: it is read-only (no click/type/keyboard/mouse parameters),
 * and it is what UI read uses for the tree AND for element values. `ui_read` is deliberately NOT
 * enabled because it silently falls back to OCR (screen capture, which can read other windows),
 * and `ui_find` is not needed because ARVEX searches its own bounded snapshot. Nothing that can
 * click, type, press keys, move the mouse, use the clipboard or kill processes is enabled.
 *
 * The backend's `--tools` filter works per TOOL, not per action. `window_management` is the
 * smallest unit containing list / get_foreground / get_state / activate / close, and `app` is
 * the only launch tool. Both also contain actions ARVEX never uses (move/resize/...; arbitrary
 * programPath). Those are NOT reachable from ARVEX: WindowsBackendClient only sends the fixed
 * actions above, `close` never carries discardChanges, and `app` launches only registry apps
 * with registry-defined arguments. Every other backend tool (process kill, clipboard, mouse,
 * keyboard, ui_*, file_*) is excluded by the backend itself and never appears in tools/list.
 */
export const WINDOWS_BACKEND_ARGS: readonly string[] = ['--tools', 'window_management,app,ui_snapshot'];

/**
 * v0.5.0C2 opt-in allowlist: the read-only set plus exactly `ui_click`, `ui_type` and
 * `keyboard_control`. Used only when the launcher passes `uiAct: true`; the default bridge (and the
 * accepted read-only probes) never enables an interaction tool.
 *
 * Why each is needed: `ui_click` invokes an element through UI Automation (verified: it does not
 * move the physical cursor); `ui_type` in `value` mode sets text through ValuePattern (verified:
 * key-syntax text is stored literally); `keyboard_control` is the only way to send TAB/ENTER/...
 * Both tools are broader than ARVEX uses (selectors, coordinates, text/sequence/hotkey actions,
 * keyboard fallback); the bridge only ever sends the fixed, verified argument shapes and nothing
 * else. Deliberately NOT enabled: mouse_control (no coordinate path), ui_read (OCR), ui_find,
 * clipboard, process, file tools.
 */
export const WINDOWS_BACKEND_ACT_ARGS: readonly string[] = [
  '--tools',
  'window_management,app,ui_snapshot,ui_click,ui_type,keyboard_control',
];

/** Non-secret variables the backend needs to run in the user's desktop session. */
const BACKEND_ENV_ALLOWLIST = [
  'SystemRoot', 'windir', 'SystemDrive', 'PATH', 'PATHEXT', 'COMSPEC', 'TEMP', 'TMP',
  'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'ProgramData',
  'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'USERNAME', 'USERDOMAIN',
  'COMPUTERNAME', 'OS', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS',
];

export interface ResolveBackendPathOptions {
  env?: NodeJS.ProcessEnv;
  /**
   * Development only: also try `<home>/Tools/ARVEX-Windows-Backend/server/Sbroenne.WindowsMcp.exe`.
   * Built from the runtime home directory; no user-specific path lives in source.
   */
  allowDevFallback?: boolean;
  homeDir?: string;
  isFile?: (candidate: string) => boolean;
}

function defaultIsFile(candidate: string): boolean {
  try {
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function usable(candidate: string, isFile: (p: string) => boolean): boolean {
  return path.isAbsolute(candidate) && candidate.toLowerCase().endsWith('.exe') && isFile(candidate);
}

/** Throws WindowsBridgeError('BACKEND_UNAVAILABLE') without echoing any path. */
export function resolveWindowsBackendPath(options: ResolveBackendPathOptions = {}): string {
  const env = options.env ?? process.env;
  const isFile = options.isFile ?? defaultIsFile;

  const configured = (env[WINDOWS_BACKEND_PATH_ENV] ?? '').trim().replace(/^"(.*)"$/, '$1');
  if (configured) {
    if (usable(configured, isFile)) return configured;
    throw new WindowsBridgeError('BACKEND_UNAVAILABLE', 'Windows backend unavailable.');
  }

  if (options.allowDevFallback) {
    const fallback = path.join(options.homeDir ?? homedir(), 'Tools', 'ARVEX-Windows-Backend', 'server', 'Sbroenne.WindowsMcp.exe');
    if (usable(fallback, isFile)) return fallback;
  }
  throw new WindowsBridgeError('BACKEND_UNAVAILABLE', 'Windows backend unavailable.');
}

export function buildBackendEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  const wanted = new Set(BACKEND_ENV_ALLOWLIST.map((key) => key.toLowerCase()));
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && wanted.has(key.toLowerCase())) env[key] = value;
  }
  return env;
}

export interface CreateWindowsBridgeOptions extends ResolveBackendPathOptions {
  requestTimeoutMs?: number;
  connectTimeoutMs?: number;
  shutdownGraceMs?: number;
  approvedApps?: readonly ApprovedApp[];
  actionTiming?: Partial<WindowActionTiming>;
  uiLimits?: Partial<UiReadLimits>;
  /** Opt in to UI interaction (click / type / key). Default false: read-only bridge. */
  uiAct?: boolean;
  /** Dev-only: enable getUiDiagnosticSnapshot. */
  layoutDiagnostics?: boolean;
  log?: (line: string) => void;
}

/**
 * Production wiring: resolve the backend from configuration and build a client over a real
 * spawned process. The path is resolved lazily on connect(), so an unavailable backend fails
 * cleanly at connect time instead of at construction.
 */
export function createWindowsBridge(options: CreateWindowsBridgeOptions = {}): WindowsBackendClient {
  const clientOptions: WindowsBackendClientOptions = {
    transportFactory: () =>
      createProcessTransport({
        executablePath: resolveWindowsBackendPath(options),
        args: options.uiAct === true ? WINDOWS_BACKEND_ACT_ARGS : WINDOWS_BACKEND_ARGS,
        env: buildBackendEnv(options.env ?? process.env),
      }),
    requestTimeoutMs: options.requestTimeoutMs,
    connectTimeoutMs: options.connectTimeoutMs,
    shutdownGraceMs: options.shutdownGraceMs,
    approvedApps: options.approvedApps,
    actionTiming: options.actionTiming,
    uiLimits: options.uiLimits,
    uiAct: options.uiAct === true,
    layoutDiagnostics: options.layoutDiagnostics === true,
    log: options.log,
  };
  return new WindowsBackendClient(clientOptions);
}
