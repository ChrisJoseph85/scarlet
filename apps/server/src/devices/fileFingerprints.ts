import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, realpath, stat, type FileHandle } from "node:fs/promises";
import type { Ctx } from "../context.js";
import { conflict } from "../errors.js";
import { hasFolderMetaTable } from "../services/videoFolders.js";
import type { FileStamp } from "../util.js";

interface FingerprintSource extends FileStamp {
  realPath: string;
  knownSha256?: string;
}

interface QuickFingerprint extends FileStamp {
  realPath: string;
  quickHash: string;
}

export interface LocalFileInspection extends QuickFingerprint {
  sha256?: string;
}

const QUICK_PREFIX = Buffer.from("scarlet-quick-v1", "ascii");
const SAMPLE_BYTES = 64 * 1024;
const FULL_QUICK_THRESHOLD = SAMPLE_BYTES * 4;
const MAX_WARM_CONCURRENCY = 2;
const WARM_TIMEOUT_MS = 10 * 60_000;

const fingerprintTablesReady = new WeakSet<Ctx>();
const warming = new WeakMap<Ctx, Map<string, Promise<string | undefined>>>();

const fileChangedError = () =>
  conflict("file_changed", "The file changed while it was being sent. Try again once it has finished saving.");

function ensureFingerprintTable(ctx: Ctx) {
  if (fingerprintTablesReady.has(ctx)) return;
  ctx.db.exec(`CREATE TABLE IF NOT EXISTS file_fingerprints (
    path TEXT PRIMARY KEY,
    size INTEGER NOT NULL,
    mtime_ms REAL NOT NULL,
    ctime_ms REAL NOT NULL,
    quick_hash TEXT NOT NULL,
    sha256 TEXT
  );
  CREATE INDEX IF NOT EXISTS file_fingerprints_size_quick ON file_fingerprints(size, quick_hash);
  CREATE INDEX IF NOT EXISTS file_fingerprints_sha256 ON file_fingerprints(sha256) WHERE sha256 IS NOT NULL;`);
  fingerprintTablesReady.add(ctx);
}

function sameTransferTime(a: number, b: number): boolean {
  return Math.abs(a - b) <= 1;
}

/** Transfers allow 1 ms of timestamp rounding. Render and playback caches require exact stamps. */
export function sameTransferStamp(info: FileStamp, stamp: FileStamp): boolean {
  return info.size === stamp.size && sameTransferTime(info.mtimeMs, stamp.mtimeMs) && sameTransferTime(info.ctimeMs, stamp.ctimeMs);
}

export function isValidSha256(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

export function verifiedAssetHash(
  asset: { hash?: unknown; fingerprintStamp?: FileStamp },
  info: FileStamp,
): string | undefined {
  return isValidSha256(asset.hash) && asset.fingerprintStamp && sameTransferStamp(info, asset.fingerprintStamp)
    ? asset.hash
    : undefined;
}

/** Older folder records have no change time. New records also guard against preserved modification times. */
export function verifiedFolderHash(
  row: { size: number; mtime_ms: number; ctime_ms?: number | null; hash: string | null },
  info: FileStamp,
): string | undefined {
  return row.size === info.size && sameTransferTime(row.mtime_ms, info.mtimeMs) &&
    (row.ctime_ms == null || row.ctime_ms === info.ctimeMs) && isValidSha256(row.hash)
    ? row.hash
    : undefined;
}

async function readExact(handle: FileHandle, offset: number, length: number, signal?: AbortSignal): Promise<Buffer> {
  const out = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) {
    signal?.throwIfAborted();
    const { bytesRead } = await handle.read(out, total, length - total, offset + total);
    if (bytesRead <= 0) throw fileChangedError();
    total += bytesRead;
  }
  return out;
}

/**
 * Hash the byte size and four 64 KiB samples (start, 1/3, 2/3, end).
 * Read files up to 256 KiB in full. The prefix and offsets are part of the transfer protocol.
 */
