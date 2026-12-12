import { createHash, randomUUID, type Hash } from "node:crypto";
import type { Stats } from "node:fs";
import { link, lstat, mkdir, open, rename, rm, truncate, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { z } from "zod/v3";
import { localUser } from "../auth.js";
import { now } from "../db.js";
import { ensureColumn } from "../dbMigrations.js";
import { badRequest, conflict, forbidden, HttpError, notFound } from "../errors.js";
import { assertDiskSpace, isOutOfDiskError, outOfDiskError } from "../services/diskSpace.js";
import { ingestMedia } from "../services/ingest.js";
import { importTranscriptionPolicy, queuedImportConsent } from "../transcribe/index.js";
import { Id } from "./files.js";
import type { DeviceLinks } from "./links.js";
import { askedFrom, peerJson } from "./origin.js";
import { readBoundedJson } from "./transport.js";

/** Partial uploads from linked computers stay resumable for a week unless cancelled, completed, or unlinked. */
export const INCOMING_SEND_STALE_MS = 7 * 24 * 60 * 60 * 1000;
export const RESUME_CHECK_BYTES = 64 * 1024;

const SWEEP_INTERVAL_MS = 15 * 60 * 1000;
const MAX_STAGED_INCOMING = 64;
const MAX_CHUNK_BYTES = 32 * 1024 * 1024;
const ImportId = z.string().uuid();
const Sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const OpenBody = z.object({
  projectId: Id,
  name: z.string().min(1).max(1024),
  size: z.number().int().nonnegative().safe(),
  headHash: Sha256,
  reset: z.boolean().optional(),
});
const CompleteBody = z.object({ projectId: Id.optional() });

interface IncomingSendRow {
  id: string;
  peer: string;
  project_id: string;
  name: string;
  size: number;
  head_hash: string;
  cloud_consent: string | null;
  received: number;
  updated: number;
}

interface ActiveOp {
  peer: string;
  kind: "write" | "complete" | "delete";
  controller: AbortController;
  done: Promise<void>;
}

/** SHA-256 of `[start, start + length)` in a regular file, used to verify resume continuity without rereading the whole file. */
export async function hashFileSlice(filePath: string, start: number, length: number, signal?: AbortSignal, check?: (info: Stats) => void): Promise<string> {
  if (length <= 0) return createHash("sha256").digest("hex");
  const handle = await open(filePath, "r");
  try {
    check?.(await handle.stat());
    const buf = Buffer.allocUnsafe(length);
    let pos = 0;
    while (pos < length) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(buf, pos, length - pos, start + pos);
      if (bytesRead === 0) throw new Error("Unexpected end of file while verifying transfer.");
      pos += bytesRead;
    }
    check?.(await handle.stat());
    return createHash("sha256").update(buf).digest("hex");
  } finally {
    await handle.close();
  }
}

async function hashFullFile(filePath: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash("sha256");
  const handle = await open(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let pos = 0;
    for (;;) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(buf, 0, buf.byteLength, pos);
      if (bytesRead === 0) break;
      hash.update(buf.subarray(0, bytesRead));
      pos += bytesRead;
    }
    return hash.digest("hex");
  } finally {
    await handle.close();
  }
}

/**
 * Staged resumable file uploads arriving from the editor's other computers (`/send/:importId/...`).
 * Partial bytes stay on disk across restarts, pauses, and dropped connections until the file finishes,
 * is cancelled by the sender, the peer is unlinked, its project is removed, or it goes untouched for a week.
 */
export class IncomingSends {
  private active = new Map<string, ActiveOp>();
  /** Running full-file SHA-256 for uninterrupted transfers starting at byte 0, avoiding a second disk read on finish. */
  private runningHashes = new Map<string, { offset: number; hash: Hash }>();

