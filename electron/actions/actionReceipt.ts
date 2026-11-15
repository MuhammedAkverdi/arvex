import type { ConfirmationRecord } from './confirmationStore';
import type { ActionRecord } from './actionStore';
import type {
  ActionOutcomeStatus,
  ActionReceipt,
  ActionState,
  ConfirmationReceiptInfo,
} from './actionTypes';

function statusOf(state: ActionState): ActionOutcomeStatus {
  switch (state) {
    case 'SUCCEEDED':
      return 'SUCCEEDED';
    case 'CANCELLED':
      return 'CANCELLED';
    case 'EXPIRED':
      return 'EXPIRED';
    default:
      return 'FAILED';
  }
}

function confirmationInfo(
  record: ActionRecord,
  confirmation: ConfirmationRecord | null,
): ConfirmationReceiptInfo {
  const required = record.permission?.requiresConfirmation === true;
  return Object.freeze({
    required,
    requiredStrength: record.permission?.requiredStrength ?? 'NONE',
    providedStrength: confirmation?.providedStrength ?? null,
    decision: confirmation?.decision ?? null,
    decidedAt: confirmation?.decidedAt ?? null,
    expiresAt: confirmation?.expiresAt ?? null,
  });
}

/**
 * Builds the safe audit record for a finished action.
 *
 * Deliberately excluded: the skill input, the skill output and the preview
 * text. A future WhatsApp body, file path or generation prompt must not become
 * an audit log entry just because the action completed.
 */
export function buildReceipt(
  record: ActionRecord,
  confirmation: ConfirmationRecord | null,
  completedAt: number,
): ActionReceipt {
  const startedAt = record.startedAt;
  return Object.freeze({
    actionId: record.actionId,
    skillId: record.descriptor.id,
    skillVersion: record.descriptor.version,
    risk: record.descriptor.risk,
    state: record.state,
    status: statusOf(record.state),
    idempotencyKey: record.idempotencyKey,
    requestFingerprint: record.requestFingerprint,
    confirmation: confirmationInfo(record, confirmation),
    createdAt: record.createdAt,
    startedAt,
    completedAt,
    durationMs: startedAt === null ? null : Math.max(0, completedAt - startedAt),
    attempts: record.attempts,
    errorCode: record.errorCode,
    errorMessage: record.errorMessage,
  });
}
