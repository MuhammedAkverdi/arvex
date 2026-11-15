export type BrainRoute = 'research' | 'agent' | 'deep';

export interface BrainDelegateRequest {
  query: string;
  mode?: BrainRoute;
  reason?: string;
  abortSignal?: AbortSignal;
}

export interface BrainSource {
  title?: string;
  uri?: string;
  domain?: string;
}

export interface BrainDelegateResponse {
  route: BrainRoute;
  model: string;
  thinkingLevel: string;
  answer: string;
  grounded: boolean;
  sources?: BrainSource[];
  fallbackUsed: boolean;
  durationMs: number;
  error?: string;
  status?: string;
}

export type BrainJobStatus = 'running' | 'completed' | 'cancelled' | 'failed';

export interface BrainJob {
  id: string;
  functionCallId: string;
  query: string;
  normalizedQuery: string;
  route: BrainRoute;
  startedAt: number;
  status: BrainJobStatus;
  abortController: AbortController;
  promise?: Promise<void>;
}

export interface BrainStatusResponse {
  status: 'IN_PROGRESS';
  route: BrainRoute;
  elapsedMs: number;
  query?: string;
  message?: string;
}

export interface VertexBrainProviderConfig {
  project: string;
  location: string;
  flashModel: string;
  proModel: string;
  timeoutMs: number;
}

export interface BrainProviderExecuteParams {
  route: BrainRoute;
  query: string;
  memoryContext?: string;
  activeRulesContext?: string;
  abortSignal?: AbortSignal;
}

export interface BrainRouterMemorySource {
  buildContext(query?: string): string;
  buildActiveRulesContext?(): string;
}

export interface BrainRouterOptions {
  memoryManager?: BrainRouterMemorySource;
  provider?: BrainProviderLike;
  config?: {
    flashModel?: string;
    proModel?: string;
    researchThinkingLevel?: 'LOW' | 'MEDIUM' | 'HIGH';
    agentThinkingLevel?: 'LOW' | 'MEDIUM' | 'HIGH';
    deepThinkingLevel?: 'LOW' | 'MEDIUM' | 'HIGH';
    timeoutMs?: number;
    maxContextChars?: number;
    enabled?: boolean;
  };
}

export interface BrainProviderLike {
  execute(params: BrainProviderExecuteParams): Promise<BrainDelegateResponse>;
}
