/**
 * Injectable time for the Action Engine.
 *
 * Confirmation expiry, action expiry and execution timeouts all read time
 * through this interface, so the engine's bounded behaviour can be tested
 * deterministically without sleeping.
 */

export interface ActionTimerHandle {
  readonly id: number;
}

export interface ActionScheduler {
  now(): number;
  setTimer(handler: () => void, delayMs: number): ActionTimerHandle;
  clearTimer(handle: ActionTimerHandle | null): void;
}

class SystemScheduler implements ActionScheduler {
  private nextId = 1;
  private readonly timers = new Map<number, NodeJS.Timeout>();

  now(): number {
    return Date.now();
  }

  setTimer(handler: () => void, delayMs: number): ActionTimerHandle {
    const id = this.nextId++;
    const timer = setTimeout(() => {
      this.timers.delete(id);
      handler();
    }, Math.max(0, delayMs));
    // A pending action timeout must never hold the Electron process open.
    timer.unref?.();
    this.timers.set(id, timer);
    return { id };
  }

  clearTimer(handle: ActionTimerHandle | null): void {
    if (!handle) return;
    const timer = this.timers.get(handle.id);
    if (!timer) return;
    clearTimeout(timer);
    this.timers.delete(handle.id);
  }
}

export function createSystemScheduler(): ActionScheduler {
  return new SystemScheduler();
}
