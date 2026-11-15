import { ActionError } from './actionErrors';
import { ACTION_STATES, isTerminalState, type ActionState } from './actionTypes';

/**
 * The single authoritative transition table. Nothing in the Action Engine may
 * change an action's state without going through `assertTransition`, so an
 * unlisted edge fails closed instead of silently advancing authority.
 */
const ALLOWED_TRANSITIONS: Readonly<Record<ActionState, readonly ActionState[]>> = Object.freeze({
  PROPOSED: ['VALIDATED', 'FAILED', 'CANCELLED', 'EXPIRED'],
  VALIDATED: ['WAITING_CONFIRMATION', 'APPROVED', 'FAILED', 'CANCELLED', 'EXPIRED'],
  WAITING_CONFIRMATION: ['APPROVED', 'FAILED', 'CANCELLED', 'EXPIRED'],
  APPROVED: ['RUNNING', 'FAILED', 'CANCELLED', 'EXPIRED'],
  RUNNING: ['SUCCEEDED', 'FAILED', 'CANCELLED'],
  SUCCEEDED: [],
  FAILED: [],
  CANCELLED: [],
  EXPIRED: [],
});

export function isActionState(value: unknown): value is ActionState {
  return typeof value === 'string' && (ACTION_STATES as readonly string[]).includes(value);
}

export function canTransition(from: ActionState, to: ActionState): boolean {
  if (!isActionState(from) || !isActionState(to)) return false;
  return ALLOWED_TRANSITIONS[from].includes(to);
}

/** Terminal states are absorbing: nothing re-enters RUNNING after them. */
export function isTerminal(state: ActionState): boolean {
  return isTerminalState(state);
}

export function nextStates(from: ActionState): readonly ActionState[] {
  return isActionState(from) ? ALLOWED_TRANSITIONS[from] : [];
}

export function assertTransition(from: ActionState, to: ActionState): void {
  if (canTransition(from, to)) return;
  throw new ActionError(
    'INVALID_TRANSITION',
    `Action state transition ${String(from)} -> ${String(to)} is not allowed.`,
  );
}
