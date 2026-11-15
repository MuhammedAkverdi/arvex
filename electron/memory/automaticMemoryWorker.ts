import { ARVEX_CONFIG } from '../../shared/arvexConfig';
import type { MemoryProviderFailureClass } from './memoryProviderDiagnostics';

export interface AutomaticMemoryJob {
  projectEntity?: string;
  correction?: boolean;
  key: string;
  userText: string;
  assistantText: string;
  turnId?: string | number;
  enqueuedAt: number;
}

export interface AutomaticMemoryWorkerOptions {
  maxQueueSize?: number;
  maxAttempts?: number;
  retryBackoffMs?: readonly number[];
  rateLimitBackoffMs?: readonly number[];
  sleep?: (milliseconds: number) => Promise<void>;
  random?: () => number;
  onLog?: (message: string) => void;
}

export type AutomaticMemoryProcessor = (
  job: AutomaticMemoryJob,
  attempt: number,
  maxAttempts: number,
) => Promise<void>;

const DEFAULT_SLEEP = (milliseconds: number): Promise<void> => new Promise((resolve) => {
  setTimeout(resolve, milliseconds);
});

function statusFromError(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const candidate = error as {
    status?: unknown;
    statusCode?: unknown;
    response?: { status?: unknown };
    diagnostics?: { status?: unknown };
  };

  for (const value of [candidate.status, candidate.statusCode, candidate.response?.status, candidate.diagnostics?.status]) {
    if (typeof value === 'number' && Number.isInteger(value)) return value;
    if (typeof value === 'string' && /^\d{3}$/u.test(value)) return Number(value);
  }

  const message = error instanceof Error ? error.message : '';
  const match = /\b(429|500|502|503|504)\b/u.exec(message);
  return match?.[1] ? Number(match[1]) : undefined;
}

function failureClassFromError(error: unknown): MemoryProviderFailureClass | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const diagnostics = (error as { diagnostics?: unknown }).diagnostics;
  if (!diagnostics || typeof diagnostics !== 'object') return undefined;
  const failureClass = (diagnostics as { failureClass?: unknown }).failureClass;
  return typeof failureClass === 'string' ? failureClass as MemoryProviderFailureClass : undefined;
}

function retryAfterMsFromError(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const diagnostics = (error as { diagnostics?: unknown }).diagnostics;
  if (!diagnostics || typeof diagnostics !== 'object') return undefined;
  const retryAfterMs = (diagnostics as { retryAfterMs?: unknown }).retryAfterMs;
  return typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs >= 0
    ? retryAfterMs
    : undefined;
}

