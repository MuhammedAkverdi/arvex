import crypto from 'node:crypto';
import { ActionError, isActionError, type ActionErrorCode } from './actionErrors';
import { createSystemScheduler, type ActionScheduler } from './actionClock';
import { cloneInput, deepFreeze, requestFingerprint } from './actionFingerprint';
import { buildReceipt } from './actionReceipt';
import { isTerminal } from './actionStateMachine';
import { InMemoryActionStore, applyTransition, type ActionRecord, type ActionStore } from './actionStore';
import {
  asActionId,
  type ActionId,
  type ActionPreview,
  type ActionReceipt,
  type ActionRequest,
  type ActionState,
  type ArvexSkill,
  type ConfirmationDecision,
  type ConfirmationStrength,
  type RiskLevel,
  type SkillContext,
  type SkillDescriptor,
  type SkillId,
} from './actionTypes';
import { ConfirmationStore, DEFAULT_CONFIRMATION_TTL_MS } from './confirmationStore';
import { PermissionPolicy } from './permissionPolicy';
import { SkillRuntime, DEFAULT_PREVIEW_TIMEOUT_MS } from './skillRuntime';
import type { SkillRegistry } from './skillRegistry';

export const DEFAULT_ACTION_TTL_MS = 600_000;

/** Engine-authored text for every receipt. Skill-authored strings never leak. */
const RECEIPT_MESSAGES: Readonly<Record<ActionErrorCode, string>> = Object.freeze({
  UNKNOWN_SKILL: 'The requested skill is not registered.',
  DUPLICATE_SKILL_ID: 'The skill id is already registered.',
  SKILL_CONTRACT_VIOLATION: 'The skill violated the ARVEX skill contract.',
  INVALID_INPUT: 'The request arguments failed skill validation.',
  IDEMPOTENCY_CONFLICT: 'The idempotency key is already bound to different arguments.',
  RISK_FORBIDDEN: 'The skill is in the FORBIDDEN risk class and never executes.',
  CONFIRMATION_MISSING: 'The action has no recorded confirmation.',
  CONFIRMATION_EXPIRED: 'The confirmation expired before execution.',
  CONFIRMATION_DENIED: 'The action was denied.',
  CONFIRMATION_MISMATCH: 'The confirmation does not match the request arguments.',
  CONFIRMATION_ALREADY_USED: 'The approval was already used.',
  CONFIRMATION_STRENGTH_INSUFFICIENT: 'The action requires a stronger confirmation.',
  CONFIRMATION_NOT_OPEN: 'No confirmation is open for the action.',
  ACTION_NOT_FOUND: 'The action is unknown.',
  ACTION_TERMINAL: 'The action already reached a terminal state.',
  ACTION_EXPIRED: 'The action expired before execution.',
  ACTION_CANCELLED: 'The action was cancelled.',
  INVALID_TRANSITION: 'The action is not in an executable state.',
  EXECUTION_TIMEOUT: 'The skill exceeded its execution budget.',
  SKILL_FAILED: 'The skill reported a failure.',
  INTERNAL: 'The Action Engine reached an unexpected state.',
});

function receiptMessage(code: ActionErrorCode): string {
  return RECEIPT_MESSAGES[code] ?? RECEIPT_MESSAGES.INTERNAL;
}

export interface ActionRouterOptions {
  registry: SkillRegistry;
  policy?: PermissionPolicy;
  scheduler?: ActionScheduler;
  store?: ActionStore;
  runtime?: SkillRuntime;
  confirmationTtlMs?: number;
  actionTtlMs?: number;
  defaultTimeoutMs?: number;
  maxTimeoutMs?: number;
  previewTimeoutMs?: number;
  idFactory?: () => string;
}

export interface ProposeOutcome {
  readonly ok: boolean;
  readonly actionId: ActionId | null;
  readonly state: ActionState;
  readonly skillId: SkillId | null;
  readonly risk: RiskLevel | null;
  readonly requiresConfirmation: boolean;
  readonly requiredStrength: ConfirmationStrength;
  readonly preview: ActionPreview | null;
  readonly requestFingerprint: string | null;
  readonly idempotencyKey: string | null;
  readonly confirmationExpiresAt: number | null;
  readonly replayed: boolean;
  readonly errorCode: ActionErrorCode | null;
  readonly errorMessage: string | null;
  readonly receipt: ActionReceipt | null;
}

