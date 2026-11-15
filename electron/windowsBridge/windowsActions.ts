import { AppRegistry, normalizeProcessName, windowMatchesApp } from './windowsAppRegistry';
import {
  WindowsBridgeError,
  type ActionFailureCode,
  type ApprovedApp,
  type CloseWindowResult,
  type FocusWindowResult,
  type OpenApplicationResult,
  type ResolveApplicationResult,
  type SafeWindowInfo,
  type WindowActionTiming,
} from './windowsBackendTypes';
import { TargetRegistry, type TargetRecord } from './windowsTargetRegistry';

/**
 * What the action layer may ask of the backend. Implemented privately by WindowsBackendClient.
 * Every handle here is a backend handle that came from a bridge-registered target.
 */
export type StateOutcome =
  | { kind: 'present'; window: SafeWindowInfo }
  | { kind: 'gone' }
  | { kind: 'failed' };

export interface HandleActionOutcome {
  ok: boolean;
  /** Backend error code, e.g. WindowNotFound / CloseFailed. */
  code: string | null;
}

export interface LaunchOutcome {
  ok: boolean;
  /** Handle the backend reports for the launched window, if any (evidence only, never trusted alone). */
  handle: string | null;
}

export interface WindowsActionPort {
  listWindows(): Promise<SafeWindowInfo[]>;
  getForeground(): Promise<SafeWindowInfo | null>;
  getState(handle: string): Promise<StateOutcome>;
  activate(handle: string): Promise<HandleActionOutcome>;
  close(handle: string): Promise<HandleActionOutcome>;
  launch(app: ApprovedApp): Promise<LaunchOutcome>;
}

export const DEFAULT_ACTION_TIMING: WindowActionTiming = {
  pollIntervalMs: 250,
  launchResolveTimeoutMs: 6_000,
  focusVerifyTimeoutMs: 1_500,
  closeVerifyTimeoutMs: 3_000,
  launchRequestTimeoutMs: 10_000,
};

export interface WindowsActionDeps {
  port: WindowsActionPort;
  apps: AppRegistry;
  targets: TargetRegistry;
  timing: WindowActionTiming;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  log: (message: string) => void;
}

export type VerifiedTarget =
  | { status: 'OK'; record: TargetRecord; window: SafeWindowInfo }
  | { status: 'STALE_TARGET' }
  | { status: 'AMBIGUOUS' }
  | { status: 'FAILED'; code: ActionFailureCode };

type Identity =
  | { kind: 'ok'; window: SafeWindowInfo }
  | { kind: 'gone' }
  | { kind: 'incompatible' } // same handle, different process/pid: the handle was recycled
  | { kind: 'ambiguous' } // backend answered for a different window than the one asked
  | { kind: 'failed' };

function failureCode(error: unknown): ActionFailureCode {
  return error instanceof WindowsBridgeError ? error.code : 'INVALID_RESPONSE';
}

/**
 * v0.5.0B safe window actions. There is deliberately NO fallback anywhere in this file:
 * no foreground-window fallback, no title-only targeting, no process kill, no discardChanges.
 * If an exact target cannot be resolved or verified, the action fails closed.
 */
