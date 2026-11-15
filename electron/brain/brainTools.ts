import { Behavior, Type, type Tool } from '@google/genai';

export const BRAIN_TOOLS: Tool[] = [{
  functionDeclarations: [{
    name: 'brain_delegate',
    description: 'Delegate complex reasoning, fresh web research, or difficult coding/architecture questions to Strong Brain. DO NOT call for greetings, ordinary conversation, basic facts, or ordinary memory questions. CALL for fresh research, coding/debugging, architecture analysis, multi-step planning, or explicit "derin düşün" / "araştır" requests.',
    behavior: Behavior.NON_BLOCKING,
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: {
          type: Type.STRING,
          description: "The user's actual request or question to delegate, preserved verbatim in the user's language.",
        },
        mode: {
          type: Type.STRING,
          enum: ['research', 'agent', 'deep'],
          description: 'The delegation route: "research" for fresh web-grounded research, "agent" for code/debug/architecture planning, "deep" for deep thinking/difficult reasoning/trade-offs.',
        },
        reason: {
          type: Type.STRING,
          description: 'Optional brief explanation of why this turn is being delegated.',
        },
      },
      required: ['query', 'mode'],
    },
  }],
}];
