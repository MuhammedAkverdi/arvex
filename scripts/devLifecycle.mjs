/** Dev parent owns the hard bound; only Electron owns normal app.quit(). */
export class DevelopmentShutdown {
  constructor(child, { budgetMs = 50_000, forceExit = () => {}, warn = console.warn } = {}) {
    this.child = child;
    this.budgetMs = budgetMs;
    this.forceExit = forceExit;
    this.warn = warn;
    this.requested = false;
    this.completed = false;
    this.timer = null;
    child.on('message', (message) => {
      if (message?.type === 'arvex:shutdown-started') this.armBound();
      if (message?.type === 'arvex:shutdown-complete') {
        this.completed = true;
        if (this.timer !== null) {
          clearTimeout(this.timer);
          this.timer = null;
        }
      }
    });
  }

  armBound() {
    if (this.timer !== null) return;
    this.timer = setTimeout(() => {
      this.reportFailure('DEV_SHUTDOWN_TIMEOUT');
      this.child.kill('SIGKILL');
      this.forceExit();
    }, this.budgetMs);
  }

  request() {
    if (this.requested) return;
    this.requested = true;
    this.armBound();
    // On Windows child.kill() is forceful termination, even for SIGTERM.
    // Ask the Electron main process to use its before-quit lifecycle instead.
    if (this.child.connected) {
      this.child.send({ type: 'arvex:request-shutdown' }, (error) => {
        if (error) this.warn('[dev.mjs] Graceful shutdown transport unavailable; retaining bounded wait.');
      });
    }
  }

  reportFailure(kind) {
    if (this.completed) return;
    this.warn('[MEMORY M2] consolidation failed safely');
    this.warn(`[MEMORY M2] failure kind=${kind} budget_ms=${this.budgetMs}`);
    this.completed = true;
  }

  exited() {
    if ((this.timer !== null || this.requested) && !this.completed) {
      this.reportFailure('PROCESS_EXIT_BEFORE_SHUTDOWN_COMPLETION');
    }
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }
}