export function createWindowsActions(deps: WindowsActionDeps) {
  const { port, apps, targets, timing, sleep, now, log } = deps;
  const inflightClose = new Map<string, Promise<CloseWindowResult>>();

  async function identify(record: TargetRecord): Promise<Identity> {
    const state = await port.getState(record.handle);
    if (state.kind === 'gone') return { kind: 'gone' };
    if (state.kind === 'failed') return { kind: 'failed' };
    const window = state.window;
    if (window.handle !== record.handle) return { kind: 'ambiguous' };
    if (normalizeProcessName(window.processName) !== record.processName) return { kind: 'incompatible' };
    if (record.pid !== null && window.pid !== null && window.pid !== record.pid) return { kind: 'incompatible' };
    return { kind: 'ok', window };
  }

  /** Shared registration: verifies the exact candidate via get_state before minting a targetId. */
  async function register(app: ApprovedApp, handle: string, origin: 'launched' | 'existing') {
    const state = await port.getState(handle);
    if (state.kind !== 'present') return state.kind === 'gone' ? ('gone' as const) : ('failed' as const);
    const { window } = state;
    if (window.handle !== handle) return 'ambiguous' as const;
    if (!windowMatchesApp(app, window)) return 'ambiguous' as const;
    return targets.register({
      appId: app.appId,
      displayName: app.displayName,
      handle,
      processName: normalizeProcessName(window.processName),
      pid: window.pid,
      title: window.title,
      origin,
      uiView: app.uiView === 'content' ? 'content' : 'default',
    });
  }

  // ------------------------------------------------------------------ open

  async function openApplication(appId: string): Promise<OpenApplicationResult> {
    const lookup = apps.lookup(appId);
    if (!lookup.ok) {
      log(`open status=REJECTED code=${lookup.code}`);
      return { status: 'REJECTED', code: lookup.code };
    }
    const { app } = lookup;
    try {
      const before = await port.listWindows();
      const beforeHandles = new Set(before.map((w) => w.handle));

      let launch: LaunchOutcome = { ok: false, handle: null };
      try {
        launch = await port.launch(app);
      } catch (error) {
        // A timed-out launch call proves nothing either way; the window list is the evidence.
        if (failureCode(error) !== 'TIMEOUT') throw error;
      }

      // Bounded poll until the set of NEW matching windows is stable (same non-empty set twice).
      const deadline = now() + timing.launchResolveTimeoutMs;
      let windows: SafeWindowInfo[] = [];
      let newMatches: SafeWindowInfo[] = [];
      let previousKey = '';
      for (;;) {
        windows = await port.listWindows();
        newMatches = windows.filter((w) => !beforeHandles.has(w.handle) && windowMatchesApp(app, w));
        const key = newMatches.map((w) => w.handle).sort().join(',');
        if (key !== '' && key === previousKey) break;
        previousKey = key;
        if (now() >= deadline) break;
        await sleep(timing.pollIntervalMs);
      }

      if (newMatches.length > 1) {
        log(`open app=${app.appId} status=AMBIGUOUS candidates=${newMatches.length}`);
        return { status: 'AMBIGUOUS', candidates: newMatches.length };
      }

      if (newMatches.length === 1) {
        const candidate = newMatches[0];
        // The backend's reported handle is only evidence, never authority. It is ignored when it
        // does not identify a window of this app (e.g. a launcher's console wrapper). It is a
        // genuine conflict only if it names a PRE-EXISTING window of this same app (the launch was
        // absorbed by an existing window) while a different new window also appeared.
        const absorbedByExisting =
          launch.handle !== null &&
          launch.handle !== candidate.handle &&
          before.some((w) => w.handle === launch.handle && windowMatchesApp(app, w));
        if (absorbedByExisting) {
          log(`open app=${app.appId} status=AMBIGUOUS reason=launch_handle_conflict`);
          return { status: 'AMBIGUOUS', candidates: 2 };
        }
        const registered = await register(app, candidate.handle, 'launched');
        return finishOpen(app, registered, 'OPENED');
      }

      // No NEW window. Only a backend-confirmed launch may resolve to an already-running window.
      const existing = windows.filter((w) => windowMatchesApp(app, w));
      if (launch.ok && existing.length === 1) {
        const registered = await register(app, existing[0].handle, 'existing');
        return finishOpen(app, registered, 'EXISTING');
      }
      if (launch.ok && existing.length > 1) {
        log(`open app=${app.appId} status=AMBIGUOUS candidates=${existing.length}`);
        return { status: 'AMBIGUOUS', candidates: existing.length };
      }
      log(`open app=${app.appId} status=FAILED code=NO_WINDOW`);
      return { status: 'FAILED', code: 'NO_WINDOW' };
    } catch (error) {
      const code = failureCode(error);
      log(`open app=${app.appId} status=FAILED code=${code}`);
      return { status: 'FAILED', code };
    }
  }

  function finishOpen(
    app: ApprovedApp,
    registered: TargetRecord | 'gone' | 'failed' | 'ambiguous',
    status: 'OPENED' | 'EXISTING',
  ): OpenApplicationResult {
    if (typeof registered === 'string') {
      if (registered === 'ambiguous') {
        log(`open app=${app.appId} status=AMBIGUOUS reason=identity`);
        return { status: 'AMBIGUOUS', candidates: 1 };
      }
      const code: ActionFailureCode = registered === 'gone' ? 'NO_WINDOW' : 'TOOL_FAILED';
      log(`open app=${app.appId} status=FAILED code=${code}`);
      return { status: 'FAILED', code };
    }
    log(`open app=${app.appId} status=${status} target=${registered.targetId}`);
    return { status, target: targets.toInfo(registered) };
  }

  // ------------------------------------------------------------------ resolve existing

  async function resolveApplicationWindow(appId: string): Promise<ResolveApplicationResult> {
    const lookup = apps.lookup(appId);
    if (!lookup.ok) {
      log(`resolve status=REJECTED code=${lookup.code}`);
      return { status: 'REJECTED', code: lookup.code };
    }
    const { app } = lookup;
    try {
      const matches = (await port.listWindows()).filter((w) => windowMatchesApp(app, w));
      if (matches.length === 0) {
        log(`resolve app=${app.appId} status=NOT_FOUND`);
        return { status: 'NOT_FOUND' };
      }
      if (matches.length > 1) {
        log(`resolve app=${app.appId} status=AMBIGUOUS candidates=${matches.length}`); // never "first window"
        return { status: 'AMBIGUOUS', candidates: matches.length };
      }
      const registered = await register(app, matches[0].handle, 'existing');
      if (registered === 'ambiguous') return { status: 'AMBIGUOUS', candidates: 1 };
      if (registered === 'gone') return { status: 'NOT_FOUND' };
      if (registered === 'failed') return { status: 'FAILED', code: 'TOOL_FAILED' };
      log(`resolve app=${app.appId} status=RESOLVED target=${registered.targetId}`);
      return { status: 'RESOLVED', target: targets.toInfo(registered) };
    } catch (error) {
      const code = failureCode(error);
      log(`resolve app=${app.appId} status=FAILED code=${code}`);
      return { status: 'FAILED', code };
    }
  }

  // ------------------------------------------------------------------ focus

  async function focusWindow(targetId: string): Promise<FocusWindowResult> {
    const record = targets.get(targetId);
    if (!record || record.state !== 'valid') {
      log('focus target=unknown status=STALE_TARGET');
      return { status: 'STALE_TARGET' };
    }
    try {
      const identity = await identify(record);
      if (identity.kind === 'gone' || identity.kind === 'incompatible') {
        targets.markStale(record);
        log(`focus target=${record.targetId} status=STALE_TARGET`);
        return { status: 'STALE_TARGET' };
      }
      if (identity.kind === 'ambiguous') {
        log(`focus target=${record.targetId} status=AMBIGUOUS`);
        return { status: 'AMBIGUOUS' };
      }
      if (identity.kind === 'failed') {
        log(`focus target=${record.targetId} status=FAILED code=TOOL_FAILED`);
        return { status: 'FAILED', code: 'TOOL_FAILED' };
      }

      const activation = await port.activate(record.handle);
      if (!activation.ok) {
        if (activation.code === 'WindowNotFound') {
          targets.markStale(record);
          log(`focus target=${record.targetId} status=STALE_TARGET`);
          return { status: 'STALE_TARGET' };
        }
        log(`focus target=${record.targetId} status=FAILED code=TOOL_FAILED`);
        return { status: 'FAILED', code: 'TOOL_FAILED' };
      }

      // Verify that the foreground is now exactly this target (bounded).
      const deadline = now() + timing.focusVerifyTimeoutMs;
      for (;;) {
        const foreground = await port.getForeground();
        if (foreground && foreground.handle === record.handle) {
          log(`focus target=${record.targetId} status=FOCUSED`);
          return { status: 'FOCUSED', target: targets.toInfo(record) };
        }
        if (now() >= deadline) break;
        await sleep(timing.pollIntervalMs);
      }
      log(`focus target=${record.targetId} status=FOCUS_REQUESTED`);
      return { status: 'FOCUS_REQUESTED', target: targets.toInfo(record) };
    } catch (error) {
      const code = failureCode(error);
      log(`focus target=${record.targetId} status=FAILED code=${code}`);
      return { status: 'FAILED', code };
    }
  }

  // ------------------------------------------------------------------ close

  function closeWindow(targetId: string): Promise<CloseWindowResult> {
    const record = targets.get(targetId);
    if (!record) {
      log('close target=unknown status=STALE_TARGET');
      return Promise.resolve({ status: 'STALE_TARGET' });
    }
    if (record.state === 'closed') {
      // Duplicate close of a target we already verified closed: idempotent, nothing is sent.
      log(`close target=${record.targetId} status=CLOSED already=true`);
      return Promise.resolve({ status: 'CLOSED', alreadyClosed: true });
    }
    if (record.state === 'stale') {
      log(`close target=${record.targetId} status=STALE_TARGET`);
      return Promise.resolve({ status: 'STALE_TARGET' });
    }
    // Concurrent duplicate closes share one operation, so the backend sees a single close.
    const running = inflightClose.get(record.targetId);
    if (running) return running;
    const operation = doClose(record).finally(() => inflightClose.delete(record.targetId));
    inflightClose.set(record.targetId, operation);
    return operation;
  }

  async function doClose(record: TargetRecord): Promise<CloseWindowResult> {
    try {
      const identity = await identify(record);
      if (identity.kind === 'gone' || identity.kind === 'incompatible') {
        targets.markStale(record);
        log(`close target=${record.targetId} status=STALE_TARGET`);
        return { status: 'STALE_TARGET' };
      }
      if (identity.kind === 'ambiguous') {
        log(`close target=${record.targetId} status=AMBIGUOUS`);
        return { status: 'AMBIGUOUS' };
      }
      if (identity.kind === 'failed') {
        log(`close target=${record.targetId} status=FAILED code=TOOL_FAILED`);
        return { status: 'FAILED', code: 'TOOL_FAILED' };
      }

      // Exactly this handle, never discardChanges, never a foreground/process fallback.
      const closed = await port.close(record.handle);
      if (!closed.ok && closed.code === 'WindowNotFound') {
        targets.markStale(record);
        log(`close target=${record.targetId} status=STALE_TARGET`);
        return { status: 'STALE_TARGET' };
      }
      // `CloseFailed` means the window did not go away in time (typically a save prompt):
      // fall through to verification and report honestly instead of forcing anything.
      if (!closed.ok && closed.code !== 'CloseFailed') {
        log(`close target=${record.targetId} status=FAILED code=TOOL_FAILED`);
        return { status: 'FAILED', code: 'TOOL_FAILED' };
      }

      const deadline = now() + timing.closeVerifyTimeoutMs;
      for (;;) {
        const state = await port.getState(record.handle);
        if (state.kind === 'gone') {
          targets.markClosed(record);
          log(`close target=${record.targetId} status=CLOSED`);
          return { status: 'CLOSED' };
        }
        if (state.kind === 'present' && state.window.handle !== record.handle) {
          log(`close target=${record.targetId} status=AMBIGUOUS`);
          return { status: 'AMBIGUOUS' };
        }
        if (now() >= deadline) break;
        await sleep(timing.pollIntervalMs);
      }
      log(`close target=${record.targetId} status=CLOSE_REQUESTED`);
      return { status: 'CLOSE_REQUESTED' };
    } catch (error) {
      const code = failureCode(error);
      log(`close target=${record.targetId} status=FAILED code=${code}`);
      return { status: 'FAILED', code };
    }
  }

  // ------------------------------------------------------------------ verify (used by UI read)

  /**
   * Resolves a targetId to its registered record only after re-verifying, against the backend,
   * that the exact window still exists with the same process identity. Read-only.
   */
  async function verifyTarget(targetId: string): Promise<VerifiedTarget> {
    const record = targets.get(targetId);
    if (!record || record.state !== 'valid') return { status: 'STALE_TARGET' };
    try {
      const identity = await identify(record);
      if (identity.kind === 'gone' || identity.kind === 'incompatible') {
        targets.markStale(record);
        return { status: 'STALE_TARGET' };
      }
      if (identity.kind === 'ambiguous') return { status: 'AMBIGUOUS' };
      if (identity.kind === 'failed') return { status: 'FAILED', code: 'TOOL_FAILED' };
      return { status: 'OK', record, window: identity.window };
    } catch (error) {
      return { status: 'FAILED', code: failureCode(error) };
    }
  }

  return { openApplication, resolveApplicationWindow, focusWindow, closeWindow, verifyTarget };
}
