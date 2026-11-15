/**
 * Deterministic error vocabulary for the ARVEX Action Engine.
 *
 * Every refusal the engine can produce has a stable machine code. Codes are the
 * only error detail that reaches an ActionReceipt, so they must never carry
 * skill payload (recipient, message body, file path, generation prompt).
 */

export type ActionErrorCode =
  // registry
  | 'UNKNOWN_SKILL'
  | 'DUPLICATE_SKILL_ID'
  | 'SKILL_CONTRACT_VIOLATION'
  // request
  | 'INVALID_INPUT'
  | 'IDEMPOTENCY_CONFLICT'
  // authority
  | 'RISK_FORBIDDEN'
  | 'CONFIRMATION_MISSING'
  | 'CONFIRMATION_EXPIRED'
  | 'CONFIRMATION_DENIED'
  | 'CONFIRMATION_MISMATCH'
  | 'CONFIRMATION_ALREADY_USED'
  | 'CONFIRMATION_STRENGTH_INSUFFICIENT'
  | 'CONFIRMATION_NOT_OPEN'
  // lifecycle
  | 'ACTION_NOT_FOUND'
  | 'ACTION_TERMINAL'
  | 'ACTION_EXPIRED'
  | 'ACTION_CANCELLED'
  | 'INVALID_TRANSITION'
  // execution
  | 'EXECUTION_TIMEOUT'
  | 'SKILL_FAILED'
  | 'INTERNAL';

/** The single error type thrown by the Action Engine. */
export class ActionError extends Error {
  readonly code: ActionErrorCode;

  constructor(code: ActionErrorCode, message: string) {
    super(message);
    this.name = 'ActionError';
    this.code = code;
  }
}

export function isActionError(value: unknown): value is ActionError {
  return value instanceof ActionError;
}

/** Narrows an unknown thrown value to a code without leaking foreign messages. */
export function errorCodeOf(value: unknown, fallback: ActionErrorCode = 'INTERNAL'): ActionErrorCode {
  return isActionError(value) ? value.code : fallback;
}
