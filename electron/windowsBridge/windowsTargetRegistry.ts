import { randomBytes } from 'node:crypto';

import type { WindowTargetInfo } from './windowsBackendTypes';

const TARGET_ID_PATTERN = /^win_[0-9a-f]{16}$/;
const MAX_TARGETS = 64;

export type TargetState = 'valid' | 'stale' | 'closed';

/** Internal only. Holds the backend handle; never returned to callers. */
export interface TargetRecord {
  targetId: string;
  appId: string;
  displayName: string;
  handle: string;
  processName: string; // normalized
  pid: number | null;
  title: string;
  createdAt: number;
  origin: 'launched' | 'existing';
  /** Which snapshot view UI read must use for this target (from the approved app). */
  uiView: 'default' | 'content';
  state: TargetState;
}

export type NewTarget = Omit<TargetRecord, 'targetId' | 'createdAt' | 'state'>;

/**
 * ARVEX-side opaque target registry:
 * targetId -> backend handle + process identity + title snapshot + creation time + state.
 */
export class TargetRegistry {
  readonly #records = new Map<string, TargetRecord>();
  readonly #now: () => number;
  readonly #newId: () => string;

  constructor(now: () => number = Date.now, newId: () => string = () => `win_${randomBytes(8).toString('hex')}`) {
    this.#now = now;
    this.#newId = newId;
  }

  /** Registers a target. A still-valid target for the same handle keeps its existing id. */
  register(input: NewTarget): TargetRecord {
    for (const record of this.#records.values()) {
      if (record.state === 'valid' && record.handle === input.handle) {
        record.title = input.title;
        return record;
      }
    }
    this.#evictIfFull();
    const record: TargetRecord = { ...input, targetId: this.#newId(), createdAt: this.#now(), state: 'valid' };
    this.#records.set(record.targetId, record);
    return record;
  }

  /** Unknown or malformed ids (including raw window handles) return undefined. */
  get(targetId: unknown): TargetRecord | undefined {
    if (typeof targetId !== 'string' || !TARGET_ID_PATTERN.test(targetId)) return undefined;
    return this.#records.get(targetId);
  }

  markStale(record: TargetRecord): void {
    if (record.state === 'valid') record.state = 'stale';
  }

  markClosed(record: TargetRecord): void {
    record.state = 'closed';
  }

  /** The only shape callers ever see: no handle, no pid. */
  toInfo(record: TargetRecord): WindowTargetInfo {
    return {
      targetId: record.targetId,
      appId: record.appId,
      displayName: record.displayName,
      title: record.title,
      processName: record.processName,
      origin: record.origin,
      createdAt: record.createdAt,
    };
  }

  #evictIfFull(): void {
    if (this.#records.size < MAX_TARGETS) return;
    for (const [id, record] of this.#records) {
      if (record.state !== 'valid') {
        this.#records.delete(id);
        return;
      }
    }
    const oldest = this.#records.keys().next().value;
    if (oldest !== undefined) this.#records.delete(oldest);
  }
}
