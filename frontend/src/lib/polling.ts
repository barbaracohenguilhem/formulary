import { describe, type Failure } from './failure';
import type { DbError } from './runtime';

const BASE_RETRY_MS = 1500;
const MAX_RETRY_MS = 30_000;

/** Bounded exponential backoff with jitter: starts near 1.5 s, doubles up to 30 s. */
export function retryBackoffMs(attempt: number, random: () => number = Math.random): number {
  const base = Math.min(MAX_RETRY_MS, BASE_RETRY_MS * 2 ** Math.max(0, attempt));
  const jitter = random() * Math.min(1000, base * 0.25);
  return Math.min(MAX_RETRY_MS, Math.round(base + jitter));
}

export type ResubscribingSlotOptions<T> = {
  attach: (next: (snap: T) => void, error: (e: DbError) => void) => () => void;
  onSnapshot: (snap: T) => void;
  onError: (failure: Failure) => void;
  onUnavailable?: () => void;
  isAlive: () => boolean;
  random?: () => number;
};

/**
 * Manages a single subscription slot with at most one active unsubscribe handle
 * and one pending retry timer. Disposes the previous subscription and clears any
 * pending retry before reconnecting on transient `unavailable` errors.
 */
export function createResubscribingSlot<T>(options: ResubscribingSlotOptions<T>): () => void {
  const { attach, onSnapshot, onError, onUnavailable, isAlive, random = Math.random } = options;
  let unsub: (() => void) | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let attempts = 0;
  let disposed = false;

  const clearRetry = () => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const disposeCurrent = () => {
    const prev = unsub;
    unsub = null;
    prev?.();
  };

  const connect = () => {
    if (disposed || !isAlive()) return;
    clearRetry();
    disposeCurrent();
    let failedSync = false;
    const handle = attach(
      (snap) => {
        if (disposed || !isAlive()) return;
        attempts = 0;
        onSnapshot(snap);
      },
      (e) => {
        if (disposed || !isAlive()) return;
        const f = describe(e, 'store');
        if (f.code === 'unavailable') {
          failedSync = true;
          disposeCurrent();
          clearRetry();
          const delay = retryBackoffMs(attempts, random);
          attempts += 1;
          onUnavailable?.();
          retryTimer = setTimeout(() => {
            retryTimer = null;
            if (!disposed && isAlive()) connect();
          }, delay);
          return;
        }
        onError(f);
      },
    );
    if (disposed || failedSync) {
      handle();
    } else {
      unsub = handle;
    }
  };

  connect();

  return () => {
    disposed = true;
    clearRetry();
    disposeCurrent();
  };
}

const isHidden = () => typeof document !== 'undefined' && document.hidden;

/**
 * Runs a single-flight pairing poll loop that waits for each poll to settle
 * before scheduling the next timer, pauses while the tab is hidden, and polls
 * immediately when the tab becomes visible.
 */
export function startPairingPoll(
  poll: (isActive: () => boolean) => Promise<'continue' | 'stop'>,
  intervalMs = 2500,
): () => void {
  let active = true;
  let inFlight = false;
  let again = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const stop = () => {
    if (!active) return;
    active = false;
    again = false;
    clearTimer();
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onShow);
  };

  const schedule = () => {
    clearTimer();
    if (!active || isHidden()) return;
    timer = setTimeout(() => {
      timer = null;
      if (!active || isHidden()) return;
      void run();
    }, intervalMs);
  };

  const run = async () => {
    if (!active) return;
    if (inFlight) {
      again = true;
      return;
    }
    clearTimer();
    inFlight = true;
    let keepGoing = true;
    try {
      keepGoing = (await poll(() => active)) !== 'stop';
    } catch {
      keepGoing = true;
    } finally {
      inFlight = false;
      if (!active || !keepGoing) {
        stop();
      } else if (again) {
        again = false;
        if (!isHidden()) void run();
      } else {
        schedule();
      }
    }
  };

  const onShow = () => {
    if (!active || isHidden()) return;
    clearTimer();
    void run();
  };

  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onShow);
  if (!isHidden()) void run();

  return stop;
}
