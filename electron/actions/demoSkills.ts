import {
  asSkillId,
  type ActionPreview,
  type ActionResult,
  type ArvexSkill,
  type RiskLevel,
  type ValidationResult,
} from './actionTypes';

function asRecord(input: unknown): Record<string, unknown> | null {
  return typeof input === 'object' && input !== null && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : null;
}

export interface DemoReadInput {
  query?: string;
}

export class DemoReadSkill implements ArvexSkill<DemoReadInput, { message: string }> {
  readonly id = asSkillId('demo.read');
  readonly version = '1.0.0';
  readonly risk: RiskLevel = 'READ_ONLY';
  readonly capabilities = ['demo.read'] as const;

  readCount = 0;
  previewCalls = 0;

  validate(input: unknown): ValidationResult<DemoReadInput> {
    if (input === undefined || input === null) {
      return { ok: true, value: {} };
    }
    const rec = asRecord(input);
    if (!rec) {
      return { ok: false, code: 'INVALID_INPUT', message: 'DemoRead input must be an object.' };
    }
    const query = typeof rec.query === 'string' ? rec.query : undefined;
    return { ok: true, value: { query } };
  }

  async preview(input: DemoReadInput): Promise<ActionPreview> {
    this.previewCalls += 1;
    return {
      summary: input.query ? `Demo verisi sorgulanıyor: ${input.query}.` : 'Demo verisi okunuyor.',
      risk: this.risk,
    };
  }

  async execute(): Promise<ActionResult<{ message: string }>> {
    this.readCount += 1;
    return {
      status: 'SUCCEEDED',
      output: { message: 'Demo sistem durumu normal. Tüm bileşenler aktif.' },
    };
  }

  reset(): void {
    this.readCount = 0;
    this.previewCalls = 0;
  }
}

export interface DemoLocalInput {
  amount: number;
}

export class DemoLocalSkill implements ArvexSkill<DemoLocalInput, { total: number }> {
  readonly id = asSkillId('demo.local');
  readonly version = '1.0.0';
  readonly risk: RiskLevel = 'LOCAL_ACTION';
  readonly capabilities = ['demo.local'] as const;

  count = 0;
  previewCalls = 0;

  validate(input: unknown): ValidationResult<DemoLocalInput> {
    if (input === undefined || input === null) {
      return { ok: true, value: { amount: 1 } };
    }
    const rec = asRecord(input);
    if (!rec) {
      return { ok: false, code: 'INVALID_INPUT', message: 'DemoLocal input must be an object.' };
    }
    const amount = typeof rec.amount === 'number' && Number.isFinite(rec.amount) && rec.amount > 0
      ? rec.amount
      : 1;
    return { ok: true, value: { amount } };
  }

  async preview(input: DemoLocalInput): Promise<ActionPreview> {
    this.previewCalls += 1;
    return {
      summary: `Demo yerel sayacı ${input.amount} artırılıyor.`,
      risk: this.risk,
    };
  }

  async execute(input: DemoLocalInput): Promise<ActionResult<{ total: number }>> {
    this.count += input.amount;
    return {
      status: 'SUCCEEDED',
      output: { total: this.count },
    };
  }

  reset(): void {
    this.count = 0;
    this.previewCalls = 0;
  }
}

export interface DemoExternalWriteInput {
  message: string;
  recipient: string;
}

/**
 * EXTERNAL_WRITE: requires spoken confirmation before execution.
 * Simulates an external send without any real side effects.
 */
export class DemoExternalWriteSkill implements ArvexSkill<DemoExternalWriteInput, { sent: number; message: string; recipient: string }> {
  readonly id = asSkillId('demo.external-write');
  readonly version = '1.0.0';
  readonly risk: RiskLevel = 'EXTERNAL_WRITE';
  readonly capabilities = ['demo.external'] as const;

  sentCounter = 0;
  previewCalls = 0;
  lastMessage: string | null = null;
  lastRecipient: string | null = null;

  validate(input: unknown): ValidationResult<DemoExternalWriteInput> {
    const rec = asRecord(input) ?? {};
    const message = typeof rec.message === 'string' && rec.message.trim()
      ? rec.message.trim()
      : 'Demo mesajı';
    const recipient = typeof rec.recipient === 'string' && rec.recipient.trim()
      ? rec.recipient.trim()
      : 'Demo Alıcı';
    return { ok: true, value: { message, recipient } };
  }

  async preview(input: DemoExternalWriteInput): Promise<ActionPreview> {
    this.previewCalls += 1;
    return {
      summary: 'Demo mesajını göndermeye hazırım.',
      details: [`recipient=${input.recipient}`, `message=${input.message}`],
      risk: this.risk,
    };
  }

  async execute(input: DemoExternalWriteInput): Promise<ActionResult<{ sent: number; message: string; recipient: string }>> {
    this.sentCounter += 1;
    this.lastMessage = input.message;
    this.lastRecipient = input.recipient;
    return {
      status: 'SUCCEEDED',
      output: {
        sent: this.sentCounter,
        message: input.message,
        recipient: input.recipient,
      },
    };
  }

  reset(): void {
    this.sentCounter = 0;
    this.previewCalls = 0;
    this.lastMessage = null;
    this.lastRecipient = null;
  }
}

export interface DemoSkillSet {
  read: DemoReadSkill;
  local: DemoLocalSkill;
  externalWrite: DemoExternalWriteSkill;
}

export function createDemoSkills(): DemoSkillSet {
  return {
    read: new DemoReadSkill(),
    local: new DemoLocalSkill(),
    externalWrite: new DemoExternalWriteSkill(),
  };
}

export function demoSkillList(set: DemoSkillSet): ArvexSkill[] {
  return [set.read, set.local, set.externalWrite] as ArvexSkill[];
}
