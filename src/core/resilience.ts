export class TimeoutError extends Error {
  override name = "TimeoutError";
}
export class TransientError extends Error {
  override name = "TransientError";
}
export class CircuitOpenError extends Error {
  override name = "CircuitOpenError";
}
export class RateLimitError extends Error {
  override name = "RateLimitError";
  constructor(
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
  }
}

export type Sleep = (ms: number) => Promise<void>;
export const defaultSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Runs fn with an AbortSignal that fires when the deadline passes. */
export function withTimeout<T>(fn: (signal: AbortSignal) => Promise<T>, ms: number, label: string): Promise<T> {
  const controller = new AbortController();
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      controller.abort();
      reject(new TimeoutError(`${label} timed out after ${ms}ms`));
    }, ms);
    fn(controller.signal).then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export interface RetryOptions {
  retries: number;
  baseMs: number;
  maxMs: number;
  isRetryable: (error: unknown) => boolean;
  onRetry?: (error: unknown, attempt: number, delayMs: number) => void | Promise<void>;
  sleep?: Sleep;
  random?: () => number;
}

/** Exponential backoff with equal jitter. Honors Retry-After on RateLimitError. */
export async function retry<T>(fn: (attempt: number) => Promise<T>, o: RetryOptions): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn(attempt);
    } catch (error) {
      if (attempt >= o.retries || !o.isRetryable(error)) throw error;
      const exp = Math.min(o.maxMs, o.baseMs * 2 ** attempt);
      let delay = Math.round(exp / 2 + (o.random ?? Math.random)() * (exp / 2));
      if (error instanceof RateLimitError && error.retryAfterMs !== undefined) {
        delay = Math.min(o.maxMs, Math.max(delay, error.retryAfterMs));
      }
      await o.onRetry?.(error, attempt + 1, delay);
      await (o.sleep ?? defaultSleep)(delay);
    }
  }
}

export type BreakerState = "closed" | "open" | "half_open";

export class CircuitBreaker {
  private failures = 0;
  private openedAt = 0;
  state: BreakerState = "closed";

  constructor(
    private readonly threshold: number,
    private readonly cooldownMs: number,
    private readonly now: () => number = () => Date.now(),
  ) {}

  async exec<T>(fn: () => Promise<T>): Promise<T> {
    if (this.state === "open") {
      if (this.now() - this.openedAt >= this.cooldownMs) this.state = "half_open";
      else throw new CircuitOpenError("circuit open: too many consecutive model failures");
    }
    try {
      const value = await fn();
      this.failures = 0;
      this.state = "closed";
      return value;
    } catch (error) {
      this.failures++;
      if (this.state === "half_open" || this.failures >= this.threshold) {
        this.state = "open";
        this.openedAt = this.now();
      }
      throw error;
    }
  }
}

export class TokenBucket {
  private tokens: number;
  private last: number;

  constructor(
    private readonly capacity: number,
    private readonly refillPerSec: number,
    private readonly now: () => number = () => Date.now(),
  ) {
    this.tokens = capacity;
    this.last = now();
  }

  private refill(): void {
    const t = this.now();
    this.tokens = Math.min(this.capacity, this.tokens + ((t - this.last) / 1000) * this.refillPerSec);
    this.last = t;
  }

  tryTake(): boolean {
    this.refill();
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return true;
    }
    return false;
  }

  msUntilNext(): number {
    this.refill();
    return this.tokens >= 1 ? 0 : Math.ceil(((1 - this.tokens) / this.refillPerSec) * 1000);
  }

  async take(sleep: Sleep = defaultSleep): Promise<void> {
    while (!this.tryTake()) await sleep(this.msUntilNext());
  }
}

/** Bounded-concurrency map that keeps result order. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i] as T, i);
    }
  });
  await Promise.all(workers);
  return out;
}

/** mulberry32: small deterministic PRNG so fixtures and jitter are reproducible. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