export function isTransientAutomaticMemoryError(error: unknown): boolean {
  const failureClass = failureClassFromError(error);
  if (failureClass === 'QUOTA_EXHAUSTED'
    || failureClass === 'AUTH_ERROR'
    || failureClass === 'MODEL_NOT_AVAILABLE'
    || failureClass === 'UNKNOWN_PROVIDER_ERROR') {
    return false;
  }
  if (failureClass === 'TRANSIENT_RATE_LIMIT' || failureClass === 'SERVER_ERROR') {
    return true;
  }

  const status = statusFromError(error);
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

function errorLabel(error: unknown): string {
  const status = statusFromError(error);
  const failureClass = failureClassFromError(error);
  const labels = [
    failureClass ? `failure_class=${failureClass}` : undefined,
    status ? `provider_status=${status}` : undefined,
  ].filter((value): value is string => Boolean(value));
  return labels.length > 0 ? labels.join(' ') : 'non-transient-error';
}

export class AutomaticMemoryWorker {
  private readonly processJob: AutomaticMemoryProcessor;
  private readonly maxQueueSize: number;
  private readonly maxAttempts: number;
  private readonly retryBackoffMs: readonly number[];
  private readonly rateLimitBackoffMs: readonly number[];
  private readonly sleep: (milliseconds: number) => Promise<void>;
  private readonly random: () => number;
  private readonly onLog: (message: string) => void;
  private readonly queue: AutomaticMemoryJob[] = [];
  private readonly queuedKeys = new Set<string>();
  private activeKey: string | null = null;
  private pumpPromise: Promise<void> | null = null;
  private accepting = true;

  constructor(processJob: AutomaticMemoryProcessor, options: AutomaticMemoryWorkerOptions = {}) {
    this.processJob = processJob;
    this.maxQueueSize = Math.max(1, options.maxQueueSize ?? ARVEX_CONFIG.memoryWorkerMaxQueueSize);
    this.maxAttempts = Math.max(1, options.maxAttempts ?? ARVEX_CONFIG.memoryWorkerMaxAttempts);
    this.retryBackoffMs = options.retryBackoffMs ?? ARVEX_CONFIG.memoryWorkerRetryBackoffMs;
    this.rateLimitBackoffMs = options.rateLimitBackoffMs ?? ARVEX_CONFIG.memoryWorkerRateLimitBackoffMs;
    this.sleep = options.sleep ?? DEFAULT_SLEEP;
    this.random = options.random ?? Math.random;
    this.onLog = options.onLog ?? ((message) => console.log(message));
  }

  enqueue(job: Omit<AutomaticMemoryJob, 'enqueuedAt'>): boolean {
    if (!this.accepting) {
      this.onLog('[MEMORY] automatic worker is closed; candidate dropped safely');
      return false;
    }

    if (this.activeKey === job.key || this.queuedKeys.has(job.key)) {
      this.onLog(`[MEMORY] automatic worker duplicate turn ignored: turn=${this.turnLabel(job)}`);
      return false;
    }

    if (this.queue.length >= this.maxQueueSize) {
      this.onLog(`[MEMORY] automatic worker queue full; candidate dropped safely (max=${this.maxQueueSize})`);
      return false;
    }

    const queuedJob: AutomaticMemoryJob = {
      ...job,
      enqueuedAt: Date.now(),
    };
    this.queue.push(queuedJob);
    this.queuedKeys.add(queuedJob.key);
    this.onLog(`[MEMORY PERF] queued: turn=${this.turnLabel(queuedJob)} queue_depth=${this.queue.length}`);
    this.startPump();
    return true;
  }

  get queueSize(): number {
    return this.queue.length;
  }

  get isProcessing(): boolean {
    return this.activeKey !== null;
  }

  async waitForIdle(): Promise<void> {
    if (!this.pumpPromise && this.queue.length === 0 && this.activeKey === null) return;
    await this.pumpPromise;
  }

  async close(options: { drain?: boolean } = {}): Promise<void> {
    this.accepting = false;
    if (options.drain === false) {
      this.queue.length = 0;
      this.queuedKeys.clear();
    }
    await this.waitForIdle();
  }

  private startPump(): void {
    if (this.pumpPromise) return;

    this.pumpPromise = this.pump().finally(() => {
      this.pumpPromise = null;
    });
  }

  private async pump(): Promise<void> {
    while (this.queue.length > 0) {
      const job = this.queue.shift();
      if (!job) continue;

      this.queuedKeys.delete(job.key);
      this.activeKey = job.key;
      try {
        await this.processWithRetries(job);
      } catch (error) {
        // The worker is deliberately fail-safe. A bad automatic job must not
        // become an unhandled rejection or interrupt the live conversation.
        this.onLog(`[MEMORY] automatic worker failed safely: turn=${this.turnLabel(job)} ${errorLabel(error)}`);
      } finally {
        this.activeKey = null;
      }
    }
  }

  private async processWithRetries(job: AutomaticMemoryJob): Promise<void> {
    for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
      try {
        await this.processJob(job, attempt, this.maxAttempts);
        return;
      } catch (error) {
        const canRetry = isTransientAutomaticMemoryError(error) && attempt < this.maxAttempts;
        if (!canRetry) {
          throw error;
        }

        const delay = this.retryDelay(error, attempt);
        const failureClass = failureClassFromError(error);
        this.onLog(`[MEMORY] automatic retry scheduled: turn=${this.turnLabel(job)} attempt=${attempt + 1}/${this.maxAttempts} delay=${delay}ms${failureClass ? ` class=${failureClass}` : ''}`);
        await this.sleep(delay);
      }
    }
  }

  private retryDelay(error: unknown, attempt: number): number {
    const failureClass = failureClassFromError(error);
    if (failureClass === 'TRANSIENT_RATE_LIMIT') {
      const providerDelay = retryAfterMsFromError(error);
      if (providerDelay !== undefined) return Math.round(providerDelay);

      const base = this.rateLimitBackoffMs[Math.min(attempt - 1, this.rateLimitBackoffMs.length - 1)] ?? 0;
      const jitter = Math.min(1, Math.max(0, this.random()));
      return Math.max(0, Math.round(base * (0.8 + jitter * 0.4)));
    }

    return this.retryBackoffMs[Math.min(attempt - 1, this.retryBackoffMs.length - 1)] ?? 0;
  }

  private turnLabel(job: Pick<AutomaticMemoryJob, 'key' | 'turnId'>): string {
    return String(job.turnId ?? job.key).replace(/[^\w.-]/gu, '_').slice(0, 80);
  }
}