export interface ConfirmOutcome {
  readonly ok: boolean;
  readonly actionId: ActionId;
  readonly state: ActionState;
  readonly decision: ConfirmationDecision | null;
  readonly errorCode: ActionErrorCode | null;
  readonly errorMessage: string | null;
  readonly receipt: ActionReceipt | null;
}

export interface ExecuteOutcome {
  readonly ok: boolean;
  readonly actionId: ActionId;
  readonly state: ActionState;
  readonly receipt: ActionReceipt | null;
  /** True when a duplicate execute returned the first execution's receipt. */
  readonly replayed: boolean;
  readonly errorCode: ActionErrorCode | null;
  readonly errorMessage: string | null;
}

export interface ConfirmOptions {
  strength?: ConfirmationStrength;
  /** The fingerprint the confirming surface believes it approves. */
  fingerprint?: string;
}

interface ActionRuntimeState {
  abortController: AbortController;
  execution: Promise<ActionReceipt> | null;
}

/**
 * The single authority boundary of ARVEX.
 *
 * A caller — including the language model — may only PROPOSE. The router
 * validates, applies the permission policy, holds the action-scoped
 * confirmation, and is the only component that ever asks the runtime to
 * execute a skill.
 */
export class ActionRouter {
  private readonly registry: SkillRegistry;
  private readonly policy: PermissionPolicy;
  private readonly scheduler: ActionScheduler;
  private readonly store: ActionStore;
  private readonly runtime: SkillRuntime;
  private readonly confirmations: ConfirmationStore;
  private readonly runtimeStates = new Map<string, ActionRuntimeState>();
  private readonly confirmationTtlMs: number;
  private readonly actionTtlMs: number;
  private readonly previewTimeoutMs: number;
  private readonly idFactory: () => string;

  constructor(options: ActionRouterOptions) {
    this.registry = options.registry;
    this.policy = options.policy ?? new PermissionPolicy();
    this.scheduler = options.scheduler ?? createSystemScheduler();
    this.store = options.store ?? new InMemoryActionStore();
    this.runtime = options.runtime ?? new SkillRuntime({
      scheduler: this.scheduler,
      defaultTimeoutMs: options.defaultTimeoutMs,
      maxTimeoutMs: options.maxTimeoutMs,
      previewTimeoutMs: options.previewTimeoutMs,
    });
    this.confirmationTtlMs = options.confirmationTtlMs ?? DEFAULT_CONFIRMATION_TTL_MS;
    this.actionTtlMs = options.actionTtlMs ?? DEFAULT_ACTION_TTL_MS;
    this.previewTimeoutMs = options.previewTimeoutMs ?? DEFAULT_PREVIEW_TIMEOUT_MS;
    this.idFactory = options.idFactory ?? defaultActionId;
    this.confirmations = new ConfirmationStore({
      now: () => this.scheduler.now(),
      ttlMs: this.confirmationTtlMs,
    });
  }

  listCapabilities(): ReturnType<SkillRegistry['listCapabilities']> {
    return this.registry.listCapabilities();
  }

  getState(actionId: ActionId): ActionState | null {
    const record = this.store.get(actionId);
    if (!record) return null;
    this.expireIfElapsed(record);
    return record.state;
  }

  getReceipt(actionId: ActionId): ActionReceipt | null {
    const record = this.store.get(actionId);
    if (!record) return null;
    this.expireIfElapsed(record);
    return record.receipt;
  }

  getPreview(actionId: ActionId): ActionPreview | null {
    return this.store.get(actionId)?.preview ?? null;
  }

  // ---------------------------------------------------------------- propose

