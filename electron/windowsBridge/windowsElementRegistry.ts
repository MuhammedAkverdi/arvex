import { randomBytes } from 'node:crypto';

const ELEMENT_ID_PATTERN = /^el_[0-9a-f]{16}$/;
const MAX_ELEMENTS_TOTAL = 4_096;

/** Internal only. No backend id is stored: identity is the structural path within one target. */
export interface ElementRecord {
  elementId: string;
  targetId: string;
  pathKey: string;
  role: string;
  createdAt: number;
}

/**
 * ARVEX-side opaque element registry.
 *
 * An element belongs to exactly one target window. The backend's own element ids are positional
 * and shared by the whole backend session (observing window B invalidates window A's ids and
 * lets an id from A resolve to an unrelated element in B), so they are never stored or reused.
 */
export class ElementRegistry {
  readonly #byId = new Map<string, ElementRecord>();
  readonly #byPath = new Map<string, string>(); // `${targetId}|${pathKey}` -> elementId
  readonly #now: () => number;
  readonly #newId: () => string;

  constructor(now: () => number = Date.now, newId: () => string = () => `el_${randomBytes(8).toString('hex')}`) {
    this.#now = now;
    this.#newId = newId;
  }

  /** The same element (same target + structural path) keeps the same id across observations. */
  registerOrGet(targetId: string, pathKey: string, role: string): ElementRecord {
    const key = `${targetId}|${pathKey}`;
    const existingId = this.#byPath.get(key);
    const existing = existingId ? this.#byId.get(existingId) : undefined;
    if (existing) return existing;

    this.#evictIfFull();
    const record: ElementRecord = { elementId: this.#newId(), targetId, pathKey, role, createdAt: this.#now() };
    this.#byId.set(record.elementId, record);
    this.#byPath.set(key, record.elementId);
    return record;
  }

  /** Unknown or malformed ids (including raw backend ids like "2") return undefined. */
  get(elementId: unknown): ElementRecord | undefined {
    if (typeof elementId !== 'string' || !ELEMENT_ID_PATTERN.test(elementId)) return undefined;
    return this.#byId.get(elementId);
  }

  #evictIfFull(): void {
    if (this.#byId.size < MAX_ELEMENTS_TOTAL) return;
    const oldest = this.#byId.keys().next().value;
    if (oldest === undefined) return;
    const record = this.#byId.get(oldest);
    this.#byId.delete(oldest);
    if (record) this.#byPath.delete(`${record.targetId}|${record.pathKey}`);
  }
}
