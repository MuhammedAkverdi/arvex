import type { ActionErrorCode } from './actionErrors';

declare const actionIdBrand: unique symbol;
declare const skillIdBrand: unique symbol;

/** Immutable identity of a single proposed action. Confirmation binds to this. */
export type ActionId = string & { readonly [actionIdBrand]: true };
/** Identity of a registered skill. Never derived from free model text. */
export type SkillId = string & { readonly [skillIdBrand]: true };

export function asActionId(value: string): ActionId {
  return value as ActionId;
}

export function asSkillId(value: string): SkillId {
  return value as SkillId;
}

export const RISK_LEVELS = [
  'READ_ONLY',
  'LOCAL_ACTION',
  'EXTERNAL_WRITE',
  'DESTRUCTIVE',
  'FORBIDDEN',
] as const;

export type RiskLevel = (typeof RISK_LEVELS)[number];

export const ACTION_STATES = [
  'PROPOSED',
  'VALIDATED',
  'WAITING_CONFIRMATION',
  'APPROVED',
  'RUNNING',
  'SUCCEEDED',
  'FAILED',
  'CANCELLED',
  'EXPIRED',
] as const;

export type ActionState = (typeof ACTION_STATES)[number];

/** Ordered strength ladder; a policy requirement can only be escalated. */
export type ConfirmationStrength = 'NONE' | 'STANDARD' | 'STRONG';

export const CONFIRMATION_STRENGTH_RANK: Readonly<Record<ConfirmationStrength, number>> = Object.freeze({
  NONE: 0,
  STANDARD: 1,
  STRONG: 2,
});

export type ConfirmationDecision = 'APPROVED' | 'DENIED';

/** Where a proposal came from. Origin is diagnostic only, never authority. */
export interface ActionOrigin {
  kind: 'model' | 'user' | 'system' | 'test';
  reference?: string;
}

export interface ActionRequest {
  skillId: SkillId | string;
  input: unknown;
  origin?: ActionOrigin;
  /**
   * Caller-stable key. Re-proposing with the same key returns the same action
   * instead of creating a second one, so a reconnect cannot duplicate a send.
   */
  idempotencyKey?: string;
}

/**
 * What a human is shown before approving. The engine treats the preview as
 * display data: it is never written into an ActionReceipt.
 */
export interface ActionPreview {
  summary: string;
  details?: readonly string[];
  risk: RiskLevel;
}

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; code?: ActionErrorCode; message: string };

export interface ActionResult<Output> {
  status: 'SUCCEEDED' | 'FAILED';
  output?: Output;
  errorCode?: ActionErrorCode;
  /** Skill-authored text. Kept out of receipts unless explicitly opted in. */
  errorMessage?: string;
}

/** Everything a skill is allowed to know about the action running it. */
export interface SkillContext {
  readonly actionId: ActionId;
  readonly skillId: SkillId;
  readonly idempotencyKey: string;
  readonly attempt: number;
  readonly signal: AbortSignal;
  /** Epoch ms after which the runtime abandons this execution. */
  readonly deadlineAt: number;
  now(): number;
}

export interface ArvexSkill<Input = unknown, Output = unknown> {
  readonly id: SkillId | string;
  readonly version: string;
  readonly risk: RiskLevel;
  readonly capabilities: readonly string[];
  /** Forces confirmation for a risk class that would not otherwise need it. */
  readonly requiresConfirmation?: boolean;
  /** Escalates, never lowers, the strength the policy demands. */
  readonly confirmationStrength?: ConfirmationStrength;
  /** Per-skill execution budget, clamped by the runtime maximum. */
  readonly timeoutMs?: number;

  validate(input: unknown): ValidationResult<Input>;
  preview(input: Input, context: SkillContext): Promise<ActionPreview>;
  execute(input: Input, context: SkillContext): Promise<ActionResult<Output>>;
  cancel?(actionId: ActionId): Promise<void>;
}

/**
 * Frozen snapshot taken at registration. All policy and routing decisions read
 * the descriptor, so mutating a skill object afterwards cannot change its
 * risk class or identity.
 */
export interface SkillDescriptor {
  readonly id: SkillId;
  readonly version: string;
  readonly risk: RiskLevel;
  readonly capabilities: readonly string[];
  readonly requiresConfirmation: boolean;
  readonly confirmationStrength: ConfirmationStrength | null;
  readonly timeoutMs: number | null;
  readonly supportsCancel: boolean;
}

export interface ConfirmationReceiptInfo {
  readonly required: boolean;
  readonly requiredStrength: ConfirmationStrength;
  readonly providedStrength: ConfirmationStrength | null;
  readonly decision: ConfirmationDecision | null;
  readonly decidedAt: number | null;
  readonly expiresAt: number | null;
}

export type ActionOutcomeStatus = 'SUCCEEDED' | 'FAILED' | 'CANCELLED' | 'EXPIRED';

/**
 * Safe metadata record of a finished action. Deliberately excludes the skill
 * input, the skill output and the preview text: a future WhatsApp body must
 * not become an audit log entry.
 */
export interface ActionReceipt {
  readonly actionId: ActionId;
  readonly skillId: SkillId;
  readonly skillVersion: string;
  readonly risk: RiskLevel;
  readonly state: ActionState;
  readonly status: ActionOutcomeStatus;
  readonly idempotencyKey: string;
  readonly requestFingerprint: string;
  readonly confirmation: ConfirmationReceiptInfo;
  readonly createdAt: number;
  readonly startedAt: number | null;
  readonly completedAt: number;
  readonly durationMs: number | null;
  readonly attempts: number;
  readonly errorCode: ActionErrorCode | null;
  readonly errorMessage: string | null;
}

export function isTerminalState(state: ActionState): boolean {
  return state === 'SUCCEEDED' || state === 'FAILED' || state === 'CANCELLED' || state === 'EXPIRED';
}
