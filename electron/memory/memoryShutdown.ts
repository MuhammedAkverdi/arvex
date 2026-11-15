export interface MemoryShutdownDependencies {
  stopVoice: () => void;
  beginSessionShutdown: () => void;
  drainAutomatic: () => Promise<void>;
  flushDaily: (budgetMs: number) => Promise<void>;
  disposeCompiler: () => void | Promise<void>;
}

type BoundedResult = 'completed' | 'failed' | 'timed_out';

async function bounded(operation: Promise<void>, budgetMs: number): Promise<BoundedResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation.then(() => 'completed' as const, () => 'failed' as const),
      new Promise<BoundedResult>((resolve) => { timer = setTimeout(() => resolve('timed_out'), Math.max(0, budgetMs)); }),
    ]);
  } finally { if (timer) clearTimeout(timer); }
}

/** One shared shutdown promise; M2 takes its snapshot only after the M1 grace. */
export class MemoryShutdownCoordinator {
  private pending?: Promise<void>;
  constructor(private readonly dependencies: MemoryShutdownDependencies,
    private readonly totalBudgetMs = 45_000, private readonly automaticGraceMs = 15_000) {}
  shutdown(): Promise<void> {
    this.pending ??= this.run();
    return this.pending;
  }
  private async run(): Promise<void> {
    const lease = setInterval(() => {}, 1_000);
    try {
      const deadline = Date.now() + this.totalBudgetMs;
      this.dependencies.beginSessionShutdown();
      this.dependencies.stopVoice();
      const drained = await bounded(this.dependencies.drainAutomatic(), Math.min(this.automaticGraceMs, this.totalBudgetMs));
      if (drained !== 'completed') console.warn('[MEMORY] automatic worker grace expired safely');
      const remaining = Math.max(0, deadline - Date.now());
      if (remaining > 0) {
        const flushed = await bounded(this.dependencies.flushDaily(remaining), remaining);
        if (flushed !== 'completed') {
          console.warn('[MEMORY M2] consolidation failed safely');
          console.warn(`[MEMORY M2] failure kind=${flushed === 'timed_out' ? 'TIME_BUDGET_EXCEEDED' : 'LOCAL_FLUSH_ERROR'} budget_ms=${remaining}`);
        }
      } else {
        console.warn('[MEMORY M2] consolidation failed safely');
        console.warn('[MEMORY M2] failure kind=TIME_BUDGET_EXCEEDED budget_ms=0');
      }
      const compilerBudget = Math.min(5_000, Math.max(1_000, deadline - Date.now()));
      await bounded(Promise.resolve(this.dependencies.disposeCompiler()), compilerBudget);
    } finally {
      clearInterval(lease);
    }
  }
}
