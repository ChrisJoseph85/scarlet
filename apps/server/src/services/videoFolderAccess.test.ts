import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Ctx } from "../context.js";
import { boundedVideoAccess } from "./videoFolderAccess.js";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

it("stops waiting for a native read, refuses duplicate reads until it unwinds, then recovers", async () => {
  const ctx = {} as Ctx;
  const read = Promise.withResolvers<string>();
  const work = vi.fn((_signal: AbortSignal) => read.promise);
  const first = boundedVideoAccess(ctx, "Movies", work);
  await vi.advanceTimersByTimeAsync(1_900);
  const second = boundedVideoAccess(ctx, "Movies", work);
  await vi.advanceTimersByTimeAsync(100);
  expect(await Promise.all([first, second])).toEqual([undefined, undefined]);
  expect(work.mock.calls[0]![0].aborted).toBe(true);
  expect(await boundedVideoAccess(ctx, "Movies", work)).toBeUndefined();
  expect(work).toHaveBeenCalledTimes(1);
  read.reject(new Error("late failure"));
  await vi.advanceTimersByTimeAsync(0);
  expect(await boundedVideoAccess(ctx, "Movies", async () => "clip")).toBe("clip");
});

it("shares a read without letting a cancelled caller stop another caller", async () => {
  const ctx = {} as Ctx;
  const read = Promise.withResolvers<string>();
  const work = vi.fn((_signal: AbortSignal) => read.promise);
  const caller = new AbortController();
  const first = boundedVideoAccess(ctx, "Movies", work, { signal: caller.signal });
  const second = boundedVideoAccess(ctx, "Movies", work);
  caller.abort();
  await expect(first).rejects.toBe(caller.signal.reason);
  expect(work.mock.calls[0]![0].aborted).toBe(false);
  read.resolve("clip");
  expect(await second).toBe("clip");
  expect(work).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

it("does not start cancelled work and stops the read when the last caller leaves", async () => {
  const ctx = {} as Ctx;
  const caller = new AbortController();
  const work = vi.fn((signal: AbortSignal) => new Promise<void>((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  }));
  const pending = boundedVideoAccess(ctx, "Movies", work, { signal: caller.signal });
  await Promise.resolve();
  caller.abort();
  await expect(pending).rejects.toBe(caller.signal.reason);
  expect(work.mock.calls[0]![0].aborted).toBe(true);
  await expect(boundedVideoAccess(ctx, "Other", work, { signal: caller.signal })).rejects.toBe(caller.signal.reason);
  expect(work).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

it("bounds blocked work per engine, including reads that outlive their deadlines", async () => {
  const ctx = {} as Ctx;
  const gate = Promise.withResolvers<void>();
  const read = vi.fn(() => gate.promise);
  vi.stubEnv("UV_THREADPOOL_SIZE", "16");
  const pending = ["Movies", "Desktop", "Downloads", "Drive"].map(key => boundedVideoAccess(ctx, key, read, { timeoutMs: 10 }));
  await vi.advanceTimersByTimeAsync(10);
  expect(await Promise.all(pending)).toEqual([undefined, undefined, undefined, undefined]);
  expect(read).toHaveBeenCalledTimes(4);
  const work = vi.fn(async () => "clip");
  expect(await boundedVideoAccess(ctx, "Other", work)).toBeUndefined();
  expect(work).not.toHaveBeenCalled();
  expect(await boundedVideoAccess({} as Ctx, "Movies", work)).toBe("clip");
  gate.resolve();
});

it("propagates errors and immediately releases a failed read's slot", async () => {
  const ctx = {} as Ctx;
  await expect(boundedVideoAccess(ctx, "Movies", () => { throw new Error("failed"); })).rejects.toThrow("failed");
  expect(await boundedVideoAccess(ctx, "Movies", async () => "clip")).toBe("clip");
  expect(vi.getTimerCount()).toBe(0);
});

it("queues a burst of fast thumbnail reads, sharing matching requests without exceeding the pool", async () => {
  vi.stubEnv("UV_THREADPOOL_SIZE", "16");
  const ctx = {} as Ctx;
  let running = 0, peak = 0;
  const read = vi.fn(async () => {
    peak = Math.max(peak, ++running);
    await new Promise(resolve => setTimeout(resolve, 5));
    running--;
    return "clip";
  });
  const requests = Array.from({ length: 12 }, (_, i) => boundedVideoAccess(ctx, String(i < 10 ? i : i - 2), read));
  await vi.advanceTimersByTimeAsync(20);
  expect(await Promise.all(requests)).toEqual(Array(12).fill("clip"));
  expect(read).toHaveBeenCalledTimes(10);
  expect(peak).toBe(4);
  expect(vi.getTimerCount()).toBe(0);
});

it("limits the wait for a slot and removes cancelled or expired reads from the queue", async () => {
  vi.stubEnv("UV_THREADPOOL_SIZE", "2");
  const ctx = {} as Ctx;
  const gate = Promise.withResolvers<void>();
  const running = boundedVideoAccess(ctx, "Movies", () => gate.promise);
  const work = vi.fn(async () => "clip");
  const caller = new AbortController();
  const cancelled = boundedVideoAccess(ctx, "A", work, { signal: caller.signal });
  const queued = boundedVideoAccess(ctx, "B", work);
  caller.abort();
  await expect(cancelled).rejects.toBe(caller.signal.reason);
  await vi.advanceTimersByTimeAsync(250);
  expect(await queued).toBeUndefined();
  gate.resolve();
  await running;
  expect(work).not.toHaveBeenCalled();
  expect(await boundedVideoAccess(ctx, "B", work)).toBe("clip");
  expect(vi.getTimerCount()).toBe(0);
});

it("counts time waiting for a slot against the original deadline", async () => {
  vi.stubEnv("UV_THREADPOOL_SIZE", "2");
  const ctx = {} as Ctx;
  const first = boundedVideoAccess(ctx, "A", () => new Promise(resolve => setTimeout(resolve, 90)));
  const second = boundedVideoAccess(ctx, "B", () => new Promise(resolve => setTimeout(() => resolve("late"), 20)), { timeoutMs: 100 });
  await vi.advanceTimersByTimeAsync(110);
  await first;
  expect(await second).toBeUndefined();
});

it.each([[4, 2, 1], [16, 4, 2]])("keeps metadata checks available with all file reads blocked on a %i-worker pool", async (workers, reads, checks) => {
  vi.stubEnv("UV_THREADPOOL_SIZE", String(workers));
  const ctx = {} as Ctx;
  const gate = Promise.withResolvers<void>();
  const stuck = Array.from({ length: reads }, (_, i) =>
    boundedVideoAccess(ctx, String(i), () => gate.promise, { timeoutMs: 10 }));
  await vi.advanceTimersByTimeAsync(10);
  await Promise.all(stuck);
  expect(await boundedVideoAccess(ctx, "extra", async () => "unexpected")).toBeUndefined();

  let running = 0, peak = 0;
  const metadata = Array.from({ length: 4 }, (_, i) => boundedVideoAccess(ctx, String(i), async () => {
    peak = Math.max(peak, ++running);
    await new Promise(resolve => setTimeout(resolve, 5));
    running--;
    return i;
  }, { metadataOnly: true }));
  await vi.advanceTimersByTimeAsync(20);
  expect(await Promise.all(metadata)).toEqual([0, 1, 2, 3]);
  expect(peak).toBe(checks);
  expect(vi.getTimerCount()).toBe(0);
  gate.resolve();
});
