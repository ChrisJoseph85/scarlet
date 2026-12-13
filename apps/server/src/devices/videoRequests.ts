import { once } from "node:events";
import { resolveMediaFileAsync } from "@scarlet/render";
import type { FileSend } from "@scarlet/shared";
import { z } from "zod/v3";
import type { Ctx } from "../context.js";
import { ensureColumn } from "../db.js";
import { HttpError, notFound } from "../errors.js";
import { isEditorMedia } from "../services/libraryMedia.js";
import { resolveFolderVideo } from "../services/videoFolders.js";
import { Id } from "./files.js";
import { type DeviceLinks, jsonRequest } from "./links.js";
import { peerFileName } from "./origin.js";
import { DeviceId, readReply } from "./transport.js";

const Video = z.object({ source: z.enum(["folder", "project"]), id: Id, importId: z.string().uuid() }).strict();
export type RequestedVideo = z.infer<typeof Video>;
export const VideoRequest = z.object({
  projectId: Id,
  videos: z.array(Video).min(1).max(10_000).refine(v => new Set(v.map(i => i.importId)).size === v.length, "Duplicate import"),
}).strict();
export const ReceiveVideos = VideoRequest.extend({ source: DeviceId });

/** Resolve an opaque selection on the computer that owns it. Paths and names never come from the requester. */
export async function requestedVideo(ctx: Ctx, video: RequestedVideo, signal?: AbortSignal) {
  if (video.source === "folder") {
    const found = await resolveFolderVideo(ctx, video.id, signal);
    if (found) return { path: found.path, name: found.name };
  } else {
    const media = ctx.repos.projects.getMedia(video.id);
    if (media?.kind === "video" && media.status !== "failed" && isEditorMedia(media) && ctx.repos.projects.header(media.projectId)) {
      const path = await resolveMediaFileAsync(ctx.paths.media(media.projectId), media);
      if (path) return { path, name: peerFileName(media.name) };
    }
  }
  throw notFound("Video on the other computer");
}

/** Track only the transfers this desktop asked for. The source owns the durable job, including pause and retry. */
export class VideoRequests {
  private latest = new Map<string, FileSend>();
  private cancelling = new Set<string>();

  constructor(private links: DeviceLinks) {
    this.db.exec("CREATE TABLE IF NOT EXISTS linked_video_requests (source TEXT, id TEXT, job TEXT NOT NULL, PRIMARY KEY(source, id))");
    ensureColumn(this.db, "linked_video_requests", "cancel_pending",
      "ALTER TABLE linked_video_requests ADD COLUMN cancel_pending INTEGER NOT NULL DEFAULT 0");
  }
  private get db() { return this.links.ctx.db; }

  clear() {
    this.latest.clear();
    this.db.prepare("DELETE FROM linked_video_requests").run();
  }

  /** Bound discovery and the peer's reply. Once queued, the transfer has its own lifetime on the sender. */
  private async request<T>(source: string, path: string, init: RequestInit, caller: AbortSignal, timeoutMs: number) {
    const signal = AbortSignal.any([caller, this.links.ctx.shutdown, AbortSignal.timeout(timeoutMs)]);
    signal.throwIfAborted();
    const done = new AbortController();
    try {
      return await Promise.race([
        this.links.request(source, path, { ...init, signal }).then(reply => readReply<T>(reply)),
        once(signal, "abort", { signal: done.signal }).then(() => { throw signal.reason; }),
      ]);
    } catch (error) {
      if (signal.aborted && signal.reason?.name === "TimeoutError") {
        throw new HttpError(504, "device_timeout", "The other computer didn’t answer in time. Try again.");
      }
      if (error instanceof HttpError && (error.status === 403 || error.status === 501)) {
        const name = this.links.peers().find(p => p.id === source)?.name ?? "the other computer";
        throw new HttpError(409, "update_required", `Update Scarlet on ${name} to copy videos from it.`);
      }
      throw error;
    } finally {
      done.abort();
    }
  }

