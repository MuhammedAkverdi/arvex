import type { ActionErrorCode } from './actionErrors';
import {
  CONFIRMATION_STRENGTH_RANK,
  type ConfirmationStrength,
  type RiskLevel,
  type SkillDescriptor,
} from './actionTypes';

export interface PermissionDecision {
  readonly allowed: boolean;
  readonly requiresConfirmation: boolean;
  readonly requiredStrength: ConfirmationStrength;
  readonly reason: string;
  readonly reasonCode: ActionErrorCode | null;
}

export interface PermissionPolicyOptions {
  /**
   * Capabilities that force confirmation even for a risk class that normally
   * runs unattended. Lets an unusually disruptive LOCAL_ACTION opt in without
   * changing its risk class.
   */
  forceConfirmationCapabilities?: readonly string[];
}

/** Baseline requirement per risk class; a skill may escalate, never lower it. */
const BASELINE_STRENGTH: Readonly<Record<RiskLevel, ConfirmationStrength>> = Object.freeze({
  READ_ONLY: 'NONE',
  LOCAL_ACTION: 'NONE',
  EXTERNAL_WRITE: 'STANDARD',
  DESTRUCTIVE: 'STRONG',
  FORBIDDEN: 'STRONG',
});

function strongest(a: ConfirmationStrength, b: ConfirmationStrength): ConfirmationStrength {
  return CONFIRMATION_STRENGTH_RANK[a] >= CONFIRMATION_STRENGTH_RANK[b] ? a : b;
}

/**
 * Local, deterministic authority decision. No provider call, no model input,
 * no I/O: the same descriptor always yields the same decision.
 */
export class PermissionPolicy {
  private readonly forceConfirmationCapabilities: ReadonlySet<string>;

  constructor(options: PermissionPolicyOptions = {}) {
    this.forceConfirmationCapabilities = new Set(options.forceConfirmationCapabilities ?? []);
  }

  decide(descriptor: SkillDescriptor): PermissionDecision {
    if (descriptor.risk === 'FORBIDDEN') {
      return Object.freeze({
        allowed: false,
        requiresConfirmation: false,
        requiredStrength: 'STRONG' as ConfirmationStrength,
        reason: 'Skills in the FORBIDDEN risk class never execute.',
        reasonCode: 'RISK_FORBIDDEN' as ActionErrorCode,
      });
    }

    let required = BASELINE_STRENGTH[descriptor.risk];

    const forcedByPolicy = descriptor.capabilities.some((c) => this.forceConfirmationCapabilities.has(c));
    if (descriptor.requiresConfirmation || forcedByPolicy) {
      required = strongest(required, 'STANDARD');
    }
    if (descriptor.confirmationStrength) {
      required = strongest(required, descriptor.confirmationStrength);
    }

    const requiresConfirmation = CONFIRMATION_STRENGTH_RANK[required] > CONFIRMATION_STRENGTH_RANK.NONE;

    return Object.freeze({
      allowed: true,
      requiresConfirmation,
      requiredStrength: required,
      reason: requiresConfirmation
        ? `Risk class ${descriptor.risk} requires ${required} confirmation.`
        : `Risk class ${descriptor.risk} executes without confirmation.`,
      reasonCode: null,
    });
  }
}

export function isStrengthSufficient(provided: ConfirmationStrength, required: ConfirmationStrength): boolean {
  return CONFIRMATION_STRENGTH_RANK[provided] >= CONFIRMATION_STRENGTH_RANK[required];
}
