import type {
  ActionPreview,
  ActionResult,
  ArvexSkill,
  RiskLevel,
  SkillContext,
  ValidationResult,
} from '../actionTypes';

/**
 * Test-only skills for the ARVEX Action Engine.
 *
 * None of these touch the operating system, the network, the ARVEX Brain
 * vault or any provider. They exist so the authority model (permission,
 * confirmation, idempotency, cancellation, timeout) can be proven before any
 * real side effect exists. They are never registered by production code.
 */

/** Stand-in for a future WhatsApp body; must never reach an ActionReceipt. */
export const SENSITIVE_TEST_PAYLOAD = 'GUNAYDIN-KARDESIM-GIZLI-METIN';

function invalid(message: string): ValidationResult<never> {
  return { ok: false, code: 'INVALID_INPUT', message };
}

function asRecord(input: unknown): Record<string, unknown> | null {
  return typeof input === 'object' && input !== null && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : null;
}

abstract class CountingFakeSkill<Input, Output> implements ArvexSkill<Input, Output> {
  abstract readonly id: string;
  abstract readonly version: string;
  abstract readonly risk: RiskLevel;
  abstract readonly capabilities: readonly string[];

  /** Number of times the side-effect body actually ran. */
  executeCalls = 0;
  previewCalls = 0;

  abstract validate(input: unknown): ValidationResult<Input>;
  abstract preview(input: Input, context: SkillContext): Promise<ActionPreview>;
  abstract execute(input: Input, context: SkillContext): Promise<ActionResult<Output>>;

  reset(): void {
    this.executeCalls = 0;
    this.previewCalls = 0;
  }
}

export interface EchoInput {
  text: string;
}

export class ReadOnlyEchoSkill extends CountingFakeSkill<EchoInput, { echo: string }> {
  readonly id = 'test.echo';
  readonly version = '1.0.0';
  readonly risk: RiskLevel = 'READ_ONLY';
  readonly capabilities = ['test.read'] as const;

  validate(input: unknown): ValidationResult<EchoInput> {
    const record = asRecord(input);
    if (!record) return invalid('Echo input must be an object.');
    if (typeof record.text !== 'string' || !record.text.trim()) {
      return invalid('Echo input requires a non-empty "text" string.');
    }
    return { ok: true, value: { text: record.text } };
  }

  async preview(input: EchoInput): Promise<ActionPreview> {
    this.previewCalls += 1;
    return { summary: `Echo "${input.text}".`, risk: this.risk };
  }

  async execute(input: EchoInput): Promise<ActionResult<{ echo: string }>> {
    this.executeCalls += 1;
    return { status: 'SUCCEEDED', output: { echo: input.text } };
  }
}

export interface CounterInput {
  amount: number;
}

function validateCounter(input: unknown, label: string): ValidationResult<CounterInput> {
  const record = asRecord(input);
  if (!record) return invalid(`${label} input must be an object.`);
  const amount = typeof record.amount === 'undefined' ? 1 : record.amount;
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) {
    return invalid(`${label} input requires a positive "amount".`);
  }
  return { ok: true, value: { amount } };
}

/** LOCAL_ACTION: runs unattended by default under the v0.5.0 policy. */
export class LocalCounterSkill extends CountingFakeSkill<CounterInput, { total: number }> {
  readonly id: string = 'test.local_counter';
  readonly version = '1.0.0';
  readonly risk: RiskLevel = 'LOCAL_ACTION';
  readonly capabilities = ['test.local'] as const;

  total = 0;

  validate(input: unknown): ValidationResult<CounterInput> {
    return validateCounter(input, 'Local counter');
  }

  async preview(input: CounterInput): Promise<ActionPreview> {
    this.previewCalls += 1;
    return { summary: `Increase the local counter by ${input.amount}.`, risk: this.risk };
  }

  async execute(input: CounterInput): Promise<ActionResult<{ total: number }>> {
    this.executeCalls += 1;
    this.total += input.amount;
    return { status: 'SUCCEEDED', output: { total: this.total } };
  }

  reset(): void {
    super.reset();
    this.total = 0;
  }
}

/** A LOCAL_ACTION that opts into confirmation through the policy API. */
export class ForcedConfirmationLocalSkill extends LocalCounterSkill {
  readonly id: string = 'test.local_forced';
  readonly requiresConfirmation = true;
}

export interface ExternalWriteInput {
  recipient: string;
  message: string;
}

/** EXTERNAL_WRITE: the future "send a WhatsApp message" shape. */
export class ExternalWriteCounterSkill extends CountingFakeSkill<ExternalWriteInput, { sent: number }> {
  readonly id = 'test.external_write';
  readonly version = '1.0.0';
  readonly risk: RiskLevel = 'EXTERNAL_WRITE';
  readonly capabilities = ['test.external'] as const;

  sent = 0;
  lastMessage: string | null = null;

  validate(input: unknown): ValidationResult<ExternalWriteInput> {
    const record = asRecord(input);
    if (!record) return invalid('External write input must be an object.');
    if (typeof record.recipient !== 'string' || !record.recipient.trim()) {
      return invalid('External write input requires a "recipient".');
    }
    if (typeof record.message !== 'string' || !record.message.trim()) {
      return invalid('External write input requires a "message".');
    }
    return { ok: true, value: { recipient: record.recipient, message: record.message } };
  }

  async preview(input: ExternalWriteInput): Promise<ActionPreview> {
    this.previewCalls += 1;
    return {
      summary: `Send "${input.message}" to ${input.recipient}.`,
      details: [`recipient=${input.recipient}`],
      risk: this.risk,
    };
  }