  async propose(request: ActionRequest): Promise<ProposeOutcome> {
    const skillIdRaw = typeof request.skillId === 'string' ? request.skillId.trim() : '';

    let entry: { descriptor: SkillDescriptor; skill: ArvexSkill };
    try {
      entry = this.registry.requireEntry(skillIdRaw);
    } catch (error) {
      // Unknown skill: nothing is admitted to the store, nothing can execute.
      return this.rejectProposal('UNKNOWN_SKILL', messageOf(error, receiptMessage('UNKNOWN_SKILL')));
    }
    const { descriptor, skill } = entry;

    const permission = this.policy.decide(descriptor);
    if (!permission.allowed) {
      const record = this.createRecord(descriptor, request, cloneInput(request.input), null);
      record.permission = permission;
      return this.failProposal(record, permission.reasonCode ?? 'RISK_FORBIDDEN', permission.reason);
    }

    let validated: unknown;
    try {
      const validation = skill.validate(request.input);
      if (!validation.ok) {
        const record = this.createRecord(descriptor, request, cloneInput(request.input), null);
        record.permission = permission;
        return this.failProposal(record, validation.code ?? 'INVALID_INPUT', validation.message);
      }
      validated = validation.value;
    } catch (error) {
      const record = this.createRecord(descriptor, request, cloneInput(request.input), null);
      record.permission = permission;
      return this.failProposal(record, 'SKILL_CONTRACT_VIOLATION', messageOf(error, 'Skill validation threw.'));
    }

    const input = deepFreeze(cloneInput(validated));
    const fingerprint = requestFingerprint(descriptor.id, descriptor.version, input);

    const explicitKey = typeof request.idempotencyKey === 'string' ? request.idempotencyKey.trim() : '';
    if (explicitKey) {
      const existing = this.store.findByIdempotencyKey(explicitKey);
      if (existing) {
        if (existing.requestFingerprint !== fingerprint) {
          return this.rejectProposal(
            'IDEMPOTENCY_CONFLICT',
            `Idempotency key "${explicitKey}" is already bound to different arguments.`,
          );
        }
        this.expireIfElapsed(existing);
        // Reconnect/retry replay: the caller gets the original action back.
        return this.describeProposal(existing, true);
      }
    }

    const record = this.createRecord(descriptor, request, input, explicitKey || null);
    record.permission = permission;
    record.requestFingerprint = fingerprint;

    let preview: ActionPreview;
    try {
      preview = await this.runtime.preview(skill, input, this.buildContext(record, this.previewTimeoutMs));
    } catch (error) {
      return this.failProposal(record, 'SKILL_CONTRACT_VIOLATION', messageOf(error, 'Skill preview failed.'));
    }
    record.preview = Object.freeze({ ...preview, risk: descriptor.risk });

    applyTransition(record, 'VALIDATED', this.scheduler.now());

    if (permission.requiresConfirmation) {
      this.confirmations.open(record.actionId, fingerprint, permission.requiredStrength, this.confirmationTtlMs);
      applyTransition(record, 'WAITING_CONFIRMATION', this.scheduler.now());
    } else {
      applyTransition(record, 'APPROVED', this.scheduler.now());
    }
    this.store.update(record);

    return this.describeProposal(record, false);
  }

  // ---------------------------------------------------------------- confirm

  confirm(actionId: ActionId, decision: ConfirmationDecision, options: ConfirmOptions = {}): ConfirmOutcome {
    const record = this.store.get(actionId);
    if (!record) {
      return {
        ok: false,
        actionId,
        state: 'FAILED',
        decision: null,
        errorCode: 'ACTION_NOT_FOUND',
        errorMessage: receiptMessage('ACTION_NOT_FOUND'),
        receipt: null,
      };
    }

    if (isTerminal(record.state)) {
      return this.confirmOutcome(record, null, 'ACTION_TERMINAL', receiptMessage('ACTION_TERMINAL'));
    }
    if (this.expireIfElapsed(record)) {
      return this.confirmOutcome(record, null, 'ACTION_EXPIRED', receiptMessage('ACTION_EXPIRED'));
    }
    if (record.state !== 'WAITING_CONFIRMATION') {
      return this.confirmOutcome(record, null, 'INVALID_TRANSITION', 'The action is not waiting for confirmation.');
    }

    let confirmed;
    try {
      confirmed = this.confirmations.decide(record.actionId, {
        decision,
        providedStrength: options.strength,
        fingerprint: options.fingerprint,
      });
    } catch (error) {
      const code = isActionError(error) ? error.code : 'INTERNAL';
      // A refused confirmation never advances the action; it stays waiting.
      return this.confirmOutcome(record, null, code, messageOf(error, receiptMessage(code)));
    }

    const now = this.scheduler.now();
    if (confirmed.decision === 'DENIED') {
      // Deny is terminal: this action can never execute, now or later.
      const receipt = this.finalize(record, 'CANCELLED', 'CONFIRMATION_DENIED', now);
      return {
        ok: true,
        actionId: record.actionId,
        state: record.state,
        decision: 'DENIED',
        errorCode: 'CONFIRMATION_DENIED',
        errorMessage: receiptMessage('CONFIRMATION_DENIED'),
        receipt,
      };
    }

    applyTransition(record, 'APPROVED', now);
    this.store.update(record);
    return {
      ok: true,
      actionId: record.actionId,
      state: record.state,
      decision: 'APPROVED',
      errorCode: null,
      errorMessage: null,
      receipt: null,
    };
  }

