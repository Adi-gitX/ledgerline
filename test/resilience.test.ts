import { describe, expect, it } from "vitest";
import { CircuitBreaker, CircuitOpenError, mapLimit, RateLimitError, retry, seededRandom, TimeoutError, TokenBucket, TransientError, withTimeout } from "../src/core/resilience";

const noSleep = async () => {};

describe("retry", () => {
  it("retries retryable errors and then succeeds", async () => {
    let calls = 0;
    const delays: number[] = [];
    const v = await retry(
      async () => {
        calls++;
        if (calls < 3) throw new TransientError("flaky");
        return "ok";
      },
      { retries: 3, baseMs: 100, maxMs: 1000, isRetryable: (e) => e instanceof TransientError, sleep: noSleep, random: () => 0.5, onRetry: (_e, _n, d) => void delays.push(d) },
    );
    expect(v).toBe("ok");
    expect(calls).toBe(3);
    expect(delays).toEqual([75, 150]);
  });

  it("does not retry non-retryable errors", async () => {
    let calls = 0;
    await expect(
      retry(
        async () => {
          calls++;
          throw new Error("bad input");
        },
        { retries: 3, baseMs: 1, maxMs: 1, isRetryable: (e) => e instanceof TransientError, sleep: noSleep },
      ),
    ).rejects.toThrow("bad input");
    expect(calls).toBe(1);
  });

  it("gives up after the retry budget", async () => {
    let calls = 0;
    await expect(
      retry(
        async () => {
          calls++;
          throw new TransientError("down");
        },
        { retries: 2, baseMs: 1, maxMs: 1, isRetryable: () => true, sleep: noSleep },
      ),
    ).rejects.toThrow("down");
    expect(calls).toBe(3);
  });

  it("honors Retry-After from a RateLimitError, capped at maxMs", async () => {
    const delays: number[] = [];
    let calls = 0;
    await retry(
      async () => {
        if (calls++ === 0) throw new RateLimitError("429", 700);
        return 1;
      },
      { retries: 1, baseMs: 10, maxMs: 500, isRetryable: () => true, sleep: noSleep, random: () => 0, onRetry: (_e, _n, d) => void delays.push(d) },
    );
    expect(delays).toEqual([500]);
  });
});

describe("withTimeout", () => {
  it("rejects with TimeoutError and aborts the signal", async () => {
    let aborted = false;
    await expect(
      withTimeout(
        (signal) =>
          new Promise((_, reject) => {
            signal.addEventListener("abort", () => {
              aborted = true;
              reject(new Error("aborted"));
            });
          }),
        20,
        "slow",
      ),
    ).rejects.toBeInstanceOf(TimeoutError);
    expect(aborted).toBe(true);
  });

  it("resolves when work finishes in time", async () => {
    await expect(withTimeout(async () => 42, 100, "fast")).resolves.toBe(42);
  });
});

describe("CircuitBreaker", () => {
  it("opens after the threshold, then half-opens after cooldown", async () => {
    let now = 0;
    const b = new CircuitBreaker(2, 1000, () => now);
    const fail = () => b.exec(async () => Promise.reject(new Error("x")));
    await expect(fail()).rejects.toThrow("x");
    await expect(fail()).rejects.toThrow("x");
    expect(b.state).toBe("open");
    await expect(b.exec(async () => 1)).rejects.toBeInstanceOf(CircuitOpenError);
    now = 1000;
    await expect(b.exec(async () => 1)).resolves.toBe(1);
    expect(b.state).toBe("closed");
  });

  it("re-opens immediately if the half-open probe fails", async () => {
    let now = 0;
    const b = new CircuitBreaker(1, 100, () => now);
    await expect(b.exec(async () => Promise.reject(new Error("a")))).rejects.toThrow();
    now = 100;
    await expect(b.exec(async () => Promise.reject(new Error("b")))).rejects.toThrow("b");
    expect(b.state).toBe("open");
  });
});

describe("TokenBucket", () => {
  it("allows bursts up to capacity and refills over time", () => {
    let now = 0;
    const t = new TokenBucket(2, 1, () => now);
    expect(t.tryTake()).toBe(true);
    expect(t.tryTake()).toBe(true);
    expect(t.tryTake()).toBe(false);
    expect(t.msUntilNext()).toBe(1000);
    now = 1000;
    expect(t.tryTake()).toBe(true);
  });
});

describe("mapLimit", () => {
  it("never exceeds the concurrency limit and keeps order", async () => {
    let inFlight = 0;
    let peak = 0;
    const out = await mapLimit([1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return n * 2;
    });
    expect(out).toEqual([2, 4, 6, 8, 10, 12, 14]);
    expect(peak).toBe(3);
  });
});

describe("seededRandom", () => {
  it("is deterministic per seed", () => {
    const a = seededRandom(5);
    const b = seededRandom(5);
    expect([a(), a(), a()]).toEqual([b(), b(), b()]);
  });
});
