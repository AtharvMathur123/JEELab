import type { SqlQueryable } from '../db/pool.js';

export interface StatsRefreshJobOptions {
  debounceMs?: number;
  onError?: (error: unknown) => void;
}

export interface StatsRefreshJobSnapshot {
  refreshCount: number;
  hasPendingTimer: boolean;
  isRunning: boolean;
  stopped: boolean;
}

const DEFAULT_DEBOUNCE_MS = 150;

/**
 * Debounced, single-flight background refresher for the `public.user_stats`
 * materialized view. Executes `SELECT public.refresh_user_stats()` (which is
 * SECURITY DEFINER and runs `REFRESH MATERIALIZED VIEW CONCURRENTLY`) outside
 * the HTTP submission request path so `POST /api/v1/questions/:id/submit` never blocks.
 */
export class StatsRefreshJob {
  private readonly db: SqlQueryable;
  private readonly debounceMs: number;
  private readonly onError?: (error: unknown) => void;

  private timer: ReturnType<typeof setTimeout> | null = null;
  private inFlight: Promise<void> | null = null;
  private rerunRequested = false;
  private stopped = false;
  private refreshCount = 0;

  constructor(db: SqlQueryable, options: StatsRefreshJobOptions = {}) {
    this.db = db;
    this.debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_DEBOUNCE_MS);
    this.onError = options.onError;
  }

  enqueueRefresh(): void {
    if (this.stopped) {
      return;
    }

    if (this.inFlight) {
      this.rerunRequested = true;
      return;
    }

    if (this.timer !== null) {
      clearTimeout(this.timer);
    }

    this.timer = setTimeout(() => {
      this.timer = null;
      void this.triggerRefresh().catch((error: unknown) => {
        this.onError?.(error);
      });
    }, this.debounceMs);

    if (typeof this.timer.unref === 'function') {
      this.timer.unref();
    }
  }

  async flush(): Promise<void> {
    if (this.stopped) {
      return;
    }

    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
      this.rerunRequested = true;
    }

    if (this.inFlight) {
      await this.inFlight;
      return;
    }

    await this.triggerRefresh();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.rerunRequested = false;

    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }

    if (this.inFlight) {
      await this.inFlight.catch(() => {
        // Swallow background errors during graceful shutdown.
      });
    }
  }

  getSnapshot(): StatsRefreshJobSnapshot {
    return {
      refreshCount: this.refreshCount,
      hasPendingTimer: this.timer !== null,
      isRunning: this.inFlight !== null,
      stopped: this.stopped,
    };
  }

  private async triggerRefresh(): Promise<void> {
    if (this.stopped) {
      return;
    }

    if (this.inFlight) {
      this.rerunRequested = true;
      return this.inFlight;
    }

    const runLoop = async (): Promise<void> => {
      do {
        this.rerunRequested = false;
        if (this.stopped) {
          break;
        }
        await this.db.query('SELECT public.refresh_user_stats()');
        this.refreshCount += 1;
      } while (this.rerunRequested && !this.stopped);
    };

    const promise = runLoop().finally(() => {
      if (this.inFlight === promise) {
        this.inFlight = null;
      }
    });

    this.inFlight = promise;
    return promise;
  }
}
