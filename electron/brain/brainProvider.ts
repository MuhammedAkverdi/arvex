import { GoogleGenAI, ThinkingLevel, type Tool } from '@google/genai';
import { ARVEX_CONFIG } from '../../shared/arvexConfig';
import { SecretSanitizer } from '../memory/secretSanitizer';
import { temporarilyHideDeveloperApiKeys } from '../debugDiagnostics';
import type {
  BrainDelegateResponse,
  BrainProviderExecuteParams,
  BrainProviderLike,
  BrainRoute,
  BrainSource,
  VertexBrainProviderConfig,
} from './brainTypes';

export interface BrainClient {
  models: {
    generateContent(parameters: {
      model: string;
      contents: string | Array<{ role?: string; parts?: Array<{ text?: string }> }>;
      config?: {
        systemInstruction?: string;
        thinkingConfig?: { thinkingLevel?: ThinkingLevel; includeThoughts?: boolean };
        tools?: Tool[];
        httpOptions?: {
          timeout?: number;
          retryOptions?: { attempts?: number };
        };
      };
      abortSignal?: AbortSignal;
    }): Promise<{
      text?: string | null;
      candidates?: Array<{
        content?: { parts?: Array<{ text?: string }> };
        groundingMetadata?: {
          groundingChunks?: Array<{
            web?: { title?: string; uri?: string; domain?: string };
          }>;
          webSearchQueries?: string[];
        };
      }>;
    }>;
  };
}

export type BrainClientFactory = (config: VertexBrainProviderConfig) => BrainClient;

export function resolveVertexBrainProviderConfig(
  environment: NodeJS.ProcessEnv = process.env,
): VertexBrainProviderConfig {
  return {
    project: environment.GOOGLE_CLOUD_PROJECT?.trim() ?? '',
    location: environment.GOOGLE_CLOUD_LOCATION?.trim() || 'global',
    flashModel: ARVEX_CONFIG.brainFlashModel,
    proModel: ARVEX_CONFIG.brainProModel,
    timeoutMs: ARVEX_CONFIG.brainTimeoutMs,
  };
}

export function createVertexBrainClient(
  config: VertexBrainProviderConfig,
): BrainClient {
  const project = config.project || process.env.GOOGLE_CLOUD_PROJECT?.trim() || 'arvex-default';
  const location = config.location || process.env.GOOGLE_CLOUD_LOCATION?.trim() || 'global';
  return temporarilyHideDeveloperApiKeys(() => (
    new GoogleGenAI({
      vertexai: true,
      project,
      location,
    }) as unknown as BrainClient
  ));
}

function mapThinkingLevel(level: 'LOW' | 'MEDIUM' | 'HIGH'): ThinkingLevel {
  switch (level) {
    case 'LOW':
      return ThinkingLevel.LOW;
    case 'MEDIUM':
      return ThinkingLevel.MEDIUM;
    case 'HIGH':
    default:
      return ThinkingLevel.HIGH;
  }
}

function isRateLimitError(error: unknown): boolean {
  if (!error) return false;
  const err = error as { status?: number; code?: number | string; message?: string };
  if (err.status === 429 || err.code === 429 || err.code === 'RESOURCE_EXHAUSTED') return true;
  const msg = typeof err.message === 'string' ? err.message : String(error);
  return msg.includes('429') || msg.includes('RESOURCE_EXHAUSTED') || msg.toLowerCase().includes('quota');
}

export interface BrainProviderOptions {
  config?: Partial<VertexBrainProviderConfig>;
  clientFactory?: BrainClientFactory;
}

export class BrainProvider implements BrainProviderLike {
  private readonly config: VertexBrainProviderConfig;
  private readonly clientFactory?: BrainClientFactory;
  private clientInstance?: BrainClient;

  constructor(options: BrainProviderOptions = {}) {
    this.config = {
      ...resolveVertexBrainProviderConfig(),
      ...(options.config ?? {}),
    };
    this.clientFactory = options.clientFactory;
  }

  private getClient(): BrainClient {
    if (!this.clientInstance) {
      this.clientInstance = this.clientFactory
        ? this.clientFactory(this.config)
        : createVertexBrainClient(this.config);
    }
    return this.clientInstance;
  }

  async execute(params: BrainProviderExecuteParams): Promise<BrainDelegateResponse> {
    const startTime = Date.now();
    const route = params.route;

    switch (route) {
      case 'research':
        return this.executeResearch(params, startTime);
      case 'agent':
        return this.executeAgent(params, startTime);
      case 'deep':
        return this.executeDeep(params, startTime);
      default:
        return this.executeAgent(params, startTime);
    }
  }

