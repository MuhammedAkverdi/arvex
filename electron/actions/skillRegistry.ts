import { ActionError } from './actionErrors';
import {
  RISK_LEVELS,
  asSkillId,
  type ArvexSkill,
  type ConfirmationStrength,
  type RiskLevel,
  type SkillDescriptor,
  type SkillId,
} from './actionTypes';

const VALID_STRENGTHS: readonly ConfirmationStrength[] = ['NONE', 'STANDARD', 'STRONG'];

function requireFunction(skill: ArvexSkill, key: 'validate' | 'preview' | 'execute'): void {
  if (typeof (skill as unknown as Record<string, unknown>)[key] !== 'function') {
    throw new ActionError('SKILL_CONTRACT_VIOLATION', `Skill is missing a ${key}() implementation.`);
  }
}

function describe(skill: ArvexSkill): SkillDescriptor {
  if (typeof skill !== 'object' || skill === null) {
    throw new ActionError('SKILL_CONTRACT_VIOLATION', 'A skill must be an object.');
  }
  const id = typeof skill.id === 'string' ? skill.id.trim() : '';
  if (!id) {
    throw new ActionError('SKILL_CONTRACT_VIOLATION', 'A skill must declare a non-empty id.');
  }
  const version = typeof skill.version === 'string' ? skill.version.trim() : '';
  if (!version) {
    throw new ActionError('SKILL_CONTRACT_VIOLATION', `Skill "${id}" must declare a non-empty version.`);
  }
  if (!(RISK_LEVELS as readonly string[]).includes(skill.risk)) {
    throw new ActionError('SKILL_CONTRACT_VIOLATION', `Skill "${id}" declares an unknown risk level.`);
  }
  if (!Array.isArray(skill.capabilities) || skill.capabilities.some((c) => typeof c !== 'string' || !c.trim())) {
    throw new ActionError('SKILL_CONTRACT_VIOLATION', `Skill "${id}" must declare string capabilities.`);
  }
  if (
    typeof skill.confirmationStrength !== 'undefined'
    && !VALID_STRENGTHS.includes(skill.confirmationStrength)
  ) {
    throw new ActionError('SKILL_CONTRACT_VIOLATION', `Skill "${id}" declares an unknown confirmation strength.`);
  }
  if (typeof skill.timeoutMs !== 'undefined' && (!Number.isFinite(skill.timeoutMs) || skill.timeoutMs <= 0)) {
    throw new ActionError('SKILL_CONTRACT_VIOLATION', `Skill "${id}" declares an invalid timeoutMs.`);
  }
  requireFunction(skill, 'validate');
  requireFunction(skill, 'preview');
  requireFunction(skill, 'execute');
  if (typeof skill.cancel !== 'undefined' && typeof skill.cancel !== 'function') {
    throw new ActionError('SKILL_CONTRACT_VIOLATION', `Skill "${id}" declares a non-callable cancel().`);
  }

  return Object.freeze({
    id: asSkillId(id),
    version,
    risk: skill.risk as RiskLevel,
    capabilities: Object.freeze([...skill.capabilities]),
    requiresConfirmation: skill.requiresConfirmation === true,
    confirmationStrength: skill.confirmationStrength ?? null,
    timeoutMs: typeof skill.timeoutMs === 'number' ? skill.timeoutMs : null,
    supportsCancel: typeof skill.cancel === 'function',
  });
}

interface RegistryEntry {
  readonly descriptor: SkillDescriptor;
  readonly skill: ArvexSkill;
}

/**
 * Deterministic registry of executable capability.
 *
 * The registry only ever accepts an already-constructed skill object. It has
 * no path, module-name or source-text entry point, so model output can never
 * introduce new executable authority — it can only name an id that was
 * registered in-process at startup.
 */
export class SkillRegistry {
  private readonly entries = new Map<string, RegistryEntry>();

  register(skill: ArvexSkill): SkillDescriptor {
    const descriptor = describe(skill);
    if (this.entries.has(descriptor.id)) {
      throw new ActionError('DUPLICATE_SKILL_ID', `Skill "${descriptor.id}" is already registered.`);
    }
    this.entries.set(descriptor.id, Object.freeze({ descriptor, skill }));
    return descriptor;
  }

  registerAll(skills: readonly ArvexSkill[]): void {
    for (const skill of skills) this.register(skill);
  }

  has(skillId: SkillId | string): boolean {
    return this.entries.has(String(skillId));
  }

  /** Returns the frozen registration snapshot, not the live skill object. */
  describe(skillId: SkillId | string): SkillDescriptor {
    return this.requireEntry(skillId).descriptor;
  }

  /** Unknown ids fail closed rather than returning a permissive default. */
  requireEntry(skillId: SkillId | string): RegistryEntry {
    const entry = this.entries.get(String(skillId));
    if (!entry) {
      throw new ActionError('UNKNOWN_SKILL', `Skill "${String(skillId)}" is not registered.`);
    }
    return entry;
  }

  list(): readonly SkillDescriptor[] {
    return Object.freeze([...this.entries.values()].map((entry) => entry.descriptor));
  }

  listCapabilities(): readonly { skillId: SkillId; version: string; risk: RiskLevel; capabilities: readonly string[] }[] {
    return Object.freeze(this.list().map((descriptor) => Object.freeze({
      skillId: descriptor.id,
      version: descriptor.version,
      risk: descriptor.risk,
      capabilities: descriptor.capabilities,
    })));
  }

  get size(): number {
    return this.entries.size;
  }
}