export async function quickFingerprint(filePath: string, signal?: AbortSignal): Promise<QuickFingerprint> {
  signal?.throwIfAborted();
  const realPath = await realpath(filePath);
  const handle = await open(realPath, "r");
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error("Expected a regular file.");
    const { size, mtimeMs, ctimeMs } = info;
    const hash = createHash("sha256");
    const header = Buffer.alloc(24);
    QUICK_PREFIX.copy(header, 0);
    header.writeBigUInt64BE(BigInt(size), 16);
    hash.update(header);

    if (size <= FULL_QUICK_THRESHOLD) {
      if (size > 0) hash.update(await readExact(handle, 0, size, signal));
    } else {
      const offsets = [
        0,
        Math.floor(size / 3),
        Math.floor((2 * size) / 3),
        size - SAMPLE_BYTES,
      ];
      const offsetBuf = Buffer.allocUnsafe(8);
      for (const offset of offsets) {
        offsetBuf.writeBigUInt64BE(BigInt(offset), 0);
        hash.update(offsetBuf);
        hash.update(await readExact(handle, offset, SAMPLE_BYTES, signal));
      }
    }

    const after = await handle.stat();
    if (!sameTransferStamp(after, { size, mtimeMs, ctimeMs })) throw fileChangedError();
    return { realPath, size, mtimeMs, ctimeMs, quickHash: hash.digest("hex") };
  } finally {
    await handle.close();
  }
}

export function readCachedFingerprint(
  ctx: Ctx,
  realPath: string,
  info: FileStamp,
): { quickHash: string; sha256?: string } | undefined {
  ensureFingerprintTable(ctx);
  const row = ctx.db.prepare("SELECT size, mtime_ms, ctime_ms, quick_hash, sha256 FROM file_fingerprints WHERE path = ?").get(realPath) as
    { size: number; mtime_ms: number; ctime_ms: number; quick_hash: string; sha256: string | null } | undefined;
  if (!row || !sameTransferStamp(info, { size: row.size, mtimeMs: row.mtime_ms, ctimeMs: row.ctime_ms })) return undefined;
  return {
    quickHash: row.quick_hash,
    ...(isValidSha256(row.sha256) && { sha256: row.sha256 }),
  };
}

function writeCachedFingerprint(ctx: Ctx, entry: LocalFileInspection) {
  ensureFingerprintTable(ctx);
  ctx.db.prepare(`INSERT INTO file_fingerprints (path, size, mtime_ms, ctime_ms, quick_hash, sha256)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(path) DO UPDATE SET
      size = excluded.size,
      mtime_ms = excluded.mtime_ms,
      ctime_ms = excluded.ctime_ms,
      quick_hash = excluded.quick_hash,
      sha256 = CASE
        WHEN excluded.sha256 IS NOT NULL THEN excluded.sha256
        WHEN file_fingerprints.size = excluded.size
          AND abs(file_fingerprints.mtime_ms - excluded.mtime_ms) <= 1
          AND abs(file_fingerprints.ctime_ms - excluded.ctime_ms) <= 1
        THEN file_fingerprints.sha256
        ELSE NULL
      END`)
    .run(entry.realPath, entry.size, entry.mtimeMs, entry.ctimeMs, entry.quickHash, entry.sha256 ?? null);
}

/** Check local SQLite caches (`file_fingerprints`, `folder_video_meta`, and `media`) for an already-verified SHA-256. */
function readKnownLocalSha256(
  ctx: Ctx,
  realPath: string,
  info: FileStamp,
  originalPath?: string,
): string | undefined {
  const cached = readCachedFingerprint(ctx, realPath, info);
  if (cached?.sha256) return cached.sha256;

  if (hasFolderMetaTable(ctx)) {
    const folderRow = ctx.db.prepare("SELECT * FROM folder_video_meta WHERE path = ?").get(realPath) as
      { size: number; mtime_ms: number; hash: string | null } | undefined;
    const hash = folderRow && verifiedFolderHash(folderRow, info);
    if (hash) return hash;
  }

  // Check if this exact local file is already a fingerprinted linked asset in any local project.
  const pathsToCheck = originalPath && originalPath !== realPath ? [realPath, originalPath] : [realPath];
  for (const p of pathsToCheck) {
    const mediaRow = ctx.db.prepare(
      "SELECT json FROM media WHERE json_extract(json, '$.storage') = 'linked' AND json_extract(json, '$.path') = ? LIMIT 1",
    ).get(p) as { json: string } | undefined;
    if (!mediaRow) continue;
    try {
      const hash = verifiedAssetHash(JSON.parse(mediaRow.json), info);
      if (hash) return hash;
    } catch { /* ignore malformed row */ }
  }
  return undefined;
}