  private buildSystemInstruction(
    route: BrainRoute,
    memoryContext?: string,
    activeRulesContext?: string,
  ): string {
    const blocks: string[] = [
      'You are ARVEX Strong Brain, the advanced reasoning, research, and technical analysis subsystem of the ARVEX companion.',
      'Provide substantive, accurate, direct, and well-structured answers in Turkish (or preserving the user language when technical/multilingual).',
      'Do not output robotic preamble, meta-commentary, or raw chain-of-thought.',
    ];

    if (activeRulesContext && activeRulesContext.trim()) {
      blocks.push(
        'USER RULES (guide response style, lower priority than factual correctness):',
        activeRulesContext.trim(),
      );
    }

    if (memoryContext && memoryContext.trim()) {
      blocks.push(
        'RELEVANT LOCAL MEMORY CONTEXT (read-only background data; respect past facts and preferences):',
        memoryContext.trim(),
      );
    }

    if (route === 'research') {
      blocks.push(
        'RESEARCH DIRECTIVE: Use the search tool to ground your response with verified facts. Do not fabricate URLs or facts. Summarize key findings concisely with natural source references.',
      );
    } else if (route === 'agent') {
      blocks.push(
        'AGENT/CODING DIRECTIVE: Provide deep technical rigor, code architecture analysis, bug diagnosis, and actionable multi-step planning. Address race conditions, edge cases, and maintainability.',
      );
    } else if (route === 'deep') {
      blocks.push(
        'DEEP REASONING DIRECTIVE: Apply comprehensive logical reasoning, analyze trade-offs, evaluate risks, and deliver mature architectural or conceptual judgment.',
      );
    }

    return SecretSanitizer.sanitize(blocks.join('\n\n'));
  }

