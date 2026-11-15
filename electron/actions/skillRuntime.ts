import { ActionError, errorCodeOf } from './actionErrors';
import type { ActionScheduler, ActionTimerHandle } from './actionClock';
import type {
  ActionPreview,
  ActionResult,
  ActionState,
  ArvexSkill,
  SkillContext,
  SkillDescriptor,
} from './actionTypes';

export const DEFAULT_EXECUTION_TIMEOUT_MS = 30_000;
export const MAX_EXECUTION_TIMEOUT_MS = 300_000;
export const DEFAULT_PREVIEW_TIMEOUT_MS = 5_000;

export interface SkillRuntimeOptions {
  scheduler: ActionScheduler;
  defaultTimeoutMs?: number;
  maxTimeoutMs?: number;
  previewTimeoutMs?: number;
}

export interface SkillRunParams<Input, Output> {
  skill: ArvexSkill<Input, Output>;
  input: Input;
  context: SkillContext;
  /** The action's state at call time; execution is refused unless RUNNING. */
  state: ActionState;
  timeoutMs: number;
  /** Lets the router abort its own controller when the deadline fires. */
  onTimeout?: () => void;
}

function failure<Output>(
  code: ActionResult<Output>['errorCode'],
  message: string,
): ActionResult<Output> {
  return { status: 'FAILED', errorCode: code, errorMessage: message };
}

function normalize<Output>(result: unknown): ActionResult<Output> {
  if (typeof result !== 'object' || result === null) {
    return failure('SKILL_CONTRACT_VIOLATION', 'The skill did not return an ActionResult.');
  }
  const status = (result as ActionResult<Output>).status;
  if (status !== 'SUCCEEDED' && status !== 'FAILED') {
    return failure('SKILL_CONTRACT_VIOLATION', 'The skill returned an unknown result status.');
  }
  return result as ActionResult<Output>;
}

/**
 * Bounded invoker for skill code.
 *
 * Every call the engine makes into a skill goes through here so that preview
 * and execute are always time-boxed and always cancellable. The runtime holds
 * no dispatch table of its own: it can only call the skill object handed to
 * it by the router, which got it from the registry.
 */
export class SkillRuntime {
  private readonly scheduler: ActionScheduler;
  private readonly defaultTimeoutMs: number;
  private readonly maxTimeoutMs: number;
  private readonly previewTimeoutMs: number;

  constructor(options: SkillRuntimeOptions) {
    this.scheduler = options.scheduler;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_EXECUTION_TIMEOUT_MS;
    this.maxTimeoutMs = options.maxTimeoutMs ?? MAX_EXECUTION_TIMEOUT_MS;
    this.previewTimeoutMs = options.previewTimeoutMs ?? DEFAULT_PREVIEW_TIMEOUT_MS;
  }

  /** Clamps a skill's declared budget into the engine's bounds. */
  resolveTimeout(descriptor: SkillDescriptor): number {
    const requested = descriptor.timeoutMs ?? this.defaultTimeoutMs;
    return Math.min(Math.max(1, requested), this.maxTimeoutMs);
  }

  async preview<Input, Output>(
    skill: ArvexSkill<Input, Output>,
    input: Input,
    context: SkillContext,
  ): Promise<ActionPreview> {
    const raced = await this.race<ActionPreview | null>(
      Promise.resolve().then(() => skill.preview(input, context)),
      this.previewTimeoutMs,
      null,
    );
    if (raced === null || typeof raced !== 'object' || typeof raced.summary !== 'string') {
      throw new ActionError('SKILL_CONTRACT_VIOLATION', 'The skill did not return a usable preview.');
    }
    return raced;
  }

  async run<Input, Output>(params: SkillRunParams<Input, Output>): Promise<ActionResult<Output>> {
    if (params.state !== 'RUNNING') {
      // Structural guard: nothing reaches execute() outside an authorized run.
      throw new ActionError(
        'INVALID_TRANSITION',
        'A skill can only execute while its action is in the RUNNING state.',
      );
    }
    if (params.context.signal.aborted) {
      return failure('ACTION_CANCELLED', 'The action was cancelled before execution started.');
    }

    let timedOut = false;
    let timer: ActionTimerHandle | null = null;

    const skillPromise = Promise.resolve()
      .then(() => params.skill.execute(params.input, params.context))
      .then((result) => normalize<Output>(result))
      .catch((error: unknown) => failure<Output>(
        errorCodeOf(error, 'SKILL_FAILED'),
        error instanceof Error ? error.message : 'The skill threw a non-Error value.',
      ));

    const timeoutPromise = new Promise<ActionResult<Output>>((resolve) => {
      timer = this.scheduler.setTimer(() => {
        timedOut = true;
        try {
          params.onTimeout?.();
        } catch {
          // An abort listener failure must not become the skill's result.
        }
        resolve(failure<Output>('EXECUTION_TIMEOUT', 'The skill exceeded its execution budget.'));
      }, params.timeoutMs);
    });

    try {
      const outcome = await Promise.race([skillPromise, timeoutPromise]);
      // A skill that resolves in the same tick as the deadline still fails closed.
      return timedOut
        ? failure<Output>('EXECUTION_TIMEOUT', 'The skill exceeded its execution budget.')
        : outcome;
    } finally {
      this.scheduler.clearTimer(timer);
    }
  }

  private async race<T>(promise: Promise<T>, timeoutMs: number, timeoutValue: T): Promise<T> {
    let timer: ActionTimerHandle | null = null;
    const timeoutPromise = new Promise<T>((resolve) => {
      timer = this.scheduler.setTimer(() => resolve(timeoutValue), timeoutMs);
    });
    try {
      return await Promise.race([promise.catch(() => timeoutValue), timeoutPromise]);
    } finally {
      this.scheduler.clearTimer(timer);
    }
  }
}