  constructor(private links: DeviceLinks) {
    const { db, shutdown } = links.ctx;
    db.exec(`CREATE TABLE IF NOT EXISTS linked_incoming_sends (
      id TEXT PRIMARY KEY,
      peer TEXT NOT NULL,
      project_id TEXT NOT NULL,
      name TEXT NOT NULL,
      size INTEGER NOT NULL,
      head_hash TEXT NOT NULL,
      received INTEGER NOT NULL,
      updated INTEGER NOT NULL
    )`);
    ensureColumn(db, "linked_incoming_sends", "cloud_consent", "ALTER TABLE linked_incoming_sends ADD COLUMN cloud_consent TEXT;");
    const initial = setTimeout(() => { void this.sweepStale().catch(() => {}); }, 30_000);
    initial.unref();
    const timer = setInterval(() => { void this.sweepStale().catch(() => {}); }, SWEEP_INTERVAL_MS);
    timer.unref();
    shutdown.addEventListener("abort", () => {
      clearTimeout(initial);
      clearInterval(timer);
      for (const op of this.active.values()) op.controller.abort();
      this.runningHashes.clear();
    }, { once: true });
  }

  private get ctx() { return this.links.ctx; }
  private checkSpace(remaining: number) {
    return assertDiskSpace(this.ctx.paths.root, remaining + 32 * 1024 * 1024, "receive this file", this.ctx.options.env);
  }
  private get db() { return this.links.ctx.db; }
  private dir() { return join(this.ctx.paths.root, "device-sends"); }
  partPath(id: string) { return join(this.dir(), `${ImportId.parse(id)}.part`); }

  private row(id: string): IncomingSendRow | undefined {
    return this.db.prepare("SELECT * FROM linked_incoming_sends WHERE id=?").get(id) as IncomingSendRow | undefined;
  }

  private async drop(id: string) {
    this.runningHashes.delete(id);
    await rm(this.partPath(id), { force: true }).catch(() => {});
    try { this.db.prepare("DELETE FROM linked_incoming_sends WHERE id=?").run(id); } catch { /* DB closed during shutdown. */ }
  }

  /** Remove all staged uploads belonging to a computer that was unlinked or removed. */
  async dropForPeer(peerId: string) {
    for (const [id, op] of this.active) {
      if (op.peer !== peerId) continue;
      op.controller.abort();
      await op.done.catch(() => {});
      void id;
    }
    let rows: { id: string }[];
    try {
      rows = this.db.prepare("SELECT id FROM linked_incoming_sends WHERE peer=?").all(peerId) as { id: string }[];
    } catch { return; }
    for (const { id } of rows) await this.drop(id);
  }

  /** Remove all staged uploads when this computer signs out of linked computers. */
  async dropAll() {
    for (const op of [...this.active.values()]) {
      op.controller.abort();
      await op.done.catch(() => {});
    }
    let rows: { id: string }[];
    try {
      rows = this.db.prepare("SELECT id FROM linked_incoming_sends").all() as { id: string }[];
    } catch { return; }
    for (const { id } of rows) await this.drop(id);
  }

  /** Sweep staged uploads whose project is gone, already imported, or untouched past the retention window. */
  async sweepStale(nowMs = Date.now()): Promise<number> {
    if (this.ctx.shutdown.aborted) return 0;
    const rows = this.db.prepare("SELECT id, project_id, updated FROM linked_incoming_sends").all() as
      Array<{ id: string; project_id: string; updated: number }>;
    let removed = 0;
    for (const row of rows) {
      if (this.active.has(row.id)) continue;
      const projectGone = !this.ctx.repos.projects.header(row.project_id);
      const alreadyImported = !projectGone && !!this.ctx.repos.projects.importedMedia(row.project_id, row.id);
      const expired = nowMs - row.updated >= INCOMING_SEND_STALE_MS;
      if (projectGone || alreadyImported || expired) {
        await this.drop(row.id);
        removed++;
      }
    }
    return removed;
  }