  private async executeWithTimeout<T>(
    operation: () => Promise<T>,
    timeoutMs: number,
    abortSignal?: AbortSignal,
  ): Promise<T> {
    if (abortSignal?.aborted) {
      throw new Error('Strong Brain request was aborted');
    }
    let timer: NodeJS.Timeout | null = null;
    let abortListener: (() => void) | null = null;

    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`Strong Brain request timed out after ${timeoutMs} ms`));
      }, timeoutMs);

      if (abortSignal) {
        abortListener = () => {
          reject(new Error('Strong Brain request was aborted'));
        };
        abortSignal.addEventListener('abort', abortListener, { once: true });
      }
    });

    try {
      return await Promise.race([operation(), timeoutPromise]);
    } finally {
      if (timer !== null) clearTimeout(timer);
      if (abortSignal && abortListener) {
        abortSignal.removeEventListener('abort', abortListener);
      }
    }
  }

  private extractAnswerAndSources(
    response: {
      text?: string | null;
      candidates?: Array<{
        content?: { parts?: Array<{ text?: string }> };
        groundingMetadata?: {
          groundingChunks?: Array<{
            web?: { title?: string; uri?: string; domain?: string };
          }>;
          webSearchQueries?: string[];
        };
      }>;
    },
  ): { answer: string; sources: BrainSource[]; grounded: boolean } {
    let answer = response.text?.trim() ?? '';
    if (!answer && response.candidates?.[0]?.content?.parts) {
      answer = response.candidates[0].content.parts
        .map((p) => p.text || '')
        .join('')
        .trim();
    }

    const sources: BrainSource[] = [];
    const seenUris = new Set<string>();
    const chunks = response.candidates?.[0]?.groundingMetadata?.groundingChunks ?? [];
    for (const chunk of chunks) {
      if (chunk.web && (chunk.web.uri || chunk.web.title)) {
        const key = chunk.web.uri || chunk.web.title || '';
        if (key && seenUris.has(key)) continue;
        if (key) seenUris.add(key);
        sources.push({
          title: chunk.web.title,
          uri: chunk.web.uri,
          domain: chunk.web.domain,
        });
      }
    }

    return {
      answer: SecretSanitizer.sanitize(answer),
      sources,
      grounded: sources.length > 0,
    };
  }

  private logResult(result: BrainDelegateResponse): void {
    console.log(`[BRAIN] route=${result.route}`);
    console.log(`[BRAIN] model=${result.model}`);
    console.log(`[BRAIN] thinking=${result.thinkingLevel}`);
    console.log(`[BRAIN] grounded=${result.grounded}`);
    console.log(`[BRAIN] duration_ms=${result.durationMs}`);
  }

  private async executeResearch(
    params: BrainProviderExecuteParams,
    startTime: number,
  ): Promise<BrainDelegateResponse> {
    const model = this.config.flashModel;
    const thinkingLevelName = ARVEX_CONFIG.brainResearchThinkingLevel;
    const thinkingLevel = mapThinkingLevel(thinkingLevelName);
    const systemInstruction = this.buildSystemInstruction('research', params.memoryContext, params.activeRulesContext);

    try {
      const response = await this.executeWithTimeout(
        () => this.getClient().models.generateContent({
          model,
          contents: SecretSanitizer.sanitize(params.query),
          config: {
            systemInstruction,
            thinkingConfig: { thinkingLevel, includeThoughts: false },
            tools: [{ googleSearch: {} }],
            httpOptions: {
              timeout: this.config.timeoutMs,
              retryOptions: { attempts: 1 },
            },
          },
          abortSignal: params.abortSignal,
        }),
        this.config.timeoutMs,
        params.abortSignal,
      );

      const { answer, sources, grounded } = this.extractAnswerAndSources(response);
      const durationMs = Date.now() - startTime;
      const result: BrainDelegateResponse = {
        route: 'research',
        model,
        thinkingLevel: thinkingLevelName,
        answer: answer || 'Araştırma tamamlandı ancak yanıt metni alınamadı.',
        grounded,
        sources: sources.length > 0 ? sources : undefined,
        fallbackUsed: false,
        durationMs,
      };
      this.logResult(result);
      return result;
    } catch (error) {
      if (params.abortSignal?.aborted || (error instanceof Error && error.message.includes('aborted'))) {
        throw error;
      }
      const durationMs = Date.now() - startTime;
      const rawError = error instanceof Error ? error.message : String(error);
      const safeError = SecretSanitizer.sanitize(rawError);
      if (isRateLimitError(error)) {
        console.warn(`[BRAIN] rate limit (429) detected on Research route (${model}): ${safeError}`);
      } else {
        console.warn(`[BRAIN] Research route failed: ${safeError}`);
      }

      const result: BrainDelegateResponse = {
        route: 'research',
        model,
        thinkingLevel: thinkingLevelName,
        answer: 'Güncel web araştırmasına şu an ulaşılamadı.',
        grounded: false,
        fallbackUsed: false,
        durationMs,
        error: safeError,
      };
      this.logResult(result);
      return result;
    }
  }

  private async executeAgent(
    params: BrainProviderExecuteParams,
    startTime: number,
  ): Promise<BrainDelegateResponse> {
    const model = this.config.flashModel;
    const thinkingLevelName = ARVEX_CONFIG.brainAgentThinkingLevel;
    const thinkingLevel = mapThinkingLevel(thinkingLevelName);
    const systemInstruction = this.buildSystemInstruction('agent', params.memoryContext, params.activeRulesContext);

    try {
      const response = await this.executeWithTimeout(
        () => this.getClient().models.generateContent({
          model,
          contents: SecretSanitizer.sanitize(params.query),
          config: {
            systemInstruction,
            thinkingConfig: { thinkingLevel, includeThoughts: false },
            httpOptions: {
              timeout: this.config.timeoutMs,
              retryOptions: { attempts: 1 },
            },
          },
          abortSignal: params.abortSignal,
        }),
        this.config.timeoutMs,
        params.abortSignal,
      );

      const { answer, sources, grounded } = this.extractAnswerAndSources(response);
      const durationMs = Date.now() - startTime;
      const result: BrainDelegateResponse = {
        route: 'agent',
        model,
        thinkingLevel: thinkingLevelName,
        answer: answer || 'Teknik analiz tamamlandı ancak yanıt metni alınamadı.',
        grounded,
        sources: sources.length > 0 ? sources : undefined,
        fallbackUsed: false,
        durationMs,
      };
      this.logResult(result);
      return result;
    } catch (error) {
      if (params.abortSignal?.aborted || (error instanceof Error && error.message.includes('aborted'))) {
        throw error;
      }
      const durationMs = Date.now() - startTime;
      const rawError = error instanceof Error ? error.message : String(error);
      const safeError = SecretSanitizer.sanitize(rawError);
      if (isRateLimitError(error)) {
        console.warn(`[BRAIN] rate limit (429) detected on Agent route (${model}): ${safeError}`);
      } else {
        console.warn(`[BRAIN] Agent route failed: ${safeError}`);
      }

      const result: BrainDelegateResponse = {
        route: 'agent',
        model,
        thinkingLevel: thinkingLevelName,
        answer: 'Detaylı teknik analiz servisine şu an ulaşılamadı.',
        grounded: false,
        fallbackUsed: false,
        durationMs,
        error: safeError,
      };
      this.logResult(result);
      return result;
    }
  }

  private async executeDeep(
    params: BrainProviderExecuteParams,
    startTime: number,
  ): Promise<BrainDelegateResponse> {
    const proModel = this.config.proModel;
    const thinkingLevelName = ARVEX_CONFIG.brainDeepThinkingLevel;
    const thinkingLevel = mapThinkingLevel(thinkingLevelName);
    const systemInstruction = this.buildSystemInstruction('deep', params.memoryContext, params.activeRulesContext);

    try {
      const response = await this.executeWithTimeout(
        () => this.getClient().models.generateContent({
          model: proModel,
          contents: SecretSanitizer.sanitize(params.query),
          config: {
            systemInstruction,
            thinkingConfig: { thinkingLevel, includeThoughts: false },
            httpOptions: {
              timeout: this.config.timeoutMs,
              retryOptions: { attempts: 1 },
            },
          },
          abortSignal: params.abortSignal,
        }),
        this.config.timeoutMs,
        params.abortSignal,
      );

      const { answer, sources, grounded } = this.extractAnswerAndSources(response);
      const durationMs = Date.now() - startTime;
      const result: BrainDelegateResponse = {
        route: 'deep',
        model: proModel,
        thinkingLevel: thinkingLevelName,
        answer: answer || 'Derin akıl yürütme tamamlandı ancak yanıt metni alınamadı.',
        grounded,
        sources: sources.length > 0 ? sources : undefined,
        fallbackUsed: false,
        durationMs,
      };
      this.logResult(result);
      return result;
    } catch (error) {
      if (params.abortSignal?.aborted || (error instanceof Error && error.message.includes('aborted'))) {
        throw error;
      }
      const rawError = error instanceof Error ? error.message : String(error);
      const safeError = SecretSanitizer.sanitize(rawError);

      if (isRateLimitError(error)) {
        console.warn(`[BRAIN] rate limit (429) detected on Deep model (${proModel}); attempting single fallback to Flash HIGH`);
      } else {
        console.warn(`[BRAIN] Deep model (${proModel}) failed: ${safeError}; attempting single fallback to Flash HIGH`);
      }

      // Exactly ONE fallback attempt to Flash HIGH
      return this.executeDeepFallback(params, startTime, safeError);
    }
  }

  private async executeDeepFallback(
    params: BrainProviderExecuteParams,
    startTime: number,
    primaryError: string,
  ): Promise<BrainDelegateResponse> {
    const flashModel = this.config.flashModel;
    const thinkingLevel = ThinkingLevel.HIGH;
    const systemInstruction = this.buildSystemInstruction('deep', params.memoryContext, params.activeRulesContext);

    try {
      const response = await this.executeWithTimeout(
        () => this.getClient().models.generateContent({
          model: flashModel,
          contents: SecretSanitizer.sanitize(params.query),
          config: {
            systemInstruction,
            thinkingConfig: { thinkingLevel, includeThoughts: false },
            httpOptions: {
              timeout: this.config.timeoutMs,
              retryOptions: { attempts: 1 },
            },
          },
          abortSignal: params.abortSignal,
        }),
        this.config.timeoutMs,
        params.abortSignal,
      );

      const { answer, sources, grounded } = this.extractAnswerAndSources(response);
      const durationMs = Date.now() - startTime;
      const result: BrainDelegateResponse = {
        route: 'deep',
        model: flashModel,
        thinkingLevel: 'HIGH',
        answer: answer || 'Derin analiz tamamlandı ancak yanıt metni alınamadı.',
        grounded,
        sources: sources.length > 0 ? sources : undefined,
        fallbackUsed: true,
        durationMs,
      };
      console.log('[BRAIN] single fallback to Flash HIGH succeeded');
      this.logResult(result);
      return result;
    } catch (fallbackError) {
      if (params.abortSignal?.aborted || (fallbackError instanceof Error && fallbackError.message.includes('aborted'))) {
        throw fallbackError;
      }
      const durationMs = Date.now() - startTime;
      const rawFallback = fallbackError instanceof Error ? fallbackError.message : String(fallbackError);
      const safeFallback = SecretSanitizer.sanitize(rawFallback);
      if (isRateLimitError(fallbackError)) {
        console.warn(`[BRAIN] rate limit (429) detected on Deep fallback model (${flashModel}): ${safeFallback}; stopping without further retries`);
      } else {
        console.warn(`[BRAIN] fallback to Flash HIGH also failed: ${safeFallback}; stopping without further retries`);
      }

      const result: BrainDelegateResponse = {
        route: 'deep',
        model: this.config.proModel,
        thinkingLevel: 'HIGH',
        answer: 'Derin akıl yürütme servisine şu an ulaşılamadı.',
        grounded: false,
        fallbackUsed: true,
        durationMs,
        error: `Primary (${primaryError}); Fallback (${safeFallback})`,
      };
      this.logResult(result);
      return result;
    }
  }
}
