import { createHash, randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import type { Stats } from "node:fs";
import { open } from "node:fs/promises";
import { basename, isAbsolute } from "node:path";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import type { FileSend, FileSendItem, FileSendPhase } from "@scarlet/shared";
import { engineIsAlive } from "../context.js";
import { badRequest, conflict, forbidden, HttpError, notFound } from "../errors.js";
import { resolveFolderVideo, selectedFolderVideo } from "../services/videoFolders.js";
import type { Announced } from "./arrivals.js";
import { Id } from "./files.js";
import { hashFileSlice, RESUME_CHECK_BYTES } from "./incomingSends.js";
import { type DeviceLinks, jsonRequest } from "./links.js";
import { tryReuseRemoteMedia } from "./mediaReuse.js";
import { DeviceId, readReply } from "./transport.js";
import { transferCheck, type TransferApproval } from "./transferAccess.js";
import { requestedVideo, type RequestedVideo } from "./videoRequests.js";

const RETRY_MS = 5_000;
const STALL_MS = 8_000;
const MIN_CHUNK_BYTES = 1 * 1024 * 1024;
const MAX_CHUNK_BYTES = 8 * 1024 * 1024;
const TARGET_CHUNK_MS = 1_500;
const STREAM_SLICE_BYTES = 64 * 1024;
const PAUSE_REASON = Symbol("paused");
export const isLink = (source: string) => /^https?:\/\//i.test(source);
const itemName = ({ source, name }: Item) => name ?? (isLink(source) ? source : basename(source));

async function regularFile(file: string) {
  if (!isAbsolute(file)) throw badRequest("file_path", "Choose a file on this device.");
  // Opened, not only looked at: a file macOS keeps from Scarlet can be listed but not read.
  const handle = await open(file).catch(() => { throw badRequest("file_path", `“${basename(file)}” can’t be read on this computer.`); });
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw badRequest("file_path", "Choose a regular file.");
    return info;
  } finally { await handle.close(); }
}

/** Still being written, as a recording or a copy that hasn't finished is: sending it again now would fail the same way. */
const fileChanged = () => conflict("file_changed", "The file changed while it was being sent. Try again once it has finished saving.");

