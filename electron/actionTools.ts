import { Behavior, Type, type Tool } from '@google/genai';

/**
 * The narrowest possible model-facing action proposal interface for ARVEX v0.5.1.
 *
 * The model may provide:
 * - skill_id
 * - arguments
 *
 * The model MUST NOT provide or control:
 * - risk level
 * - confirmation requirement
 * - approval state
 * - action state
 * - receipt state
 * - idempotency authorization
 * - direct execute authority
 */
export const ACTION_TOOLS: Tool[] = [{
  functionDeclarations: [{
    name: 'action_propose',
    description: 'Propose a controlled action by providing the registered skill identifier and optional arguments. The Action Engine validates arguments and enforces permissions. If confirmation is required, you must ask the user for confirmation using the returned preview text before anything executes.',
    behavior: Behavior.BLOCKING,
    parameters: {
      type: Type.OBJECT,
      properties: {
        skill_id: {
          type: Type.STRING,
          description: 'The registered skill identifier to propose: "demo.read" (read demo data), "demo.local" (increment local demo counter), "demo.external-write" (send demo external message, requires confirmation).',
        },
        arguments: {
          type: Type.OBJECT,
          description: 'The input arguments for the skill.',
        },
      },
      required: ['skill_id'],
    },
  }],
}];
