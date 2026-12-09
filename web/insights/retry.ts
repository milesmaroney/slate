import type { ConnectionStatus } from '../sync/client';

/** The sync client's connection, so a store can refetch when it comes back and retry only while it is up. */
export interface StoreConnection {
  status(): ConnectionStatus;
  subscribe(fn: () => void): () => void;
}

/** Backoff after a failed fetch (FM-94): 2 s, 5 s, 15 s, 60 s, then every 60 s. */
export const RETRY_DELAYS_MS = [2_000, 5_000, 15_000, 60_000];

/**
 * A failed fetch is retried while the connection is up, or coming up with the browser online (a socket reconnecting
 * after a deploy). Offline (and paused or signed out) the reconnect refetches instead, and the charts keep the offline
 * wording.
 */
export const canRetry = (status: ConnectionStatus): boolean => status === 'online' || (status === 'connecting' && navigator.onLine);

/** One pending retry at a time, with the backoff above. `reset()` cancels it and starts the backoff again. */
export class Retry {
  private timer: number | undefined;
  private attempt = 0;

  constructor(private readonly run: () => void) {}

  schedule(): void {
    window.clearTimeout(this.timer);
    const delay = RETRY_DELAYS_MS[Math.min(this.attempt, RETRY_DELAYS_MS.length - 1)];
    this.attempt += 1;
    this.timer = window.setTimeout(() => {
      this.timer = undefined;
      this.run();
    }, delay);
  }

  /** Cancels the pending retry, keeping the backoff (a fetch is starting anyway). */
  cancel(): void {
    window.clearTimeout(this.timer);
    this.timer = undefined;
  }

  reset(): void {
    this.cancel();
    this.attempt = 0;
  }
}