  // ---------------------------------------------------------------- execute

  async execute(actionId: ActionId): Promise<ExecuteOutcome> {
    const record = this.store.get(actionId);
    if (!record) {
      return {
        ok: false,
        actionId,
        state: 'FAILED',
        receipt: null,
        replayed: false,
        errorCode: 'ACTION_NOT_FOUND',
        errorMessage: receiptMessage('ACTION_NOT_FOUND'),
      };
    }

    // Idempotency gate #1: a finished action replays its receipt, never its
    // side effect. This is what makes a reconnect-driven retry safe.
    if (record.receipt) {
      return this.executeOutcome(record, record.receipt, true);
    }

    // Idempotency gate #2: a concurrent duplicate joins the in-flight run.
    const runtimeState = this.requireRuntimeState(record);
    if (runtimeState.execution) {
      const receipt = await runtimeState.execution;
      return this.executeOutcome(record, receipt, true);
    }

    if (isTerminal(record.state)) {
      const receipt = this.finalize(record, record.state, record.errorCode ?? 'ACTION_TERMINAL', this.scheduler.now());
      return this.executeOutcome(record, receipt, true);
    }
    if (this.expireIfElapsed(record)) {
      return this.executeOutcome(record, record.receipt, false);
    }

    if (record.state === 'WAITING_CONFIRMATION') {
      // Fail closed without killing the action: the human may still approve.
      return {
        ok: false,
        actionId: record.actionId,
        state: record.state,
        receipt: null,
        replayed: false,
        errorCode: 'CONFIRMATION_MISSING',
        errorMessage: receiptMessage('CONFIRMATION_MISSING'),
      };
    }
    if (record.state !== 'APPROVED') {
      return {
        ok: false,
        actionId: record.actionId,
        state: record.state,
        receipt: null,
        replayed: false,
        errorCode: 'INVALID_TRANSITION',
        errorMessage: receiptMessage('INVALID_TRANSITION'),
      };
    }

    if (record.permission?.requiresConfirmation) {
      try {
        // Single-use redemption, bound to this action id and these arguments.
        this.confirmations.consume(record.actionId, record.requestFingerprint);
      } catch (error) {
        const code = isActionError(error) ? error.code : 'INTERNAL';
        const terminalState: ActionState = code === 'CONFIRMATION_EXPIRED' ? 'EXPIRED' : 'FAILED';
        const receipt = this.finalize(record, terminalState, code, this.scheduler.now());
        return this.executeOutcome(record, receipt, false);
      }
    }

    const now = this.scheduler.now();
    applyTransition(record, 'RUNNING', now);
    record.startedAt = now;
    record.attempts += 1;
    this.store.update(record);

    // No await may precede this assignment: it is what de-duplicates a
    // concurrent second execute() call for the same action.
    const execution = this.runExecution(record, runtimeState);
    runtimeState.execution = execution;

    const receipt = await execution;
    return this.executeOutcome(record, receipt, false);
  }

  private async runExecution(record: ActionRecord, runtimeState: ActionRuntimeState): Promise<ActionReceipt> {
    const { skill } = this.registry.requireEntry(record.descriptor.id);
    const timeoutMs = this.runtime.resolveTimeout(record.descriptor);
    const context = this.buildContext(record, timeoutMs);

    const result = await this.runtime.run({
      skill,
      input: record.input,
      context,
      state: record.state,
      timeoutMs,
      onTimeout: () => runtimeState.abortController.abort(),
    });

    const now = this.scheduler.now();
    if (isTerminal(record.state)) {
      // Cancelled (or otherwise finalized) mid-run: the existing terminal
      // receipt stands. A late skill success never becomes a fake success.
      return record.receipt ?? this.finalize(record, record.state, record.errorCode ?? 'ACTION_CANCELLED', now);
    }

    if (result.status === 'SUCCEEDED') {
      applyTransition(record, 'SUCCEEDED', now);
      record.errorCode = null;
      record.errorMessage = null;
      record.completedAt = now;
      record.receipt = buildReceipt(record, this.confirmations.get(record.actionId), now);
      this.store.update(record);
      return record.receipt;
    }

    return this.finalize(record, 'FAILED', result.errorCode ?? 'SKILL_FAILED', now);
  }

