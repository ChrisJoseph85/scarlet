import type { Ctx } from "../context.js";

interface Read {
  result: Promise<unknown>;
  stop: AbortController;
  users: number;
}
interface Pool {
  pending: Map<string, Read>;
  running: Set<AbortSignal>;
  waiting: Set<() => void>;
}
const readPools = new WeakMap<Ctx, Pool>();
const metadataPools = new WeakMap<Ctx, Pool>();
const SLOT_WAIT_MS = 250;

function poolFor(ctx: Ctx, metadataOnly: boolean): Pool {
  const pools = metadataOnly ? metadataPools : readPools;
  let pool = pools.get(ctx);
  if (!pool) pools.set(ctx, pool = { pending: new Map(), running: new Set(), waiting: new Set() });
  return pool;
}

/**
 * A native filesystem call may stay blocked even after cancellation. Keep its slot and
 * key until it actually returns, so refreshing cannot strand another worker on it.
 * The key identifies the whole result. Concurrent callers share the first read's deadline.
 * Reserve metadataOnly for path and index checks that never open file contents.
 */
export async function boundedVideoAccess<T>(
  ctx: Ctx,
  key: string,
  work: (signal: AbortSignal) => Promise<T>,
  { signal, timeoutMs = 2_000, metadataOnly = false }: { signal?: AbortSignal; timeoutMs?: number; metadataOnly?: boolean } = {},
): Promise<T | undefined> {
  signal?.throwIfAborted();
  const { pending, running, waiting } = poolFor(ctx, metadataOnly);
  let read = pending.get(key);
  if (!read) {
    // Let the index fallback run even if every content read is blocked. Desktop has 16 workers, Node defaults to 4.
    const workers = Number(process.env.UV_THREADPOOL_SIZE) || 4;
    const limit = Math.max(1, metadataOnly ? Math.min(2, Math.floor(workers / 4)) : Math.min(4, Math.floor(workers / 2)));
    const full = running.size >= limit;
    if (full && [...running].every(s => s.aborted)) return undefined;
    const stop = new AbortController();
    const result = new Promise<T | undefined>((resolve, reject) => {
      const expire = () => stop.abort();
      const timer = setTimeout(expire, timeoutMs);
      let slotTimer: ReturnType<typeof setTimeout> | undefined;
      const start = async () => {
        if (waiting.delete(start)) clearTimeout(slotTimer);
        running.add(stop.signal);
        try {
          await Promise.resolve(); // Register the key before calling work, even if it throws synchronously.
          stop.signal.throwIfAborted();
          resolve(await work(stop.signal));
        } catch (error) {
          reject(error);
        } finally {
          clearTimeout(timer);
          pending.delete(key);
          running.delete(stop.signal);
          waiting.values().next().value?.();
        }
      };
      stop.signal.addEventListener("abort", () => {
        clearTimeout(timer);
        if (waiting.delete(start)) { clearTimeout(slotTimer); pending.delete(key); }
        resolve(undefined);
      }, { once: true });
      // A row of thumbnails can arrive at once. Give fast reads a chance to free a slot.
      if (full) {
        waiting.add(start);
        slotTimer = setTimeout(expire, SLOT_WAIT_MS);
      } else void start();
    });
    read = { result, stop, users: 0 };
    pending.set(key, read);
  }
  if (read.stop.signal.aborted) return undefined;
  read.users++;
  const shared = read.result as Promise<T | undefined>;
  if (!signal) return shared;
  return new Promise((resolve, reject) => {
    const cancel = () => {
      reject(signal.reason);
      if (--read.users === 0) read.stop.abort();
    };
    signal.addEventListener("abort", cancel, { once: true });
    shared.then(resolve, reject).finally(() => signal.removeEventListener("abort", cancel));
  });
}