  /**
   * Serialize work per `importId`. A reconnect from the same peer aborts any stale in-flight chunk writer
   * immediately so a dead socket never blocks resuming, while an in-flight `complete` is awaited unless cancelled/reset.
   */
  private async withLock<T>(
    id: string,
    peer: string,
    kind: ActiveOp["kind"],
    reqSignal: AbortSignal,
    abortComplete: boolean,
    run: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const waitSignal = AbortSignal.any([this.ctx.shutdown, reqSignal]);
    while (this.active.has(id)) {
      const current = this.active.get(id)!;
      if (current.peer !== peer) throw forbidden("That transfer belongs to another computer.");
      if (current.kind === "write" || (current.kind === "complete" && abortComplete)) {
        current.controller.abort();
      }
      await new Promise<void>((resolve, reject) => {
        if (waitSignal.aborted) { reject(waitSignal.reason); return; }
        const onAbort = () => reject(waitSignal.reason);
        waitSignal.addEventListener("abort", onAbort, { once: true });
        current.done.finally(() => {
          waitSignal.removeEventListener("abort", onAbort);
          resolve();
        });
      });
    }
    waitSignal.throwIfAborted();
    const controller = new AbortController();
    let release!: () => void;
    const done = new Promise<void>(resolve => { release = resolve; });
    const entry: ActiveOp = { peer, kind, controller, done };
    this.active.set(id, entry);
    const signal = AbortSignal.any([this.ctx.shutdown, reqSignal, controller.signal]);
    try {
      return await run(signal);
    } finally {
      if (this.active.get(id) === entry) this.active.delete(id);
      release();
    }
  }

