import { Behavior, Type, type Tool } from '@google/genai';

export const MEMORY_TOOLS: Tool[] = [{
  functionDeclarations: [{
    name: 'memory_recall',
    description: 'Read relevant local memories for the CURRENT user request before answering questions about the user, past conversations, projects, tasks, or decisions. Pass their full current request verbatim, preserving its language and names. Wait for this result before answering.',
    behavior: Behavior.BLOCKING,
    parameters: {
      type: Type.OBJECT,
      properties: { query: { type: Type.STRING, description: 'The current user request verbatim.' } },
      required: ['query'],
    },
  }],
}, {
  functionDeclarations: [{
    name: 'rules_list',
    description: 'Read the active canonical persistent user rules and authoritative operation state from ARVEX Rules.md when the user asks what their permanent rules are or whether a rule was saved. This is read-only and never infers or creates a rule; use activeCount, pendingCount, and lastOperation to avoid claiming persistence that did not occur.',
    behavior: Behavior.BLOCKING,
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  }],
}];