/** Inspect a local file without computing a full SHA-256 until a peer needs it. */
export async function inspectLocalFile(
  ctx: Ctx,
  filePath: string,
  opts: { knownSha256?: string; signal?: AbortSignal } = {},
): Promise<LocalFileInspection> {
  opts.signal?.throwIfAborted();
  const realPath = await realpath(filePath);
  const info = await stat(realPath);
  if (!info.isFile()) throw new Error("Expected a regular file.");
  const stamp = { size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs };
  const cached = readCachedFingerprint(ctx, realPath, stamp);
  const quickHash = cached ? cached.quickHash : (await quickFingerprint(realPath, opts.signal)).quickHash;
  const sha256 = (opts.knownSha256 && isValidSha256(opts.knownSha256) ? opts.knownSha256 : undefined)
    ?? cached?.sha256
    ?? readKnownLocalSha256(ctx, realPath, stamp, filePath);
  writeCachedFingerprint(ctx, { realPath, ...stamp, quickHash, sha256 });
  return { realPath, ...stamp, quickHash, ...(sha256 && { sha256 }) };
}

interface HashOptions {
  signal?: AbortSignal;
  beforeChunk?: () => Promise<void>;
}

/** Senders and receivers must verify the same file was read in full before caching its digest. */
async function hashUnchangedFile(expected: FingerprintSource, opts: HashOptions): Promise<string> {
  const hash = createHash("sha256");
  let bytesRead = 0;
  const stream = createReadStream(expected.realPath, { highWaterMark: 1024 * 1024, signal: opts.signal });
  try {
    for await (const chunk of stream) {
      if (opts.beforeChunk) await opts.beforeChunk();
      opts.signal?.throwIfAborted();
      const buf = chunk as Buffer;
      bytesRead += buf.byteLength;
      if (bytesRead > expected.size) throw fileChangedError();
      hash.update(buf);
    }
  } finally {
    stream.destroy();
  }
  if (bytesRead !== expected.size) throw fileChangedError();
  const after = await stat(expected.realPath);
  if (!after.isFile() || !sameTransferStamp(after, expected)) throw fileChangedError();
  return hash.digest("hex");
}

/** Stream-hash a local file to SHA-256, pausing/aborting cleanly, verifying no mid-read mutation, and caching the result. */
export async function computeLocalSha256(
  ctx: Ctx,
  filePath: string,
  expected: QuickFingerprint,
  opts: HashOptions = {},
): Promise<string> {
  const known = readKnownLocalSha256(ctx, expected.realPath, expected, filePath);
  if (known) {
    const current = await stat(expected.realPath);
    if (!sameTransferStamp(current, expected)) throw fileChangedError();
    writeCachedFingerprint(ctx, { ...expected, sha256: known });
    return known;
  }

  const sha256 = await hashUnchangedFile(expected, opts);
  writeCachedFingerprint(ctx, { ...expected, sha256 });
  return sha256;
}

function waitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      value => { signal.removeEventListener("abort", onAbort); resolve(value); },
      err => { signal.removeEventListener("abort", onAbort); reject(err); },
    );
  });
}

function warmKey(c: FingerprintSource): string {
  return `${c.realPath}\0${c.size}\0${c.mtimeMs}\0${c.ctimeMs}`;
}

