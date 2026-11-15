import { DEFAULT_LANGUAGE } from './languageConfig';

export const ARVEX_CONFIG = {
  model: 'gemini-3.8-live',
  voice: 'Achird',
  languageCode: DEFAULT_LANGUAGE,
  inputSampleRate: 16_000,
  inputMimeType: 'audio/pcm;rate=16000',
  defaultOutputSampleRate: 24_000,
  defaultVaultName: 'ARVEX Brain',
  memoryProvider: 'vertex',
  memoryModel: 'gemini-3.8-flash',
  memoryThinkingLevel: 'LOW',
  memoryClassifierTimeoutMs: 60_000,
  maxRecalledMemories: 8,
  maxMemoryChars: 2000,
  maxHotMemoryChars: 1800,
  memoryWorkerMaxQueueSize: 4,
  memoryWorkerMaxAttempts: 3,
  memoryWorkerRetryBackoffMs: [1000, 2000, 4000],
  // 429 responses are often quota-window pressure rather than a short 1s blip.
  // The worker applies +/-20% jitter around these values and never blocks Live.
  memoryWorkerRateLimitBackoffMs: [2500, 6500, 16000],
  // M2 session/daily consolidation is bounded and always outside the Live path.
  memoryConsolidationTimeoutMs: 45_000,
  memoryConsolidationMaxSummaryItems: 8,
  memoryConsolidationMaxSummaryChars: 4_800,
  memorySessionMaxTurns: 40,
  memorySessionMaxChars: 12_000,
  memorySessionMaxDurationMs: 2 * 60 * 60 * 1000,
  memorySessionIdleMs: 15 * 60 * 1000,
  // M3 Knowledge Compiler is derived, background-only synthesis. It has its
  // own thinking setting so M1's LOW classifier contract remains unchanged.
  memoryKnowledgeModel: 'gemini-3.8-flash',
  memoryKnowledgeThinkingLevel: 'MEDIUM',
  memoryKnowledgeTimeoutMs: 60_000,
  memoryKnowledgeDebounceMs: 10_000,
  memoryKnowledgeMaxSources: 48,
  memoryKnowledgeMaxInputChars: 28_000,
  memoryKnowledgeCompilerVersion: 'm3.0.0',
  // M4 rules are explicit, bounded user intent. They are not a second memory
  // database and are kept small before they are placed in the Live prompt.
  memoryRulesMaxActive: 16,
  memoryRulesMaxChars: 1_600,
  // v0.4 Strong Brain / Brain Router central configuration
  brainEnabled: true,
  brainFlashModel: 'gemini-3.8-flash',
  brainProModel: 'gemini-3.1-pro-preview',
  brainResearchThinkingLevel: 'MEDIUM' as const,
  brainAgentThinkingLevel: 'HIGH' as const,
  brainDeepThinkingLevel: 'HIGH' as const,
  brainTimeoutMs: 60_000,
  brainMaxContextChars: 4_000,
} as const;

export type ArvexStatus = 'IDLE' | 'LISTENING' | 'THINKING' | 'SPEAKING' | 'ERROR';