  async receive(peer: string, url: URL, req: Request): Promise<Response> {
    const parts = url.pathname.split("/");
    // Expected: /send/:id (DELETE) or /send/:id/{open|chunk|complete}
    if (parts.length < 3 || parts.length > 4) throw notFound("Transfer");
    const id = ImportId.parse(parts[2]);
    const action = parts[3];

    if (parts.length === 3 && req.method === "DELETE") {
      return this.withLock(id, peer, "delete", req.signal, true, async () => {
        const existing = this.row(id);
        if (existing && existing.peer !== peer) throw forbidden("That transfer belongs to another computer.");
        await this.drop(id);
        return Response.json({ ok: true });
      });
    }

    if (action === "open" && req.method === "POST") {
      const consent = queuedImportConsent(this.ctx);
      const body = OpenBody.parse(await readBoundedJson(req, 64 * 1024));
      const cleanName = basename(body.name).trim() || "upload";
      return this.withLock(id, peer, "write", req.signal, !!body.reset, async (signal) => {
        const project = this.ctx.repos.projects.header(body.projectId);
        if (!project) {
          await this.drop(id);
          throw notFound("project");
        }
        const imported = this.ctx.repos.projects.importedMedia(project.id, id);
        if (imported) {
          await this.drop(id);
          return peerJson({ done: true, media: imported });
        }
        const existing = this.row(id);
        if (existing && existing.peer !== peer) throw forbidden("That transfer belongs to another computer.");
        const file = this.partPath(id);
        const matches = !body.reset && existing && existing.project_id === project.id &&
          existing.size === body.size && existing.head_hash === body.headHash;
        if (matches) {
          const info = await lstat(file).catch(() => null);
          if (info?.isFile() && !info.isSymbolicLink() && info.size >= existing.received) {
            if (info.size > existing.received) await truncate(file, existing.received);
            const remaining = Math.max(0, body.size - existing.received);
            if (remaining > 0) {
              await this.checkSpace(remaining);
            }
            this.db.prepare("UPDATE linked_incoming_sends SET name=?, updated=? WHERE id=?").run(cleanName, Date.now(), id);
            if (existing.received === 0) {
              this.runningHashes.set(id, { offset: 0, hash: createHash("sha256") });
              return Response.json({ done: false, offset: 0 });
            }
            const tailLen = Math.min(existing.received, RESUME_CHECK_BYTES);
            const tailHash = await hashFileSlice(file, existing.received - tailLen, tailLen, signal);
            return Response.json({ done: false, offset: existing.received, tailHash });
          }
        }
        if (existing) await this.drop(id);
        let stagedCount = (this.db.prepare("SELECT COUNT(*) AS n FROM linked_incoming_sends").get() as { n: number }).n;
        if (stagedCount >= MAX_STAGED_INCOMING) {
          await this.sweepStale();
          stagedCount = (this.db.prepare("SELECT COUNT(*) AS n FROM linked_incoming_sends").get() as { n: number }).n;
          if (stagedCount >= MAX_STAGED_INCOMING) {
            throw conflict("send_busy", "Too many file transfers are already in progress.");
          }
        }
        if (body.size > 0) {
          await this.checkSpace(body.size);
        }
        await mkdir(this.dir(), { recursive: true, mode: 0o700 });
        try {
          await writeFile(file, new Uint8Array(0), { mode: 0o600 });
          this.db.prepare(`INSERT INTO linked_incoming_sends(id,peer,project_id,name,size,head_hash,received,updated,cloud_consent)
            VALUES(?,?,?,?,?,?,0,?,?)`).run(id, peer, project.id, cleanName, body.size, body.headHash, Date.now(),
              existing?.project_id === project.id ? existing.cloud_consent : consent);
        } catch (err) {
          await rm(file, { force: true }).catch(() => {});
          if (isOutOfDiskError(err)) throw outOfDiskError("receive this file");
          throw err;
        }
        this.runningHashes.set(id, { offset: 0, hash: createHash("sha256") });
        return Response.json({ done: false, offset: 0 });
      });
    }

    if (action === "chunk" && req.method === "PUT") {
      const rawOffset = url.searchParams.get("offset") ?? "";
      if (!/^\d+$/.test(rawOffset)) throw badRequest("bad_offset", "Invalid chunk offset.");
      const offset = Number(rawOffset);
      if (!Number.isSafeInteger(offset) || offset < 0) throw badRequest("bad_offset", "Invalid chunk offset.");
      const expectedHash = Sha256.parse(url.searchParams.get("hash"));
      const rawLen = req.headers.get("content-length") ?? "";
      if (!/^\d+$/.test(rawLen)) throw badRequest("bad_length", "Chunk requires a valid Content-Length.");
      const contentLength = Number(rawLen);
      if (!Number.isSafeInteger(contentLength) || contentLength <= 0 || contentLength > MAX_CHUNK_BYTES) {
        throw badRequest("bad_length", "Chunk length is out of bounds.");
      }
      if (!req.body) throw badRequest("missing_body", "Missing chunk contents.");

      return this.withLock(id, peer, "write", req.signal, false, async (signal) => {
        const existing = this.row(id);
        if (!existing) throw new HttpError(409, "transfer_missing", "The staged transfer was reset.");
        if (existing.peer !== peer) throw forbidden("That transfer belongs to another computer.");
        if (!this.ctx.repos.projects.header(existing.project_id)) {
          await this.drop(id);
          throw notFound("project");
        }
        if (offset !== existing.received) {
          throw new HttpError(409, "offset_mismatch", "Transfer offset is out of sync.", { offset: existing.received });
        }
        if (offset + contentLength > existing.size) {
          throw badRequest("chunk_overflow", "Chunk extends past the end of the file.");
        }
        const file = this.partPath(id);
        const info = await lstat(file).catch(() => null);
        if (!info?.isFile() || info.isSymbolicLink() || info.size < existing.received) {
          await this.drop(id);
          throw new HttpError(409, "transfer_missing", "The staged transfer was reset.");
        }
        // Space may have gone to another transfer or a render since the last confirmed chunk.
        await this.checkSpace(existing.size - offset);
        const handle = await open(file, "r+");
        const running = this.runningHashes.get(id);
        const trackRunning = running && running.offset === offset ? running : undefined;
        if (running && !trackRunning) this.runningHashes.delete(id);
        const reader = req.body!.getReader();
        const onAbort = () => { void reader.cancel(signal.reason).catch(() => {}); };
        signal.addEventListener("abort", onAbort, { once: true });
        try {
          if (info.size !== existing.received) await handle.truncate(existing.received);
          const chunkHash = createHash("sha256");
          let written = 0;
          for (;;) {
            if (signal.aborted) { onAbort(); signal.throwIfAborted(); }
            const { done, value } = await reader.read();
            signal.throwIfAborted();
            if (done) break;
            if (!value.byteLength) continue;
            if (written + value.byteLength > contentLength) {
              throw badRequest("chunk_overflow", "Chunk body exceeded Content-Length.");
            }
            let pos = 0;
            while (pos < value.byteLength) {
              const res = await handle.write(value, pos, value.byteLength - pos, offset + written + pos);
              pos += res.bytesWritten;
            }
            written += value.byteLength;
            chunkHash.update(value);
            trackRunning?.hash.update(value);
          }
          if (written !== contentLength) {
            throw new HttpError(503, "chunk_incomplete", "Chunk ended before all bytes arrived.");
          }
          if (chunkHash.digest("hex") !== expectedHash) {
            throw new HttpError(503, "chunk_mismatch", "Chunk verification failed and will retry.");
          }
          const nextOffset = offset + written;
          if (trackRunning) trackRunning.offset = nextOffset;
          this.db.prepare("UPDATE linked_incoming_sends SET received=?, updated=? WHERE id=?").run(nextOffset, Date.now(), id);
          return Response.json({ offset: nextOffset });
        } catch (err) {
          this.runningHashes.delete(id);
          // Keep every previously committed chunk intact while discarding any uncommitted tail bytes.
          await handle.truncate(existing.received).catch(() => {});
          if (isOutOfDiskError(err)) throw outOfDiskError("receive this file");
          throw err;
        } finally {
          signal.removeEventListener("abort", onAbort);
          reader.releaseLock();
          await handle.close().catch(() => {});
        }
      });
    }

    if (action === "complete" && req.method === "POST") {
      const body = req.body ? CompleteBody.parse(await readBoundedJson(req, 16 * 1024)) : {};
      return this.withLock(id, peer, "complete", req.signal, false, async (signal) => {
        const existing = this.row(id);
        if (!existing) {
          const already = body.projectId && this.ctx.repos.projects.importedMedia(body.projectId, id);
          if (already) return peerJson({ media: already }, 201);
          throw new HttpError(409, "transfer_missing", "The staged transfer was reset.");
        }
        if (existing.peer !== peer) throw forbidden("That transfer belongs to another computer.");
        const project = this.ctx.repos.projects.header(existing.project_id);
        if (!project) {
          await this.drop(id);
          throw notFound("project");
        }
        const already = this.ctx.repos.projects.importedMedia(project.id, id);
        if (already) {
          await this.drop(id);
          return peerJson({ media: already }, 201);
        }
        if (existing.received !== existing.size) {
          throw new HttpError(409, "offset_mismatch", "The file has not finished transferring.", { offset: existing.received });
        }
        const file = this.partPath(id);
        const info = await lstat(file).catch(() => null);
        if (!info?.isFile() || info.isSymbolicLink() || info.size < existing.size) {
          await this.drop(id);
          throw new HttpError(409, "transfer_missing", "The staged transfer was reset.");
        }
        if (info.size > existing.size) await truncate(file, existing.size);
        let hash: string;
        const running = this.runningHashes.get(id);
        if (running && running.offset === existing.size) {
          hash = running.hash.digest("hex");
          this.runningHashes.delete(id);
        } else {
          this.runningHashes.delete(id);
          hash = await hashFullFile(file, signal);
        }
        signal.throwIfAborted();
        this.ctx.paths.ensureProject(project.id);
        const staged = join(this.ctx.paths.media(project.id), `.${randomUUID()}.part`);
        // Zero-copy hard link keeps the completed staging file intact if the engine restarts mid-ingest.
        let linkedCopy = false;
        try {
          await link(file, staged);
          linkedCopy = true;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === "EPERM" || code === "ENOTSUP" || code === "EXDEV" || code === "ENOSYS") {
            await rename(file, staged);
          } else {
            throw err;
          }
        }
        try {
          const transcription = await importTranscriptionPolicy(this.ctx, existing.cloud_consent);
          const user = localUser(this.ctx);
          const media = await askedFrom(true, () => ingestMedia(
            this.ctx,
            project,
            { type: "upload", path: staged, hash, importId: id },
            {
              name: existing.name,
              transcription,
              saveTransferredVideo: true,
              by: { by: "human", name: user.name, createdAt: now() },
              uploadedBy: user.id,
            },
          ));
          this.ctx.telemetry.record("feature.used", { feature: "media.upload" });
          await this.drop(id);
          return peerJson({ media }, 201);
        } catch (err) {
          await rm(staged, { force: true }).catch(() => {});
          if (!linkedCopy) {
            // Rename fallback consumed `file`; drop the stale row so a retry starts cleanly.
            await this.drop(id);
          } else if (err instanceof HttpError && err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429) {
            // Permanent client/media error (e.g. unreadable file): don't retain the staged copy.
            await this.drop(id);
          }
          if (isOutOfDiskError(err)) throw outOfDiskError("receive this file");
          throw err;
        }
      });
    }

    throw notFound("Transfer");
  }
}