  // ----------------------------------------------------------------- cancel

  async cancel(actionId: ActionId): Promise<ExecuteOutcome> {
    const record = this.store.get(actionId);
    if (!record) {
      return {
        ok: false,
        actionId,
        state: 'FAILED',
        receipt: null,
        replayed: false,
        errorCode: 'ACTION_NOT_FOUND',
        errorMessage: receiptMessage('ACTION_NOT_FOUND'),
      };
    }

    if (isTerminal(record.state)) {
      // A terminal action never returns to RUNNING and is never un-done.
      return {
        ok: false,
        actionId: record.actionId,
        state: record.state,
        receipt: record.receipt,
        replayed: true,
        errorCode: 'ACTION_TERMINAL',
        errorMessage: receiptMessage('ACTION_TERMINAL'),
      };
    }

    if (this.expireIfElapsed(record)) {
      return {
        ok: false,
        actionId: record.actionId,
        state: record.state,
        receipt: record.receipt,
        replayed: false,
        errorCode: 'ACTION_EXPIRED',
        errorMessage: receiptMessage('ACTION_EXPIRED'),
      };
    }

    record.cancelRequested = true;
    const runtimeState = this.requireRuntimeState(record);
    runtimeState.abortController.abort();

    if (record.state === 'RUNNING' && record.descriptor.supportsCancel) {
      const { skill } = this.registry.requireEntry(record.descriptor.id);
      try {
        await skill.cancel?.(record.actionId);
      } catch {
        // A skill that fails to cancel still loses its authority below.
      }
    }

    if (isTerminal(record.state)) {
      return this.executeOutcome(record, record.receipt, true);
    }

    const receipt = this.finalize(record, 'CANCELLED', 'ACTION_CANCELLED', this.scheduler.now());
    return {
      ok: true,
      actionId: record.actionId,
      state: record.state,
      receipt,
      replayed: false,
      errorCode: 'ACTION_CANCELLED',
      errorMessage: receiptMessage('ACTION_CANCELLED'),
    };
  }

  /** Expires every elapsed action and drops undecided expired confirmations. */
  sweepExpired(): number {
    let expired = 0;
    for (const record of this.store.list()) {
      if (this.expireIfElapsed(record)) expired += 1;
    }
    this.confirmations.pruneExpired();
    return expired;
  }

  // ---------------------------------------------------------------- helpers

  private createRecord(
    descriptor: SkillDescriptor,
    request: ActionRequest,
    input: unknown,
    explicitKey: string | null,
  ): ActionRecord {
    const now = this.scheduler.now();
    const actionId = asActionId(this.idFactory());
    const record: ActionRecord = {
      actionId,
      descriptor,
      input,
      state: 'PROPOSED',
      requestFingerprint: requestFingerprint(descriptor.id, descriptor.version, input),
      idempotencyKey: explicitKey ?? `act:${String(actionId)}`,
      origin: request.origin ? Object.freeze({ ...request.origin }) : null,
      permission: null,
      preview: null,
      createdAt: now,
      updatedAt: now,
      expiresAt: now + this.actionTtlMs,
      startedAt: null,
      completedAt: null,
      attempts: 0,
      errorCode: null,
      errorMessage: null,
      cancelRequested: false,
      receipt: null,
    };
    this.store.create(record);
    this.runtimeStates.set(String(actionId), { abortController: new AbortController(), execution: null });
    return record;
  }

  private requireRuntimeState(record: ActionRecord): ActionRuntimeState {
    const key = String(record.actionId);
    let state = this.runtimeStates.get(key);
    if (!state) {
      state = { abortController: new AbortController(), execution: null };
      this.runtimeStates.set(key, state);
    }
    return state;
  }

