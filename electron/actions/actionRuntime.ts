import { ActionRouter, type ActionRouterOptions, type ConfirmOptions, type ConfirmOutcome, type ExecuteOutcome, type ProposeOutcome } from './actionRouter';
import { PermissionPolicy, type PermissionPolicyOptions } from './permissionPolicy';
import { SkillRegistry } from './skillRegistry';
import type {
  ActionId,
  ActionReceipt,
  ActionRequest,
  ActionState,
  ArvexSkill,
} from './actionTypes';

/**
 * The narrow seam a caller (later: Gemini Live) is allowed to hold.
 *
 * It exposes proposal, confirmation and receipt reading — never the registry,
 * never a skill object, never a way to execute without going through the
 * router's authority checks.
 *
 * v0.5.0 deliberately does not wire this into `geminiLiveService`: Live gains
 * no action tool declarations until the core is accepted.
 */
export interface ActionRuntimeFacade {
  propose(request: ActionRequest): Promise<ProposeOutcome>;
  confirm(actionId: ActionId, decision: 'APPROVED' | 'DENIED', options?: ConfirmOptions): ConfirmOutcome;
  execute(actionId: ActionId): Promise<ExecuteOutcome>;
  cancel(actionId: ActionId): Promise<ExecuteOutcome>;
  getState(actionId: ActionId): ActionState | null;
  getReceipt(actionId: ActionId): ActionReceipt | null;
  listCapabilities(): ReturnType<SkillRegistry['listCapabilities']>;
}

export interface CreateActionRuntimeOptions extends Omit<ActionRouterOptions, 'registry' | 'policy'> {
  registry?: SkillRegistry;
  policy?: PermissionPolicy;
  policyOptions?: PermissionPolicyOptions;
  /** Skills registered at construction time. There is no later side channel. */
  skills?: readonly ArvexSkill[];
}

export interface ActionRuntimeBundle {
  registry: SkillRegistry;
  router: ActionRouter;
  runtime: ActionRuntimeFacade;
}

export function createActionRuntime(options: CreateActionRuntimeOptions = {}): ActionRuntimeBundle {
  const registry = options.registry ?? new SkillRegistry();
  if (options.skills?.length) {
    registry.registerAll(options.skills);
  }

  const router = new ActionRouter({
    ...options,
    registry,
    policy: options.policy ?? new PermissionPolicy(options.policyOptions),
  });

  const runtime: ActionRuntimeFacade = Object.freeze({
    propose: (request: ActionRequest) => router.propose(request),
    confirm: (actionId: ActionId, decision: 'APPROVED' | 'DENIED', confirmOptions?: ConfirmOptions) =>
      router.confirm(actionId, decision, confirmOptions),
    execute: (actionId: ActionId) => router.execute(actionId),
    cancel: (actionId: ActionId) => router.cancel(actionId),
    getState: (actionId: ActionId) => router.getState(actionId),
    getReceipt: (actionId: ActionId) => router.getReceipt(actionId),
    listCapabilities: () => router.listCapabilities(),
  });

  return { registry, router, runtime };
}