/** A file on this computer as the upload another computer's engine takes, read only as fast as it is sent. */
export async function fileUpload(file: string, { name = basename(file), signal, onChunk, onDone, check }: {
  check?(info?: Stats): void;
  name?: string; signal?: AbortSignal; onChunk?(bytes: number, size: number): void | Promise<void>; onDone?(): void;
} = {}): Promise<RequestInit> {
  const info = await regularFile(file);
  check?.(info);
  const { size } = info;
  const boundary = "Scarlet-" + randomUUID();
  const start = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name.replace(/["\r\n]/g, "_")}"\r\nContent-Type: application/octet-stream\r\n\r\n`);
  const end = Buffer.from(`\r\n--${boundary}--\r\n`);
  const body = Readable.toWeb(Readable.from((async function* () {
    yield start;
    let read = 0;
    const handle = await open(file, "r");
    try {
      check?.(await handle.stat());
      for await (const chunk of handle.createReadStream({ signal, autoClose: false })) {
        read += chunk.length;
        // More than promised would spill past the upload into what the other computer reads next.
        if (read > size) throw fileChanged();
        await onChunk?.(chunk.length, size);
        check?.(await handle.stat());
        yield chunk;
      }
    } finally { await handle.close(); }
    // Fewer bytes than promised would leave the other computer waiting for the rest.
    if (read !== size) throw fileChanged();
    check?.();
    yield end;
    onDone?.();
  })())) as ReadableStream<Uint8Array>;
  return { method: "POST", body, signal, headers: { "content-type": "multipart/form-data; boundary=" + boundary,
    "content-length": String(start.length + size + end.length) } };
}

interface Item {
  source: string;
  approval?: TransferApproval | "editor";
  /** Only for videos requested by the destination. A managed file's disk name isn't the editor's filename. */
  video?: RequestedVideo;
  /** A verified project copy can stand in for this exact shared transfer. */
  folderHash?: string;
  name?: string;
  importId: string;
  size: number;
  /** Modification time captured when the send began, so changes across pauses or restarts are caught. */
  mtimeMs?: number;
  /** SHA-256 of the opening 64 KiB, binding partial uploads on the destination to this file version. */
  headHash?: string;
  /** Bytes confirmed written on the destination computer (persisted across restarts). */
  sent?: number;
  done?: boolean;
  reused?: boolean;
  error?: string;
  errorCode?: string;
}
interface Saved { id: string; projectId: string; destination: string; paused: boolean; items: Item[] }
interface Job extends Saved {
  /** The other computer knows these are coming, so a request there waits for them. */
  announced: boolean;
  /** True once the destination peer replied that it does not support `/media/reuse`. */
  reuseUnsupported?: boolean;
  controller: AbortController;
  attempt?: AbortController;
  resumable: boolean;
  bell: EventEmitter;
  running: boolean;
  waiting: boolean;
  at: number;
  phase: Exclude<FileSendPhase, "stalled">;
  /** Bytes of the active file sent so far (committed bytes plus the chunk currently on the wire). */
  current: number;
  rate?: number;
  lastChunkAt: number;
  retries: number;
  sample: { at: number; bytes: number };
}

/**
 * Files chosen here for a project on another of the editor's computers. The engine sends them in verified chunks,
 * so they carry on while the window goes elsewhere and continue from the last confirmed byte after Scarlet restarts
 * on either computer, after a pause, or after the network drops. Older peers fall back cleanly to whole-file uploads.
 */
export class FileSends {
  private jobs = new Map<string, Job>();
  constructor(private links: DeviceLinks) {
    const { db, shutdown } = links.ctx;
    db.exec(`CREATE TABLE IF NOT EXISTS linked_sends (id TEXT PRIMARY KEY, job TEXT NOT NULL, worker INTEGER);
      CREATE TABLE IF NOT EXISTS linked_send_discards (id TEXT PRIMARY KEY, peer TEXT NOT NULL)`);
    if (links.ctx.inheritedEnginePid) {
      db.prepare("UPDATE linked_sends SET worker=NULL WHERE worker=?").run(process.pid);
    }
    const timer = setInterval(() => this.recover(), 15_000);
    timer.unref();
    shutdown.addEventListener("abort", () => {
      clearInterval(timer);
      for (const job of this.jobs.values()) job.controller.abort();
      // The next engine takes them up at once.
      db.prepare("UPDATE linked_sends SET worker=NULL WHERE worker=?").run(process.pid);
    }, { once: true });
    if (links.enabled()) this.recover();
  }
  private get db() { return this.links.ctx.db; }

  requestedBy(id: string, peer: string) {
    const job = this.jobs.get(id);
    return job?.destination === peer && !!job.items[0]?.video;
  }

  list(requestedBy?: string): FileSend[] {
    const now = Date.now();
    return [...this.jobs.values()].filter(job => !requestedBy || this.requestedBy(job.id, requestedBy)).map(job => {
      const { id, projectId, destination, items } = job;
      const item = items[job.at] ?? items.at(-1)!;
      const state = job.paused ? "paused" : !job.running ? "failed" : job.waiting ? "waiting" : "sending";
      const stalled = state === "sending" && job.phase === "sending" && job.current < item.size &&
        job.lastChunkAt > 0 && now - job.lastChunkAt >= STALL_MS;
      const phase: FileSendPhase | undefined = state === "sending" ? (stalled ? "stalled" : job.phase) : undefined;
      const routeInfo = this.links.peerRoute(destination);
      const fileItems: FileSendItem[] = items.map((entry, idx) => {
        const name = itemName(entry);
        const sent = entry.done ? entry.size : idx === job.at ? job.current : (entry.sent ?? 0);
        const itemState: FileSendItem["state"] =
          entry.done ? "done"
          : entry.error ? "failed"
          : idx > job.at ? "queued"
          : state === "paused" ? "paused"
          : state === "waiting" ? "waiting"
          : state === "failed" ? "failed"
          : phase === "finishing" ? "finishing"
          : phase === "downloading" ? "downloading"
          : "sending";
        return {
          name,
          size: entry.size,
          sent,
          state: itemState,
          ...(entry.reused && { reused: true }),
          // A local filesystem or decoder error can include paths. Only send a safe description back over the link.
          ...(entry.error && { error: !requestedBy ? entry.error : entry.errorCode === "insufficient_space"
            ? "Free up space on this computer and try again." : "Couldn't copy this video. Check the original and try again." }),
        };
      });
      const reused = items.filter(i => i.done && i.reused);
      const failed = fileItems.filter(i => i.error);
      const reusedFiles = reused.length;
      const reusedBytes = reused.reduce((sum, i) => sum + i.size, 0);
      return {
        id, projectId, destination, state,
        ...(phase && { phase }),
        name: itemName(item),
        file: Math.min(job.at + 1, items.length),
        files: items.length,
        sent: items.reduce((sum, i, idx) => sum + (i.done ? i.size : idx === job.at ? job.current : (i.sent ?? 0)), 0),
        total: items.reduce((sum, i) => sum + i.size, 0),
        ...(state === "sending" && phase === "sending" && job.rate && { rate: job.rate }),
        ...(routeInfo && { route: routeInfo.route, ...(routeInfo.relay && { relay: routeInfo.relay }) }),
        items: fileItems,
        ...(reusedFiles > 0 && { reusedFiles, reusedBytes }),
        ...(job.retries > 0 && { retries: job.retries }),
        ...(failed.length && { error: failed.map(i => `${i.name}: ${i.error}`).join(" · ") }),
      };
    });
  }

  /** The local file on this computer for one item in an active send, or undefined for links or unknown sends. */
  itemSource(id: string, index: number): string | undefined {
    const job = this.jobs.get(id);
    if (!job || !Number.isInteger(index) || index < 0 || index >= job.items.length) return undefined;
    const { source, approval, video } = job.items[index]!;
    // Tool approvals cover transfer only. The native decoder would reopen a path outside the verified stream.
    return (approval === "editor" || video) && !isLink(source) ? source : undefined;
  }

  async start(destination: string, projectId: string, sources: string[], approvals: "editor" | Map<string, TransferApproval>) {
    Id.parse(projectId); DeviceId.parse(destination);
    if (!this.links.peers().some(p => p.id === destination)) throw notFound("Linked computer");
    const items = await Promise.all(sources.map(async (source): Promise<Item> => {
      if (isLink(source)) return { source, importId: randomUUID(), size: 0 };
      const approval = approvals === "editor" ? "editor" : approvals.get(source);
      if (!approval) throw forbidden("Transfer not approved.");
      const info = await regularFile(source);
      if (approval !== "editor") transferCheck(this.links.ctx, destination, projectId, source, approval)(info);
      return { source, approval, importId: randomUUID(), size: info.size, mtimeMs: info.mtimeMs, sent: 0 };
    }));
    await this.queue(destination, projectId, items);
    return { sends: this.list() };
  }

  async sendRequested(peer: string, projectId: string, videos: RequestedVideo[], signal: AbortSignal) {
    const items: Item[] = [];
    // A large library selection must not open thousands of file handles or start concurrent folder rescans.
    for (const video of videos) {
      signal.throwIfAborted();
      if (video.source === "folder") {
        // Only validate the shared selection here. Hashing a large duplicate can
        // outlast the peer's 20-second setup request, so do that in the queued send.
        const selected = await selectedFolderVideo(this.links.ctx, video.id, signal);
        if (!selected) throw notFound("Video on the other computer");
        items.push({ source: selected.path, video, name: selected.name, importId: video.importId,
          size: selected.size, mtimeMs: selected.mtimeMs, sent: 0,
          ...(selected.isDefaultFolder && selected.hash && { folderHash: selected.hash }) });
        continue;
      }
      const { path, name } = await requestedVideo(this.links.ctx, video, signal);
      const info = await regularFile(path);
      items.push({ source: path, video, name, importId: video.importId, size: info.size, mtimeMs: info.mtimeMs, sent: 0 });
    }
    // A reply can get lost after queuing. Do not open a second writer for the same import on a retry.
    const rows = this.db.prepare(`SELECT json_extract(i.value,'$.importId') AS id FROM linked_sends s, json_each(s.job,'$.items') i
      WHERE json_extract(s.job,'$.destination')=? AND json_extract(s.job,'$.projectId')=?`).all(peer, projectId) as { id: string }[];
    const queued = new Set(rows.map(r => r.id));
    const pending = items.filter(item => !queued.has(item.importId));
    signal.throwIfAborted();
    if (pending.length) await this.queue(peer, projectId, pending);
    return { sends: this.list(peer).filter(send => send.projectId === projectId) };
  }

  private async queue(destination: string, projectId: string, items: Item[]) {
    const saved: Saved = { id: randomUUID(), projectId, destination, paused: false, items };
    this.db.prepare("INSERT INTO linked_sends(id,job,worker) VALUES(?,?,?)").run(saved.id, JSON.stringify(saved), process.pid);
    // Told before the project opens there, so a request sent at once waits for them.
    const announced = await this.announce(saved);
    // Trash can cancel a queued send before the other computer replies.
    if (!this.links.ctx.shutdown.aborted && this.db.prepare("SELECT 1 FROM linked_sends WHERE id=? AND worker=?").get(saved.id, process.pid)) {
      this.adopt(saved, announced);
    }
  }

  /** What is still on its way to a project on `peer`, which asks: any engine's here, one that starts again included. */
  goingTo(peer: string) {
    return (this.db.prepare("SELECT job FROM linked_sends").all() as { job: string }[]).flatMap(row => {
      const saved = JSON.parse(row.job) as Saved;
      const job = this.jobs.get(saved.id);
      const items = job?.items ?? saved.items;
      if (saved.destination !== peer || (job && !job.running) || !items.some(i => !i.done && !i.error)) return [];
      const sent = job
        ? items.reduce((sum, i, idx) => sum + (i.done ? i.size : idx === job.at ? job.current : (i.sent ?? 0)), 0)
        : items.reduce((sum, i) => sum + (i.done ? i.size : (i.sent ?? 0)), 0);
      return [{ id: saved.id, sent, total: items.reduce((sum, i) => sum + i.size, 0) }];
    });
  }

  private async announce({ id, projectId, destination, items }: Saved): Promise<boolean> {
    const body: Announced = { id, projectId, ...(items[0]?.video && { matchFormat: true }), total: items.reduce((sum, i) => sum + i.size, 0), imports: items.map(i => i.importId) };
    try {
      const reply = await this.links.request(destination, "/files-on-the-way", { ...jsonRequest(body), signal: AbortSignal.timeout(5_000) }, { skipOfflineMark: true });
      await reply.body?.cancel();
      // An older Scarlet there answers that it doesn't know this, and takes the files as before.
      return true;
    } catch { return false; }
  }

  pause(id: string, paused: boolean) {
    const job = this.jobs.get(id);
    if (!job) throw notFound("Transfer");
    const wasPaused = job.paused;
    job.paused = paused;
    job.rate = undefined;
    const now = Date.now();
    job.sample = { at: now, bytes: 0 };
    job.lastChunkAt = now;
    if (paused && job.resumable) {
      // Stop the in-flight chunk cleanly so no idle socket is held open; committed bytes stay on the destination.
      job.attempt?.abort(PAUSE_REASON);
      const active = job.items[job.at];
      if (active && !active.done) job.current = active.sent ?? 0;
    }
    this.save(job);
    if (!paused) {
      job.retries = 0;
      job.bell.emit("resume");
      // Resume can reveal a failure that occurred while paused. Only Retry may accept the changed file.
      if (!job.running && !wasPaused) void this.run(job, true);
    }
    return { sends: this.list() };
  }

  /** Stop sending. Files that arrived stay in the project, and any unfinished staged copy is deleted there. */
  cancel(id: string) {
    this.stop(id);
    return { sends: this.list() };
  }

  /** Include paused sends and those still waiting for the destination to acknowledge them. */
  cancelProject(destination: string, projectId: string) {
    const rows = this.db.prepare(`SELECT id FROM linked_sends
      WHERE json_extract(job,'$.destination')=? AND json_extract(job,'$.projectId')=?`).all(destination, projectId) as { id: string }[];
    for (const { id } of rows) this.stop(id);
  }

  private stop(id: string) {
    const job = this.jobs.get(id);
    const row = !job ? this.db.prepare("SELECT job FROM linked_sends WHERE id=?").get(id) as { job: string } | undefined : undefined;
    const saved: Saved | undefined = job ?? (row ? JSON.parse(row.job) as Saved : undefined);
    job?.controller.abort();
    this.forget(id);
    if (saved) {
      for (const item of saved.items) {
        if (!item.done && !isLink(item.source)) this.queueDiscard(item.importId, saved.destination);
      }
    }
  }

  /** Immediately wake any transfers waiting on `peerId` when that computer comes back online. */
  wakePeer(peerId: string) {
    for (const job of this.jobs.values()) {
      if (job.destination === peerId && job.waiting && !job.paused) {
        job.bell.emit("wake");
      }
    }
    this.recover();
  }

  private async waitRetry(job: Job, signal: AbortSignal) {
    const wake = new AbortController();
    const onWake = () => wake.abort();
    job.bell.once("wake", onWake);
    try {
      await delay(RETRY_MS, undefined, { signal: AbortSignal.any([signal, wake.signal]), ref: false });
    } catch {
      if (signal.aborted) throw signal.reason;
    } finally {
      job.bell.off("wake", onWake);
    }
  }

  private queueDiscard(importId: string, peer: string) {
    try {
      this.db.prepare("INSERT OR REPLACE INTO linked_send_discards(id,peer) VALUES(?,?)").run(importId, peer);
    } catch { return; }
    void this.discardRemote(importId, peer);
  }

  private async discardRemote(importId: string, peer: string) {
    if (this.links.ctx.shutdown.aborted || !this.links.signedIn()) return;
    if (!this.links.peers().some(p => p.id === peer)) {
      try { this.db.prepare("DELETE FROM linked_send_discards WHERE id=?").run(importId); } catch { /* Shutting down. */ }
      return;
    }
    try {
      const res = await this.links.request(peer, "/send/" + importId, { method: "DELETE", signal: AbortSignal.timeout(5_000) }, { skipOfflineMark: true });
      await res.body?.cancel();
      if (res.ok || res.status === 404 || res.status === 403) {
        try { this.db.prepare("DELETE FROM linked_send_discards WHERE id=?").run(importId); } catch { /* Shutting down. */ }
      }
    } catch { /* Retried automatically once the destination is reachable again. */ }
  }

  private forget(id: string) {
    this.jobs.delete(id);
    this.db.prepare("DELETE FROM linked_sends WHERE id=?").run(id);
  }
  private save({ id, projectId, destination, paused, items }: Job) {
    try {
      this.db.prepare("UPDATE linked_sends SET job=? WHERE id=?").run(JSON.stringify({ id, projectId, destination, paused, items } satisfies Saved), id);
    } catch { /* DB closed during shutdown. */ }
  }
  private adopt(saved: Saved, announced = false) {
    const pending = saved.items.findIndex(i => !i.done);
    const at = pending >= 0 ? pending : Math.max(0, saved.items.length - 1);
    const job: Job = {
      ...saved, announced, controller: new AbortController(), resumable: false, bell: new EventEmitter(),
      running: false, waiting: false,
      at, phase: isLink(saved.items[at]?.source ?? "") ? "downloading" : "connecting",
      current: saved.items[at]?.sent ?? 0, lastChunkAt: 0, retries: 0, sample: { at: Date.now(), bytes: 0 },
    };
    this.jobs.set(job.id, job);
    void this.run(job);
  }

  /** Take up what an engine that has gone was sending, and finish any pending remote partial cleanups. */
  recover() {
    if (this.links.ctx.shutdown.aborted || !this.links.signedIn()) return;
    for (const row of this.db.prepare("SELECT * FROM linked_sends").all() as { id: string; job: string; worker: number | null }[]) {
      if (this.jobs.has(row.id) || (row.worker && engineIsAlive(this.links.ctx, row.worker))) continue;
      const claimed = this.db.prepare("UPDATE linked_sends SET worker=? WHERE id=? AND worker IS ?").run(process.pid, row.id, row.worker);
      if (claimed.changes) this.adopt(JSON.parse(row.job) as Saved);
    }
    for (const row of this.db.prepare("SELECT id, peer FROM linked_send_discards").all() as { id: string; peer: string }[]) {
      void this.discardRemote(row.id, row.peer);
    }
  }

  private async resumed(job: Job, signal: AbortSignal) {
    while (job.paused) await once(job.bell, "resume", { signal });
  }

  private async run(job: Job, retry = false) {
    const { signal } = job.controller;
    job.running = true;
    let clearedError = false;
    for (const item of job.items) {
      if (!item.error || (!retry && item.errorCode === "file_changed")) continue;
      clearedError = true;
      // Preserve staged bytes when retrying after freeing disk space; reset fresh after file changes or read errors.
      const keepProgress = item.errorCode === "insufficient_space";
      delete item.error;
      delete item.errorCode;
      if (!keepProgress) {
        item.sent = 0;
        delete item.mtimeMs;
        delete item.headHash;
      }
    }
    if (clearedError) this.save(job);
    try {
      const startIndex = job.items.findIndex(i => !i.done);
      if (startIndex >= 0) {
        for (job.at = startIndex; job.at < job.items.length; job.at++) {
          const item = job.items[job.at]!;
          if (item.done) continue;
          job.current = item.sent ?? 0;
          while (!item.done && !item.error) {
            await this.resumed(job, signal);
            signal.throwIfAborted();
            try {
              const outcome = await this.send(job, item);
              if (outcome === "paused") {
                job.current = item.sent ?? 0;
                job.rate = undefined;
                job.lastChunkAt = 0;
                continue;
              }
              item.done = true;
              item.sent = item.size;
              job.current = 0;
              job.retries = 0;
              this.links.invalidateCatalog(job.destination);
            } catch (error) {
              signal.throwIfAborted();
              // The project or that computer is gone, so there is nowhere to send the rest.
              if (error instanceof HttpError && error.status === 404) { this.forget(job.id); return; }
              // Out of reach, asleep, restarting, or truncated upload stream: carry on from the last confirmed byte once it answers.
              const retryable = !(error instanceof HttpError)
                || [408, 499, 502, 503, 504].includes(error.status)
                || (error.status === 400 && error.code === "bad_upload")
                || (error.status === 500 && job.retries < 5);
              if (retryable) {
                job.current = item.sent ?? 0;
                job.rate = undefined;
                job.waiting = true;
                job.retries += 1;
                job.phase = isLink(item.source) ? "downloading" : "connecting";
                job.lastChunkAt = 0;
                await this.waitRetry(job, signal);
              } else {
                item.error = error.message;
                item.errorCode = error.code;
                if (error.status !== 507 && !isLink(item.source)) this.queueDiscard(item.importId, job.destination);
              }
            } finally {
              job.current = item.done ? 0 : (item.sent ?? 0);
              job.rate = undefined;
              job.lastChunkAt = 0;
            }
            if (!signal.aborted) this.save(job);
          }
        }
      }
      if (job.items.every(i => i.done)) this.forget(job.id);
    } catch (error) {
      if (!signal.aborted) this.links.ctx.log("[devices] send: " + (error as Error).message);
    } finally {
      job.running = false;
      job.announced = false;
      job.attempt = undefined;
      job.resumable = false;
    }
  }

  private async send(job: Job, item: Item): Promise<"done" | "paused"> {
    // Ends with this try, so a read held by a pause doesn't outlive the connection it was for.
    const attempt = new AbortController();
    job.attempt = attempt;
    const signal = AbortSignal.any([job.controller.signal, attempt.signal]);
    if (item.video) {
      // A permission or library entry may have changed while the send was paused or waiting for its peer.
      job.phase = "checking";
      if (item.video.source === "folder") {
        const current = await resolveFolderVideo(this.links.ctx, item.video.id, signal);
        signal.throwIfAborted();
        if (!current) throw badRequest("video_unavailable", "This video is no longer shared.");
        if (current.path !== item.source) {
          if (!item.folderHash || !current.ownedByProject || current.hash !== item.folderHash ||
              current.size !== item.size || item.sent) throw fileChanged();
          // A verified duplicate can have a different timestamp. Bind retries to
          // the chosen file before sending the first byte.
          const copy = await regularFile(current.path);
          if (copy.size !== current.size) throw fileChanged();
          item.source = current.path;
          item.mtimeMs = copy.mtimeMs;
        }
      } else {
        const current = await requestedVideo(this.links.ctx, item.video, signal).catch(() => undefined);
        signal.throwIfAborted();
        if (current?.path !== item.source) throw badRequest("video_unavailable", "This video is no longer shared.");
      }
    }
    const link = isLink(item.source);
    // Older queued files did not record who chose them. Never silently resume an unverified local read.
    if (!link && !item.video && !item.approval) throw forbidden("Choose this file again in Scarlet to finish sending it.");
    const check = item.approval && item.approval !== "editor"
      ? transferCheck(this.links.ctx, job.destination, job.projectId, item.source, item.approval) : undefined;
    check?.();
    const initial = link ? undefined : await regularFile(item.source);
    check?.(initial);
    if (initial) {
      if (item.mtimeMs === undefined) {
        item.size = initial.size;
        item.mtimeMs = initial.mtimeMs;
      } else if (initial.size !== item.size || Math.abs(initial.mtimeMs - item.mtimeMs) > 1) {
        throw fileChanged();
      }
    }
    job.phase = link ? "downloading" : "connecting";
    job.lastChunkAt = 0;
    job.announced ||= await this.announce(job);
    job.sample = { at: Date.now(), bytes: 0 };
    let refreshedRoute = false;
    try {
      if (link) {
        const init = { ...jsonRequest({ url: item.source, importId: item.importId }), signal };
        await readReply(await this.links.request(job.destination,
          `/api/projects/${job.projectId}/media/import`, init, { skipOfflineMark: true }));
        job.waiting = false;
        return "done";
      }

      // Fingerprint reuse reopens the path independently. Approved tool jobs use checked uploads instead.
      if (!check && !job.reuseUnsupported && !(item.sent && item.sent > 0)) {
        const reuse = await tryReuseRemoteMedia(this.links, job.destination, job.projectId, item.source, {
          name: item.name,
          importId: item.importId,
          signal,
          onChecking: () => { job.phase = "checking"; },
          onSize: size => { if (size !== item.size) throw fileChanged(); },
          beforeChunk: () => this.resumed(job, signal),
        });
        if (reuse.reused) {
          item.reused = true;
          job.waiting = false;
          this.links.ctx.log(`[devices] send: reused "${itemName(item)}" (${item.size} bytes) already on destination`);
          return "done";
        }
        if (reuse.unsupported) job.reuseUnsupported = true;
        await this.resumed(job, signal);
        const current = await regularFile(item.source);
        if (current.size !== item.size || Math.abs(current.mtimeMs - item.mtimeMs!) > 1) throw fileChanged();
        job.phase = "connecting";
      }

      job.resumable = true;
      const result = await this.sendResumable(job, item, signal, () => {
        if (!refreshedRoute && !this.links.peerRoute(job.destination)) {
          refreshedRoute = true;
          void this.links.refresh().catch(() => {});
        }
      }, check);
      if (result === "done") return "done";
      // Older destination without resumable `/send` routes: fall back cleanly to legacy whole-file upload.
      job.resumable = false;
      item.sent = 0;
      job.current = 0;
      job.phase = "connecting";

      const init = await fileUpload(item.source, {
        check,
        name: item.name,
        signal,
        onChunk: async (bytes, totalSize) => {
          // Measured again for each try, so the progress is of the file as it is now.
          item.size = totalSize;
          // Nothing more is read while paused: the other computer holds what it has and waits for the rest.
          await this.resumed(job, signal);
          const now = Date.now();
          job.phase = "sending";
          job.waiting = false;
          job.lastChunkAt = now;
          job.current = Math.min(totalSize, job.current + bytes);
          job.sample.bytes += bytes;
          if (!refreshedRoute && !this.links.peerRoute(job.destination)) {
            refreshedRoute = true;
            void this.links.refresh().catch(() => {});
          }
          const seconds = (now - job.sample.at) / 1000;
          if (seconds < 1) return;
          const rate = job.sample.bytes / seconds;
          job.rate = job.rate ? job.rate * 0.8 + rate * 0.2 : rate;
          job.sample = { at: now, bytes: 0 };
        },
        onDone: () => {
          job.phase = "finishing";
          job.rate = undefined;
        },
      });
      await readReply(await this.links.request(job.destination,
        `/api/projects/${job.projectId}/media?importId=${item.importId}`, init, { skipOfflineMark: true }));
      job.waiting = false;
      return "done";
    } catch (error) {
      if (!job.controller.signal.aborted && attempt.signal.aborted && attempt.signal.reason === PAUSE_REASON) {
        return "paused";
      }
      throw error;
    } finally {
      if (job.attempt === attempt) job.attempt = undefined;
      job.resumable = false;
      attempt.abort();
    }
  }

  private async sendResumable(
    job: Job,
    item: Item,
    signal: AbortSignal,
    maybeRefreshRoute: () => void,
    check?: (info?: Stats) => void,
  ): Promise<"done" | "fallback"> {
    const info = await regularFile(item.source);
    check?.(info);
    if (item.mtimeMs === undefined) {
      item.size = info.size;
      item.mtimeMs = info.mtimeMs;
    } else if (info.size !== item.size || Math.abs(info.mtimeMs - item.mtimeMs) > 1) {
      throw fileChanged();
    }
    const headLen = Math.min(item.size, RESUME_CHECK_BYTES);
    const currentHead = await hashFileSlice(item.source, 0, headLen, signal, check).catch(() => { throw fileChanged(); });
    if (item.headHash !== undefined && item.headHash !== currentHead) throw fileChanged();
    item.headHash = currentHead;

    for (let sync = 0; sync < 3; sync++) {
      signal.throwIfAborted();
      const openRes = await this.links.request(
        job.destination,
        `/send/${item.importId}/open`,
        {
          ...jsonRequest({
            projectId: job.projectId,
            name: itemName(item),
            size: item.size,
            headHash: item.headHash,
          }),
          signal,
        },
        { skipOfflineMark: true },
      );
      if (openRes.status === 403) {
        await openRes.body?.cancel();
        return "fallback";
      }
      let opened = await readReply<{ done: boolean; offset?: number; tailHash?: string }>(openRes);
      if (opened.done) {
        item.sent = item.size;
        job.current = item.size;
        job.waiting = false;
        return "done";
      }

      let offset = opened.offset ?? 0;
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > item.size) offset = 0;
      if (offset > 0) {
        const tailLen = Math.min(offset, RESUME_CHECK_BYTES);
        const localTail = await hashFileSlice(item.source, offset - tailLen, tailLen, signal, check).catch(() => { throw fileChanged(); });
        if (opened.tailHash !== localTail) {
          const resetRes = await this.links.request(
            job.destination,
            `/send/${item.importId}/open`,
            {
              ...jsonRequest({
                projectId: job.projectId,
                name: itemName(item),
                size: item.size,
                headHash: item.headHash,
                reset: true,
              }),
              signal,
            },
            { skipOfflineMark: true },
          );
          opened = await readReply<{ done: boolean; offset?: number; tailHash?: string }>(resetRes);
          if (opened.done) {
            item.sent = item.size;
            job.current = item.size;
            job.waiting = false;
            return "done";
          }
          offset = opened.offset ?? 0;
        }
      }

      item.sent = offset;
      job.current = offset;
      job.waiting = false;
      this.save(job);

      let chunkSize = MIN_CHUNK_BYTES;
      let resync = false;
      const handle = await open(item.source, "r").catch(() => {
        throw badRequest("file_path", `“${basename(item.source)}” can’t be read on this computer.`);
      });
      try {
        while (offset < item.size) {
          signal.throwIfAborted();
          const before = await handle.stat();
          check?.(before);
          if (!before.isFile() || before.size !== item.size || Math.abs(before.mtimeMs - item.mtimeMs!) > 1) {
            throw fileChanged();
          }
          const len = Math.min(chunkSize, item.size - offset);
          const buf = Buffer.allocUnsafe(len);
          let read = 0;
          while (read < len) {
            signal.throwIfAborted();
            const res = await handle.read(buf, read, len - read, offset + read);
            if (res.bytesRead === 0) throw fileChanged();
            read += res.bytesRead;
          }
          const after = await handle.stat();
          check?.(after);
          if (after.size !== item.size || Math.abs(after.mtimeMs - item.mtimeMs!) > 1) {
            throw fileChanged();
          }
          const chunkHash = createHash("sha256").update(buf).digest("hex");
          const chunkStart = Date.now();
          let streamed = 0;
          const body = new ReadableStream<Uint8Array>({
            pull: (controller) => {
              if (signal.aborted) { controller.error(signal.reason); return; }
              check?.();
              if (streamed >= buf.byteLength) { controller.close(); return; }
              const end = Math.min(streamed + STREAM_SLICE_BYTES, buf.byteLength);
              const slice = buf.subarray(streamed, end);
              streamed = end;
              const now = Date.now();
              job.phase = "sending";
              job.waiting = false;
              job.lastChunkAt = now;
              job.current = Math.min(item.size, offset + streamed);
              job.sample.bytes += slice.byteLength;
              maybeRefreshRoute();
              const seconds = (now - job.sample.at) / 1000;
              if (seconds >= 1) {
                const rate = job.sample.bytes / seconds;
                job.rate = job.rate ? job.rate * 0.8 + rate * 0.2 : rate;
                job.sample = { at: now, bytes: 0 };
              }
              controller.enqueue(slice);
            },
          });
          try {
            const ack = await readReply<{ offset: number }>(await this.links.request(
              job.destination,
              `/send/${item.importId}/chunk?offset=${offset}&hash=${chunkHash}`,
              { method: "PUT", body, signal, headers: { "content-type": "application/octet-stream", "content-length": String(len) } },
              { skipOfflineMark: true },
            ));
            offset = ack.offset;
            item.sent = offset;
            job.current = offset;
            job.retries = 0;
            this.save(job);
          } catch (err) {
            if (err instanceof HttpError && err.status === 409 && (err.code === "offset_mismatch" || err.code === "transfer_missing")) {
              resync = true;
              break;
            }
            throw err;
          }

          const elapsedMs = Math.max(1, Date.now() - chunkStart);
          const ideal = Math.round((len * TARGET_CHUNK_MS) / elapsedMs / (1024 * 1024)) * (1024 * 1024);
          chunkSize = Math.min(MAX_CHUNK_BYTES, Math.max(MIN_CHUNK_BYTES, ideal || MIN_CHUNK_BYTES));
        }
        if (!resync) {
          const finalStat = await handle.stat();
          check?.(finalStat);
          if (finalStat.size !== item.size || Math.abs(finalStat.mtimeMs - item.mtimeMs!) > 1) {
            throw fileChanged();
          }
        }
      } finally {
        await handle.close().catch(() => {});
      }
      if (resync) continue;
      check?.();

      job.phase = "finishing";
      job.rate = undefined;
      try {
        await readReply(await this.links.request(
          job.destination,
          `/send/${item.importId}/complete`,
          { ...jsonRequest({ projectId: job.projectId }), signal },
          { skipOfflineMark: true },
        ));
      } catch (err) {
        if (err instanceof HttpError && err.status === 409 && (err.code === "offset_mismatch" || err.code === "transfer_missing")) {
          continue;
        }
        throw err;
      }
      job.waiting = false;
      return "done";
    }
    throw new HttpError(503, "send_resync", "Transfer progress changed unexpectedly and will retry.");
  }
}