  async start({ source, projectId, videos }: z.infer<typeof ReceiveVideos>, caller: AbortSignal) {
    const projects = this.links.ctx.repos.projects;
    if (!projects.header(projectId)) throw notFound("Project");
    const pending = videos.filter(v => !projects.importedMedia(projectId, v.importId));
    if (!pending.length) return;
    const { sends } = await this.request<{ sends: FileSend[] }>(
      source, "/videos/send", jsonRequest({ projectId, videos: pending }), caller, 20_000,
    );
    const save = this.db.prepare("INSERT OR IGNORE INTO linked_video_requests(source,id,job) VALUES(?,?,?)");
    for (const send of sends) {
      if (send.destination === this.links.id && send.projectId === projectId) save.run(source, send.id, JSON.stringify(send));
    }
    if (!projects.header(projectId)) this.cancelProject(projectId);
  }

  /** The source owns the send. Remember to stop it even if it is offline when Trash succeeds. */
  cancelProject(projectId: string) {
    const rows = this.db.prepare(`UPDATE linked_video_requests SET cancel_pending=1
      WHERE json_extract(job,'$.projectId')=? RETURNING source, id`).all(projectId) as { source: string; id: string }[];
    for (const { source, id } of rows) this.stop(source, id);
  }

  /** Reconnect can happen with no library window open to poll transfer progress. */
  retryCancellations(source: string) {
    const rows = this.db.prepare("SELECT id FROM linked_video_requests WHERE source=? AND cancel_pending=1")
      .all(source) as { id: string }[];
    for (const { id } of rows) this.stop(source, id);
  }

  private stop(source: string, id: string) {
    const key = source + "/" + id;
    if (this.cancelling.has(key)) return;
    this.cancelling.add(key);
    void this.change(source, id, this.links.ctx.shutdown)
      .catch(() => { /* Retry when the sender next reports this transfer. */ })
      .finally(() => this.cancelling.delete(key));
  }

  async list(): Promise<FileSend[]> {
    const rows = this.db.prepare("SELECT source, id, job, cancel_pending FROM linked_video_requests").all() as
      { source: string; id: string; job: string; cancel_pending: number }[];
    if (!rows.length) return [];
    const peers = new Map(this.links.peers().map(p => [p.id, p]));
    const forget = this.db.prepare("DELETE FROM linked_video_requests WHERE source=? AND id=?");
    const lists = await Promise.all([...new Set(rows.map(r => r.source))].map(async source => {
      const pending = rows.filter(row => row.source === source);
      let current: FileSend[] | undefined;
      if (!peers.has(source)) current = [];
      else if (peers.get(source)?.online) {
        try {
          const reply = await this.links.request(source, "/videos/sends", { signal: AbortSignal.timeout(3_000) }, { skipOfflineMark: true });
          current = (await readReply<{ sends: FileSend[] }>(reply)).sends;
        } catch { /* Offline or restarting. Keep the transfer visible until the source answers again. */ }
      }
      return pending.flatMap(row => {
        const last = this.latest.get(row.id) ?? JSON.parse(row.job) as FileSend;
        const send = current?.find(s => s.id === row.id && s.projectId === last.projectId && s.destination === this.links.id);
        if (row.cancel_pending && (send || !current)) {
          if (send) this.stop(source, row.id);
          return [];
        }
        if (send) {
          this.latest.set(row.id, send);
          return [{ ...send, source }];
        }
        if (!current) {
          if (last.state !== "sending") return [{ ...last, source }];
          const items = last.items?.map(item => item.state === "sending" || item.state === "finishing"
            ? { ...item, state: "waiting" as const } : item);
          return [{ ...last, source, items, state: "waiting" as const, phase: undefined, rate: undefined }];
        }
        this.latest.delete(row.id);
        forget.run(source, row.id);
        return [];
      });
    }));
    // A computer can be revoked while its transfer status or another computer's reply is pending.
    const visible = new Set(this.links.peers().map(peer => peer.id));
    return lists.flat().filter(send => visible.has(send.source));
  }

  async change(source: string, id: string, caller: AbortSignal, paused?: boolean) {
    if (!this.db.prepare("SELECT 1 FROM linked_video_requests WHERE source=? AND id=?").get(source, id)) throw notFound("Transfer");
    const init = paused === undefined ? { method: "DELETE" } : { ...jsonRequest({ paused }), method: "PUT" };
    await this.request(source, "/videos/sends/" + id, init, caller, 10_000);
    if (paused === undefined) {
      this.latest.delete(id);
      this.db.prepare("DELETE FROM linked_video_requests WHERE source=? AND id=?").run(source, id);
    }
  }
}
