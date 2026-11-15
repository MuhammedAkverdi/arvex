import { ActionError, type ActionErrorCode } from './actionErrors';
import { assertTransition } from './actionStateMachine';
import type {
  ActionId,
  ActionOrigin,
  ActionPreview,
  ActionReceipt,
  ActionState,
  SkillDescriptor,
} from './actionTypes';
import type { PermissionDecision } from './permissionPolicy';

/**
 * The persistable half of an action. It holds identity, authority and
 * lifecycle metadata only; live handles (abort controllers, in-flight
 * promises) stay in `ActionRuntimeState` so this shape can later be written
 * to disk for safe resumable jobs without reshaping the engine.
 */
export interface ActionRecord {
  actionId: ActionId;
  descriptor: SkillDescriptor;
  /** Frozen structural clone taken at propose time. */
  input: unknown;
  state: ActionState;
  requestFingerprint: string;
  idempotencyKey: string;
  origin: ActionOrigin | null;
  permission: PermissionDecision | null;
  preview: ActionPreview | null;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
  startedAt: number | null;
  completedAt: number | null;
  attempts: number;
  errorCode: ActionErrorCode | null;
  errorMessage: string | null;
  cancelRequested: boolean;
  receipt: ActionReceipt | null;
}

export interface ActionStore {
  create(record: ActionRecord): ActionRecord;
  get(actionId: ActionId): ActionRecord | null;
  requireRecord(actionId: ActionId): ActionRecord;
  findByIdempotencyKey(key: string): ActionRecord | null;
  /** Persistence hook. The in-memory store already holds the live object. */
  update(record: ActionRecord): void;
  list(): readonly ActionRecord[];
  delete(actionId: ActionId): void;
  readonly size: number;
}

/**
 * Ephemeral Action Store for v0.5.0.
 *
 * This is NOT Memory 2.0 and never writes to the ARVEX Brain vault. Action
 * state lives for the lifetime of the process only.
 */
export class InMemoryActionStore implements ActionStore {
  private readonly records = new Map<string, ActionRecord>();
  private readonly byIdempotencyKey = new Map<string, string>();

  create(record: ActionRecord): ActionRecord {
    const key = String(record.actionId);
    if (this.records.has(key)) {
      throw new ActionError('INTERNAL', `Action ${key} already exists.`);
    }
    if (this.byIdempotencyKey.has(record.idempotencyKey)) {
      throw new ActionError('IDEMPOTENCY_CONFLICT', `Idempotency key "${record.idempotencyKey}" is already in use.`);
    }
    this.records.set(key, record);
    this.byIdempotencyKey.set(record.idempotencyKey, key);
    return record;
  }

  get(actionId: ActionId): ActionRecord | null {
    return this.records.get(String(actionId)) ?? null;
  }

  requireRecord(actionId: ActionId): ActionRecord {
    const record = this.get(actionId);
    if (!record) {
      throw new ActionError('ACTION_NOT_FOUND', `Action ${String(actionId)} is unknown.`);
    }
    return record;
  }

  findByIdempotencyKey(key: string): ActionRecord | null {
    const actionId = this.byIdempotencyKey.get(key);
    return actionId ? (this.records.get(actionId) ?? null) : null;
  }

  update(record: ActionRecord): void {
    this.records.set(String(record.actionId), record);
  }

  list(): readonly ActionRecord[] {
    return Object.freeze([...this.records.values()]);
  }

  delete(actionId: ActionId): void {
    const record = this.records.get(String(actionId));
    if (!record) return;
    this.records.delete(String(actionId));
    this.byIdempotencyKey.delete(record.idempotencyKey);
  }

  get size(): number {
    return this.records.size;
  }
}

/**
 * The only sanctioned way to move an action. Invalid edges throw before any
 * field is touched, so a rejected transition leaves the record untouched.
 */
export function applyTransition(record: ActionRecord, to: ActionState, now: number): void {
  assertTransition(record.state, to);
  record.state = to;
  record.updatedAt = now;
}