  private buildContext(record: ActionRecord, timeoutMs: number): SkillContext {
    const runtimeState = this.requireRuntimeState(record);
    const scheduler = this.scheduler;
    return Object.freeze({
      actionId: record.actionId,
      skillId: record.descriptor.id,
      idempotencyKey: record.idempotencyKey,
      attempt: Math.max(1, record.attempts),
      signal: runtimeState.abortController.signal,
      deadlineAt: scheduler.now() + timeoutMs,
      now: () => scheduler.now(),
    });
  }

  private expireIfElapsed(record: ActionRecord): boolean {
    if (isTerminal(record.state) || record.state === 'RUNNING') return false;
    if (this.scheduler.now() < record.expiresAt) return false;
    this.finalize(record, 'EXPIRED', 'ACTION_EXPIRED', this.scheduler.now());
    return true;
  }

  /** Moves an action to a terminal state and mints its receipt exactly once. */
  private finalize(
    record: ActionRecord,
    state: ActionState,
    code: ActionErrorCode,
    now: number,
  ): ActionReceipt {
    if (record.receipt) return record.receipt;
    if (record.state !== state) {
      applyTransition(record, state, now);
    }
    record.errorCode = code;
    record.errorMessage = receiptMessage(code);
    record.completedAt = now;
    record.receipt = buildReceipt(record, this.confirmations.get(record.actionId), now);
    this.store.update(record);
    return record.receipt;
  }

  private failProposal(record: ActionRecord, code: ActionErrorCode, callerMessage: string): ProposeOutcome {
    const receipt = this.finalize(record, 'FAILED', code, this.scheduler.now());
    return {
      ok: false,
      actionId: record.actionId,
      state: record.state,
      skillId: record.descriptor.id,
      risk: record.descriptor.risk,
      requiresConfirmation: record.permission?.requiresConfirmation ?? false,
      requiredStrength: record.permission?.requiredStrength ?? 'NONE',
      preview: null,
      requestFingerprint: record.requestFingerprint,
      idempotencyKey: record.idempotencyKey,
      confirmationExpiresAt: null,
      replayed: false,
      errorCode: code,
      // Caller-facing only; the receipt keeps the engine-authored message.
      errorMessage: callerMessage,
      receipt,
    };
  }

  private rejectProposal(code: ActionErrorCode, callerMessage: string): ProposeOutcome {
    return {
      ok: false,
      actionId: null,
      state: 'FAILED',
      skillId: null,
      risk: null,
      requiresConfirmation: false,
      requiredStrength: 'NONE',
      preview: null,
      requestFingerprint: null,
      idempotencyKey: null,
      confirmationExpiresAt: null,
      replayed: false,
      errorCode: code,
      errorMessage: callerMessage,
      receipt: null,
    };
  }

  private describeProposal(record: ActionRecord, replayed: boolean): ProposeOutcome {
    const confirmation = this.confirmations.get(record.actionId);
    return {
      ok: record.state === 'SUCCEEDED' || !isTerminal(record.state),
      actionId: record.actionId,
      state: record.state,
      skillId: record.descriptor.id,
      risk: record.descriptor.risk,
      requiresConfirmation: record.permission?.requiresConfirmation ?? false,
      requiredStrength: record.permission?.requiredStrength ?? 'NONE',
      preview: record.preview,
      requestFingerprint: record.requestFingerprint,
      idempotencyKey: record.idempotencyKey,
      confirmationExpiresAt: confirmation?.expiresAt ?? null,
      replayed,
      errorCode: record.errorCode,
      errorMessage: record.errorMessage,
      receipt: record.receipt,
    };
  }

  private confirmOutcome(
    record: ActionRecord,
    decision: ConfirmationDecision | null,
    code: ActionErrorCode | null,
    message: string | null,
  ): ConfirmOutcome {
    return {
      ok: code === null,
      actionId: record.actionId,
      state: record.state,
      decision,
      errorCode: code,
      errorMessage: message,
      receipt: record.receipt,
    };
  }

  private executeOutcome(record: ActionRecord, receipt: ActionReceipt | null, replayed: boolean): ExecuteOutcome {
    return {
      ok: record.state === 'SUCCEEDED',
      actionId: record.actionId,
      state: record.state,
      receipt,
      replayed,
      errorCode: receipt?.errorCode ?? record.errorCode,
      errorMessage: receipt?.errorMessage ?? record.errorMessage,
    };
  }
}

function defaultActionId(): string {
  return `act_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

function messageOf(error: unknown, fallback: string): string {
  if (error instanceof ActionError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}
