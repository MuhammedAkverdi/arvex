import type { VerifiedTarget } from './windowsActions';
import {
  WindowsBridgeError,
  type ActionFailureCode,
  type FindUiElementsResult,
  type ReadUiElementResult,
  type UiDiagnosticSnapshotResult,
  type SafeUiElement,
  type SafeWindowInfo,
  type UiReadLimits,
  type UiSnapshotResult,
} from './windowsBackendTypes';
import { ElementRegistry } from './windowsElementRegistry';
import type { TargetRecord } from './windowsTargetRegistry';
import { UI_CONTENT_MAX_DEPTH } from './windowsBackendProtocol';
import { computeLayoutRatios, flattenUiTree, nodeMatchesQuery, parseUiQuery, type FlatUiNode } from './windowsUiModel';

/** What UI read may ask of the backend: one bounded, read-only snapshot of one exact window. */
export interface RawUiSnapshot {
  tree: unknown;
  backendElementCount: number | null;
}

export interface WindowsUiPort {
  /** `handle` is always a bridge-registered, freshly verified target handle. */
  snapshot(handle: string, maxDepth: number, view: 'default' | 'content'): Promise<RawUiSnapshot>;
}

/** Runs one UI operation at a time. Errors never break the queue. */
export type Exclusive = <T>(operation: () => Promise<T>) => Promise<T>;

/**
 * The backend's element ids are positional and session-global: any observation of any window
 * replaces the id table. Every UI observation and every interaction that consumes an id from
 * one therefore runs under this single lock, so an id can never be invalidated (or re-pointed)
 * between "snapshot the exact window" and "act on the element".
 */
