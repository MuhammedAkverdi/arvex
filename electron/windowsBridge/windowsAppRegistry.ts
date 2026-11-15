import { WindowsBridgeError, type ApprovedApp, type SafeWindowInfo } from './windowsBackendTypes';

const APP_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/**
 * Small trusted local application registry for v0.5.0B.
 *
 * Callers of the bridge pass only an `appId`. The launch identity (executable name and fixed
 * arguments) comes from this configuration, never from the caller, so arbitrary executable
 * launch is impossible through the bridge API.
 */
export const DEFAULT_APPROVED_APPS: readonly ApprovedApp[] = Object.freeze([
  Object.freeze({
    appId: 'notepad',
    displayName: 'Notepad',
    programPath: 'notepad.exe',
    processNames: Object.freeze(['notepad']),
  }),
  Object.freeze({
    appId: 'chrome',
    displayName: 'Google Chrome',
    programPath: 'chrome.exe',
    processNames: Object.freeze(['chrome']),
  }),
]);

export type AppLookup =
  | { ok: true; app: ApprovedApp }
  | { ok: false; code: 'UNKNOWN_APP' | 'INVALID_INPUT' };

export class AppRegistry {
  readonly #apps = new Map<string, ApprovedApp>();

  constructor(apps: readonly ApprovedApp[] = DEFAULT_APPROVED_APPS) {
    for (const app of apps) {
      if (
        !APP_ID_PATTERN.test(app.appId) ||
        typeof app.programPath !== 'string' || app.programPath.length === 0 || app.programPath.length > 260 ||
        app.processNames.length === 0 ||
        (app.uiView !== undefined && app.uiView !== 'default' && app.uiView !== 'content')
      ) {
        throw new WindowsBridgeError('INVALID_INPUT', 'Invalid approved application configuration.');
      }
      if (this.#apps.has(app.appId)) throw new WindowsBridgeError('INVALID_INPUT', 'Duplicate approved application.');
      this.#apps.set(app.appId, {
        ...app,
        processNames: app.processNames.map((name) => normalizeProcessName(name)),
      });
    }
  }

  /** Fails closed: anything that is not an exact, well-formed, registered appId is rejected. */
  lookup(appId: unknown): AppLookup {
    if (typeof appId !== 'string' || !APP_ID_PATTERN.test(appId)) return { ok: false, code: 'INVALID_INPUT' };
    const app = this.#apps.get(appId);
    return app ? { ok: true, app } : { ok: false, code: 'UNKNOWN_APP' };
  }
}

export function normalizeProcessName(name: string): string {
  return name.trim().toLowerCase().replace(/\.exe$/, '');
}

/** Does this backend window belong to the approved app (process identity + optional title evidence)? */
export function windowMatchesApp(app: ApprovedApp, window: SafeWindowInfo): boolean {
  if (!app.processNames.includes(normalizeProcessName(window.processName))) return false;
  if (app.titleContains && !window.title.toLowerCase().includes(app.titleContains.toLowerCase())) return false;
  return true;
}
