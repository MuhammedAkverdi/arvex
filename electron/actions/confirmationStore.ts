import { ActionError } from './actionErrors';
import { isStrengthSufficient } from './permissionPolicy';
import type { ActionId, ConfirmationDecision, ConfirmationStrength } from './actionTypes';

/**
 * One confirmation challenge, scoped to exactly one action.
 *
 * `fingerprint` pins the arguments the human was shown. `consumedAt` makes the
 * approval single-use. There is deliberately no store-wide "last decision":
 * an approval is only ever addressable by its own action id.
 */
export interface ConfirmationRecord {
  readonly actionId: ActionId;
  readonly fingerprint: string;
  readonly requiredStrength: ConfirmationStrength;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly decision: ConfirmationDecision | null;
  readonly decidedAt: number | null;
  readonly providedStrength: ConfirmationStrength | null;
  readonly consumedAt: number | null;
}

interface MutableConfirmationRecord {
  actionId: ActionId;
  fingerprint: string;
  requiredStrength: ConfirmationStrength;
  createdAt: number;
  expiresAt: number;
  decision: ConfirmationDecision | null;
  decidedAt: number | null;
  providedStrength: ConfirmationStrength | null;
  consumedAt: number | null;
}

export interface ConfirmationStoreOptions {
  now: () => number;
  /** Default lifetime of an open challenge. */
  ttlMs?: number;
}

export interface DecideParams {
  decision: ConfirmationDecision;
  providedStrength?: ConfirmationStrength;
  /**
   * The fingerprint the confirming surface believes it is approving. A stale
   * preview therefore cannot approve arguments that have since changed.
   */
  fingerprint?: string;
}

export const DEFAULT_CONFIRMATION_TTL_MS = 120_000;

function snapshot(record: MutableConfirmationRecord): ConfirmationRecord {
  return Object.freeze({ ...record });
}

export class ConfirmationStore {
  private readonly records = new Map<string, MutableConfirmationRecord>();
  private readonly now: () => number;
  private readonly ttlMs: number;

  constructor(options: ConfirmationStoreOptions) {
    this.now = options.now;
    this.ttlMs = options.ttlMs ?? DEFAULT_CONFIRMATION_TTL_MS;
  }

  /** Opens a challenge bound to one action id and one argument fingerprint. */
  open(
    actionId: ActionId,
    fingerprint: string,
    requiredStrength: ConfirmationStrength,
    ttlMs?: number,
  ): ConfirmationRecord {
    const createdAt = this.now();
    const lifetime = typeof ttlMs === 'number' && ttlMs > 0 ? ttlMs : this.ttlMs;
    const record: MutableConfirmationRecord = {
      actionId,
      fingerprint,
      requiredStrength,
      createdAt,
      expiresAt: createdAt + lifetime,
      decision: null,
      decidedAt: null,
      providedStrength: null,
      consumedAt: null,
    };
    this.records.set(String(actionId), record);
    return snapshot(record);
  }

  get(actionId: ActionId): ConfirmationRecord | null {
    const record = this.records.get(String(actionId));
    return record ? snapshot(record) : null;
  }

  decide(actionId: ActionId, params: DecideParams): ConfirmationRecord {
    const record = this.records.get(String(actionId));
    if (!record) {
      throw new ActionError('CONFIRMATION_NOT_OPEN', `No confirmation is open for action ${String(actionId)}.`);
    }
    if (record.decision === 'DENIED') {
      throw new ActionError('CONFIRMATION_DENIED', `Action ${String(actionId)} was already denied.`);
    }
    if (record.decision === 'APPROVED') {
      throw new ActionError('CONFIRMATION_ALREADY_USED', `Action ${String(actionId)} was already approved.`);
    }
    if (this.now() >= record.expiresAt) {
      throw new ActionError('CONFIRMATION_EXPIRED', `The confirmation for action ${String(actionId)} has expired.`);
    }
    if (typeof params.fingerprint === 'string' && params.fingerprint !== record.fingerprint) {
      throw new ActionError(
        'CONFIRMATION_MISMATCH',
        `The confirmation for action ${String(actionId)} does not match the current request arguments.`,
      );
    }

    if (params.decision === 'DENIED') {
      record.decision = 'DENIED';
      record.decidedAt = this.now();
      record.providedStrength = params.providedStrength ?? null;
      return snapshot(record);
    }

    const provided = params.providedStrength ?? 'STANDARD';
    if (!isStrengthSufficient(provided, record.requiredStrength)) {
      // The challenge stays open so a stronger confirmation can still arrive.
      throw new ActionError(
        'CONFIRMATION_STRENGTH_INSUFFICIENT',
        `Action ${String(actionId)} requires ${record.requiredStrength} confirmation.`,
      );
    }

    record.decision = 'APPROVED';
    record.decidedAt = this.now();
    record.providedStrength = provided;
    return snapshot(record);
  }

  /**
   * Redeems an approval exactly once, immediately before execution. Every
   * failure path here is fail-closed: the caller must not execute.
   */
  consume(actionId: ActionId, fingerprint: string): ConfirmationRecord {
    const record = this.records.get(String(actionId));
    if (!record || record.decision === null) {
      throw new ActionError('CONFIRMATION_MISSING', `Action ${String(actionId)} has no recorded confirmation.`);
    }
    if (record.decision === 'DENIED') {
      throw new ActionError('CONFIRMATION_DENIED', `Action ${String(actionId)} was denied.`);
    }
    if (record.consumedAt !== null) {
      throw new ActionError('CONFIRMATION_ALREADY_USED', `The approval for action ${String(actionId)} was already used.`);
    }
    if (this.now() >= record.expiresAt) {
      throw new ActionError('CONFIRMATION_EXPIRED', `The approval for action ${String(actionId)} has expired.`);
    }
    if (record.fingerprint !== fingerprint) {
      throw new ActionError(
        'CONFIRMATION_MISMATCH',
        `The approval for action ${String(actionId)} was given for different request arguments.`,
      );
    }
    if (!isStrengthSufficient(record.providedStrength ?? 'NONE', record.requiredStrength)) {
      throw new ActionError(
        'CONFIRMATION_STRENGTH_INSUFFICIENT',
        `Action ${String(actionId)} requires ${record.requiredStrength} confirmation.`,
      );
    }

    record.consumedAt = this.now();
    return snapshot(record);
  }

  /** Retains challenges so expiry reason and audit metadata remain deterministic. */
  pruneExpired(): number {
    return 0;
  }

  get size(): number {
    return this.records.size;
  }
}