  async execute(input: ExternalWriteInput): Promise<ActionResult<{ sent: number }>> {
    this.executeCalls += 1;
    this.sent += 1;
    this.lastMessage = input.message;
    return { status: 'SUCCEEDED', output: { sent: this.sent } };
  }

  reset(): void {
    super.reset();
    this.sent = 0;
    this.lastMessage = null;
  }
}

export interface DestructiveInput {
  target: string;
}

/** DESTRUCTIVE: always needs a STRONG confirmation. */
export class DestructiveCounterSkill extends CountingFakeSkill<DestructiveInput, { destroyed: number }> {
  readonly id = 'test.destructive';
  readonly version = '1.0.0';
  readonly risk: RiskLevel = 'DESTRUCTIVE';
  readonly capabilities = ['test.destructive'] as const;

  destroyed = 0;

  validate(input: unknown): ValidationResult<DestructiveInput> {
    const record = asRecord(input);
    if (!record) return invalid('Destructive input must be an object.');
    if (typeof record.target !== 'string' || !record.target.trim()) {
      return invalid('Destructive input requires a "target".');
    }
    return { ok: true, value: { target: record.target } };
  }

  async preview(input: DestructiveInput): Promise<ActionPreview> {
    this.previewCalls += 1;
    return { summary: `Destroy the fake target ${input.target}.`, risk: this.risk };
  }

  async execute(): Promise<ActionResult<{ destroyed: number }>> {
    this.executeCalls += 1;
    this.destroyed += 1;
    return { status: 'SUCCEEDED', output: { destroyed: this.destroyed } };
  }

  reset(): void {
    super.reset();
    this.destroyed = 0;
  }
}

/** FORBIDDEN: registered so the policy can prove it never executes. */
export class ForbiddenSkill extends CountingFakeSkill<Record<string, never>, never> {
  readonly id = 'test.forbidden';
  readonly version = '1.0.0';
  readonly risk: RiskLevel = 'FORBIDDEN';
  readonly capabilities = ['test.forbidden'] as const;

  validate(): ValidationResult<Record<string, never>> {
    return { ok: true, value: {} };
  }

  async preview(): Promise<ActionPreview> {
    this.previewCalls += 1;
    return { summary: 'This action can never run.', risk: this.risk };
  }

  async execute(): Promise<ActionResult<never>> {
    this.executeCalls += 1;
    throw new Error('A FORBIDDEN skill must never be executed.');
  }
}

export interface SlowInput {
  label: string;
}

/**
 * A skill that stays pending until it is released, aborted or cancelled.
 * Used for cancellation-while-running and execution-timeout coverage.
 */
export class CancellableSlowFakeSkill extends CountingFakeSkill<SlowInput, { label: string }> {
  readonly id = 'test.slow';
  readonly version = '1.0.0';
  readonly risk: RiskLevel = 'LOCAL_ACTION';
  readonly capabilities = ['test.slow'] as const;

  cancelCalls = 0;
  completedNormally = 0;
  private release: (() => void) | null = null;

  validate(input: unknown): ValidationResult<SlowInput> {
    const record = asRecord(input);
    if (!record) return invalid('Slow input must be an object.');
    const label = typeof record.label === 'string' ? record.label : 'slow';
    return { ok: true, value: { label } };
  }

  async preview(input: SlowInput): Promise<ActionPreview> {
    this.previewCalls += 1;
    return { summary: `Run the slow fake skill (${input.label}).`, risk: this.risk };
  }

  execute(input: SlowInput, context: SkillContext): Promise<ActionResult<{ label: string }>> {
    this.executeCalls += 1;
    return new Promise((resolve) => {
      this.release = () => {
        this.completedNormally += 1;
        resolve({ status: 'SUCCEEDED', output: { label: input.label } });
      };
      context.signal.addEventListener(
        'abort',
        () => resolve({ status: 'FAILED', errorCode: 'ACTION_CANCELLED', errorMessage: 'Aborted.' }),
        { once: true },
      );
    });
  }

  async cancel(): Promise<void> {
    this.cancelCalls += 1;
  }

  /** Lets a pending execution finish successfully. */
  finish(): void {
    this.release?.();
    this.release = null;
  }

  reset(): void {
    super.reset();
    this.cancelCalls = 0;
    this.completedNormally = 0;
    this.release = null;
  }
}

export interface FakeSkillSet {
  echo: ReadOnlyEchoSkill;
  local: LocalCounterSkill;
  localForced: ForcedConfirmationLocalSkill;
  externalWrite: ExternalWriteCounterSkill;
  destructive: DestructiveCounterSkill;
  forbidden: ForbiddenSkill;
  slow: CancellableSlowFakeSkill;
}

/** Fresh instances per test, so counters never leak between cases. */
export function createFakeSkills(): FakeSkillSet {
  return {
    echo: new ReadOnlyEchoSkill(),
    local: new LocalCounterSkill(),
    localForced: new ForcedConfirmationLocalSkill(),
    externalWrite: new ExternalWriteCounterSkill(),
    destructive: new DestructiveCounterSkill(),
    forbidden: new ForbiddenSkill(),
    slow: new CancellableSlowFakeSkill(),
  };
}

export function fakeSkillList(set: FakeSkillSet): ArvexSkill[] {
  return [set.echo, set.local, set.localForced, set.externalWrite, set.destructive, set.forbidden, set.slow] as ArvexSkill[];
}