async function hashCandidateNow(ctx: Ctx, c: FingerprintSource, quickHash: string, signal?: AbortSignal): Promise<string | undefined> {
  let sha256: string;
  try {
    sha256 = await hashUnchangedFile(c, { signal });
  } catch (error) {
    // A missing or changing candidate is a miss. Cancellation still ends the search.
    if (signal?.aborted) throw error;
    return undefined;
  }
  writeCachedFingerprint(ctx, { ...c, quickHash, sha256 });
  return sha256;
}

/** Kick off bounded background SHA-256 warming for a `(size, quickHash)` candidate while the sender hashes in parallel. */
function warmCandidateSha256(ctx: Ctx, c: FingerprintSource, quickHash: string) {
  if (ctx.shutdown.aborted) return;
  if (c.knownSha256) return;
  if (readCachedFingerprint(ctx, c.realPath, c)?.sha256) return;
  let jobs = warming.get(ctx);
  if (!jobs) warming.set(ctx, jobs = new Map());
  const key = warmKey(c);
  if (jobs.has(key) || jobs.size >= MAX_WARM_CONCURRENCY) return;
  const signal = AbortSignal.any([ctx.shutdown, AbortSignal.timeout(WARM_TIMEOUT_MS)]);
  const job = hashCandidateNow(ctx, c, quickHash, signal)
    .catch(() => undefined)
    .finally(() => jobs.delete(key));
  jobs.set(key, job);
}

async function resolveCandidateQuickHash(ctx: Ctx, c: FingerprintSource, signal?: AbortSignal): Promise<string | undefined> {
  const cached = readCachedFingerprint(ctx, c.realPath, c);
  if (cached) return cached.quickHash;
  try {
    const fp = await quickFingerprint(c.realPath, signal);
    if (!sameTransferStamp(fp, c)) return undefined;
    writeCachedFingerprint(ctx, { ...fp, sha256: c.knownSha256 });
    return fp.quickHash;
  } catch (error) {
    if (signal?.aborted) throw error;
    return undefined;
  }
}

async function resolveCandidateSha256(
  ctx: Ctx,
  c: FingerprintSource,
  quickHash: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const cached = readCachedFingerprint(ctx, c.realPath, c);
  if (cached?.sha256) return cached.sha256;
  if (c.knownSha256) {
    const current = await stat(c.realPath).catch(() => null);
    if (!current?.isFile() || !sameTransferStamp(current, c)) return undefined;
    writeCachedFingerprint(ctx, { ...c, quickHash, sha256: c.knownSha256 });
    return c.knownSha256;
  }

  const inFlight = warming.get(ctx)?.get(warmKey(c));
  if (inFlight) {
    const warmed = await waitWithAbort(inFlight, signal);
    if (warmed) {
      const current = await stat(c.realPath).catch(() => null);
      if (current?.isFile() && sameTransferStamp(current, c)) return warmed;
    }
  }

  return hashCandidateNow(ctx, c, quickHash, signal);
}

/** A quick match justifies hashing in parallel with the sender. Only a full match can skip a transfer. */
export async function matchFileFingerprint(
  ctx: Ctx,
  candidate: FingerprintSource,
  query: { size: number; quickHash: string; sha256?: string },
  signal?: AbortSignal,
): Promise<{ status: "need_hash" } | { status: "matched"; sha256: string } | undefined> {
  if (candidate.size !== query.size) return;
  if (query.sha256 && candidate.knownSha256 && candidate.knownSha256 !== query.sha256) return;
  const quickHash = await resolveCandidateQuickHash(ctx, candidate, signal);
  if (quickHash !== query.quickHash) return;

  if (!query.sha256) {
    warmCandidateSha256(ctx, candidate, quickHash);
    return { status: "need_hash" };
  }
  const sha256 = await resolveCandidateSha256(ctx, candidate, quickHash, signal);
  if (sha256 !== query.sha256) return;
  // Re-check even a cached or background result just before reporting a match.
  const latest = await stat(candidate.realPath).catch(() => null);
  if (latest?.isFile() && sameTransferStamp(latest, candidate)) return { status: "matched", sha256 };
}