export function createExclusive(): Exclusive {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(operation: () => Promise<T>): Promise<T> => {
    const run = tail.then(operation, operation);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
}

export interface WindowsUiReadDeps {
  port: WindowsUiPort;
  verifyTarget: (targetId: string) => Promise<VerifiedTarget>;
  elements: ElementRegistry;
  limits: UiReadLimits;
  exclusive: Exclusive;
  /** Dev-only: allow getUiDiagnosticSnapshot. */
  layoutDiagnostics?: boolean;
  now: () => number;
  log: (message: string) => void;
}

type Observation =
  | {
      status: 'OK';
      record: TargetRecord;
      window: SafeWindowInfo;
      elements: SafeUiElement[];
      nodes: FlatUiNode[];
      truncated: boolean;
    }
  | { status: 'STALE_TARGET' }
  | { status: 'AMBIGUOUS' }
  | { status: 'FAILED'; code: ActionFailureCode };

/** Internal: an element re-located by structural identity in a fresh snapshot of its exact target. */
export type LocatedElement =
  | {
      status: 'OK';
      record: TargetRecord;
      window: SafeWindowInfo;
      nodes: FlatUiNode[];
      index: number;
      node: FlatUiNode;
      element: SafeUiElement;
    }
  | { status: 'STALE_ELEMENT' }
  | { status: 'REJECTED'; code: 'WRONG_TARGET' }
  | { status: 'STALE_TARGET' }
  | { status: 'AMBIGUOUS' }
  | { status: 'FAILED'; code: ActionFailureCode };

function failureCode(error: unknown): ActionFailureCode {
  return error instanceof WindowsBridgeError ? error.code : 'INVALID_RESPONSE';
}

/**
 * v0.5.0C1: read-only UI inspection of one exact target window.
 *
 * Structural guarantees:
 *  - every operation starts from a registered targetId and re-verifies the exact window first;
 *  - the only backend call is a bounded `ui_snapshot` of that window's handle;
 *  - backend element ids are never used, stored or sent back by the read API: an element is
 *    re-located in a fresh snapshot by its structural path, so ids cannot leak across windows or
 *    go stale silently;
 *  - there is no find/read/click/type tool involved, hence no OCR/screen capture and no input.
 *
 * `locateForAct` (internal, not reachable from the public client surface) is the single place the
 * act layer obtains a backend id, and only for the element it just re-located in the fresh
 * snapshot, while holding the UI lock.
 */
export function createWindowsUiRead(deps: WindowsUiReadDeps) {
  const { port, verifyTarget, elements, limits, exclusive, now, log } = deps;
  const layoutDiagnostics = deps.layoutDiagnostics === true;

  /** Must be called while holding the UI lock. */
  async function observe(targetId: string): Promise<Observation> {
    const verified = await verifyTarget(targetId);
    if (verified.status !== 'OK') return verified;
    const { record, window } = verified;

    // The content view is a pruned tree whose real content sits below a long ancestor chain, so it
    // needs the full backend depth; the default view keeps the configured (lower) depth.
    const view = record.uiView;
    const depth = view === 'content' ? UI_CONTENT_MAX_DEPTH : limits.maxDepth;
    let raw: RawUiSnapshot;
    try {
      raw = await port.snapshot(record.handle, depth, view);
    } catch (error) {
      return { status: 'FAILED', code: failureCode(error) };
    }
    const flat = flattenUiTree(raw.tree, { ...limits, maxDepth: depth }, raw.backendElementCount);
    if (flat.nodes.length === 0) return { status: 'FAILED', code: 'INVALID_RESPONSE' };

    const ids: string[] = [];
    const safe: SafeUiElement[] = flat.nodes.map((node, index) => {
      const registered = elements.registerOrGet(record.targetId, node.pathKey, node.role);
      ids[index] = registered.elementId;
      const element: SafeUiElement = {
        elementId: registered.elementId,
        role: node.role,
        name: node.name,
        depth: node.depth,
        parentElementId: node.parentIndex >= 0 ? ids[node.parentIndex] : null,
      };
      if (node.value !== undefined) element.value = node.value;
      if (node.valueTruncated) element.valueTruncated = true;
      if (node.enabled !== undefined) element.enabled = node.enabled;
      if (node.isPassword) element.isPassword = true;
      return element;
    });
    return { status: 'OK', record, window, elements: safe, nodes: flat.nodes, truncated: flat.truncated };
  }

  /** Must be called while holding the UI lock. */
  async function locate(targetId: string, elementId: string): Promise<LocatedElement> {
    // Cheap, backend-free checks first: unknown element, cross-target element.
    const known = elements.get(elementId);
    if (!known) return { status: 'STALE_ELEMENT' };
    if (known.targetId !== targetId) return { status: 'REJECTED', code: 'WRONG_TARGET' };

    const observed = await observe(targetId);
    if (observed.status !== 'OK') return observed;
    // Re-locate by structural identity in the FRESH snapshot.
    const index = observed.elements.findIndex((candidate) => candidate.elementId === known.elementId);
    if (index < 0) return { status: 'STALE_ELEMENT' };
    return {
      status: 'OK',
      record: observed.record,
      window: observed.window,
      nodes: observed.nodes,
      index,
      node: observed.nodes[index],
      element: observed.elements[index],
    };
  }

  function getUiSnapshot(targetId: string): Promise<UiSnapshotResult> {
    return exclusive(async () => {
      try {
        const observed = await observe(targetId);
        if (observed.status !== 'OK') {
          log(`ui snapshot status=${observed.status}`);
          return observed;
        }
        log(`ui snapshot elements=${observed.elements.length} truncated=${observed.truncated}`);
        return {
          status: 'OK',
          snapshot: {
            targetId,
            elements: observed.elements,
            elementCount: observed.elements.length,
            truncated: observed.truncated,
            takenAt: now(),
          },
        } satisfies UiSnapshotResult;
      } catch (error) {
        log(`ui snapshot status=FAILED code=${failureCode(error)}`);
        return { status: 'FAILED', code: failureCode(error) } satisfies UiSnapshotResult;
      }
    });
  }

  /** Dev-only: safe elements + normalized centre ratios from ONE observation of the exact target. */
  function getUiDiagnosticSnapshot(targetId: string): Promise<UiDiagnosticSnapshotResult> {
    if (!layoutDiagnostics) return Promise.resolve({ status: 'FAILED', code: 'CAPABILITY_DISABLED' });
    return exclusive(async () => {
      try {
        const observed = await observe(targetId);
        if (observed.status !== 'OK') {
          log(`ui diagnostic status=${observed.status}`);
          return observed;
        }
        const ratios = computeLayoutRatios(observed.nodes, observed.window.bounds);
        const layout: Record<string, { x: number; y: number }> = {};
        observed.elements.forEach((element, index) => {
          const ratio = ratios[index];
          if (ratio) layout[element.elementId] = ratio;
        });
        log(`ui diagnostic elements=${observed.elements.length}`);
        return { status: 'OK', elements: observed.elements, layout, truncated: observed.truncated } satisfies UiDiagnosticSnapshotResult;
      } catch (error) {
        log(`ui diagnostic status=FAILED code=${failureCode(error)}`);
        return { status: 'FAILED', code: failureCode(error) } satisfies UiDiagnosticSnapshotResult;
      }
    });
  }

  function findUiElements(targetId: string, queryInput: unknown): Promise<FindUiElementsResult> {
    const parsed = parseUiQuery(queryInput);
    if (!parsed.ok) {
      log('ui find status=REJECTED code=INVALID_INPUT');
      return Promise.resolve({ status: 'REJECTED', code: 'INVALID_INPUT' });
    }
    return exclusive(async () => {
      try {
        const observed = await observe(targetId);
        if (observed.status !== 'OK') {
          log(`ui find status=${observed.status}`);
          return observed;
        }
        const { query } = parsed;
        const all = observed.elements.filter((_, index) => nodeMatchesQuery(observed.nodes[index], query));
        const matches = all.slice(0, query.limit);
        log(`ui find matches=${all.length}`);
        // Every candidate is returned: there is no "first match" selection at this layer.
        return {
          status: 'OK',
          matches,
          totalMatches: all.length,
          truncated: all.length > matches.length || observed.truncated,
        } satisfies FindUiElementsResult;
      } catch (error) {
        log(`ui find status=FAILED code=${failureCode(error)}`);
        return { status: 'FAILED', code: failureCode(error) } satisfies FindUiElementsResult;
      }
    });
  }

  function readUiElement(targetId: string, elementId: string): Promise<ReadUiElementResult> {
    return exclusive(async () => {
      try {
        const located = await locate(targetId, elementId);
        if (located.status !== 'OK') {
          log(`ui read status=${located.status}${located.status === 'REJECTED' ? ` code=${located.code}` : ''}`);
          return located;
        }
        log(`ui read status=OK password=${located.element.isPassword === true}`);
        return { status: 'OK', element: located.element } satisfies ReadUiElementResult;
      } catch (error) {
        log(`ui read status=FAILED code=${failureCode(error)}`);
        return { status: 'FAILED', code: failureCode(error) } satisfies ReadUiElementResult;
      }
    });
  }

  return { getUiSnapshot, getUiDiagnosticSnapshot, findUiElements, readUiElement, locateForAct: locate };
}
