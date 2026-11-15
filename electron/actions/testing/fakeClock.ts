import type { ActionScheduler, ActionTimerHandle } from '../actionClock';

interface FakeTimer {
  id: number;
  dueAt: number;
  handler: () => void;
  cancelled: boolean;
}

/**
 * Test-only scheduler with fully controlled time.
 *
 * Every bounded behaviour of the Action Engine — confirmation expiry, action
 * expiry, execution timeout — is driven through `advance()`, so the tests
 * never sleep for real seconds.
 */
export class FakeClock implements ActionScheduler {
  private current: number;
  private nextId = 1;
  private readonly timers: FakeTimer[] = [];

  constructor(startAt = 1_700_000_000_000) {
    this.current = startAt;
  }

  now(): number {
    return this.current;
  }

  setTimer(handler: () => void, delayMs: number): ActionTimerHandle {
    const timer: FakeTimer = {
      id: this.nextId++,
      dueAt: this.current + Math.max(0, delayMs),
      handler,
      cancelled: false,
    };
    this.timers.push(timer);
    return { id: timer.id };
  }

  clearTimer(handle: ActionTimerHandle | null): void {
    if (!handle) return;
    const timer = this.timers.find((candidate) => candidate.id === handle.id);
    if (timer) timer.cancelled = true;
  }

  /** Moves time forward, firing every timer that becomes due, in order. */
  advance(deltaMs: number): void {
    const target = this.current + Math.max(0, deltaMs);
    for (;;) {
      const due = this.timers
        .filter((timer) => !timer.cancelled && timer.dueAt <= target)
        .sort((a, b) => a.dueAt - b.dueAt || a.id - b.id);
      const next = due[0];
      if (!next) break;
      next.cancelled = true;
      this.current = Math.max(this.current, next.dueAt);
      next.handler();
    }
    this.current = target;
  }

  /** Advances time and then lets pending promise callbacks settle. */
  async advanceAsync(deltaMs: number): Promise<void> {
    this.advance(deltaMs);
    await flushMicrotasks();
  }

  /** Moves time forward without firing any timer (pure staleness). */
  jump(deltaMs: number): void {
    this.current += Math.max(0, deltaMs);
  }

  get pendingTimers(): number {
    return this.timers.filter((timer) => !timer.cancelled).length;
  }
}

export function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
