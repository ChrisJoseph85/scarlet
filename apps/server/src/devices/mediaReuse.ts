import { basename } from "node:path";
import { z } from "zod/v3";
import { localUser } from "../auth.js";
import type { Ctx } from "../context.js";
import { now } from "../db.js";
import { HttpError, notFound } from "../errors.js";
import type { MediaWithStatus } from "../repo/projects.js";
import { ingestMedia } from "../services/ingest.js";
import { importTranscriptionPolicy } from "../transcribe/index.js";
import { FileMatchQuerySchema, findLocalMatches } from "./existingMedia.js";
import { computeLocalSha256, inspectLocalFile } from "./fileFingerprints.js";
import { Id } from "./files.js";
import { type DeviceLinks, jsonRequest } from "./links.js";
import { askedFrom } from "./origin.js";
import { readReply } from "./transport.js";

export const MediaReuseRequestSchema = FileMatchQuerySchema.extend({
  projectId: Id,
  name: z.string().min(1).max(255),
  importId: z.string().uuid().optional(),
  deferFormat: z.boolean().optional(),
});

export type MediaReuseReply =
  | { status: "reused"; media: MediaWithStatus }
  | { status: "need_hash" }
  | { status: "missing" };

/**
 * Handle `POST /media/reuse` on the destination computer when a linked computer is about to send a file.
 * If the exact same raw file (matching byte size, multi-offset quickHash, and cryptographic SHA-256)
 * already exists on this computer, imports it locally (via instant clone or link) without transferring bytes.
 */
export async function receiveMediaReuse(
  ctx: Ctx,
  rawBody: unknown,
  signal: AbortSignal,
): Promise<MediaReuseReply> {
  return askedFrom(true, async () => {
    const body = MediaReuseRequestSchema.parse(rawBody);
    const project = ctx.repos.projects.header(body.projectId);
    if (!project) throw notFound("project");

    if (body.importId) {
      const existing = ctx.repos.projects.importedMedia(project.id, body.importId);
      if (existing) return { status: "reused", media: existing };
    }

    const transcription = await importTranscriptionPolicy(ctx);
    const [match] = await findLocalMatches(
      ctx,
      [{ size: body.size, quickHash: body.quickHash, sha256: body.sha256, name: body.name }],
      signal,
    );
    signal.throwIfAborted();
    if (!match || match.status === "missing") return { status: "missing" };
    if (match.status === "need_hash") return { status: "need_hash" };

    const user = localUser(ctx);
    try {
      const media = await ingestMedia(
        ctx,
        project,
        { type: "path", path: match.path, importId: body.importId, hash: match.sha256 },
        {
          name: body.name,
          transcription,
          deferFormat: body.deferFormat,
          forceLibraryCopy: match.ownedByProject,
          hideSourcePath: true,
          saveTransferredVideo: !match.inDefaultFolder,
          by: { by: "human", name: user.name, createdAt: now() },
          uploadedBy: user.id,
        },
      );
      return { status: "reused", media };
    } catch (error) {
      // If the local candidate disappeared between matching and ingesting, let the sender upload its copy.
      if (error instanceof HttpError && error.code === "path_not_found") {
        return { status: "missing" };
      }
      throw error;
    }
  });
}

export type TryReuseResult =
  | { reused: true; media: MediaWithStatus; size: number }
  | { reused: false; unsupported?: boolean };

/**
 * Sender-side two-stage reuse negotiation before streaming a local file over the network:
 *   Stage 1 (~1 ms): sends `(size, quickHash, sha256?)`.
 *   Stage 2 (only if destination reports a candidate match and sender lacked `sha256`):
 *     hashes locally (in parallel with destination warming) and confirms with full SHA-256.
 * Gracefully falls back to normal upload if the destination is an older Scarlet version without `/media/reuse`.
 */
export async function tryReuseRemoteMedia(
  links: DeviceLinks,
  peer: string,
  projectId: string,
  filePath: string,
  opts: {
    name?: string;
    importId?: string;
    deferFormat?: boolean;
    signal?: AbortSignal;
    onChecking?: () => void;
    onSize?: (size: number) => void;
    beforeChunk?: () => Promise<void>;
  } = {},
): Promise<TryReuseResult> {
  const { signal } = opts;
  const fp = await inspectLocalFile(links.ctx, filePath, { signal });
  signal?.throwIfAborted();
  opts.onSize?.(fp.size);
  if (fp.size <= 0) return { reused: false };

  opts.onChecking?.();
  const displayName = opts.name || basename(filePath);

  const ask = async (sha256?: string): Promise<MediaReuseReply | { status: "unsupported" } | { status: "fallback" }> => {
    try {
      const res = await links.request(
        peer,
        "/media/reuse",
        {
          ...jsonRequest({
            projectId,
            name: displayName,
            size: fp.size,
            quickHash: fp.quickHash,
            ...(sha256 && { sha256 }),
            ...(opts.importId && { importId: opts.importId }),
            ...(opts.deferFormat && { deferFormat: true }),
          }),
          signal,
        },
        { skipOfflineMark: true },
      );
      const reply = await readReply<MediaReuseReply>(res);
      signal?.throwIfAborted();
      return reply;
    } catch (error) {
      if (signal?.aborted) throw error;
      if (!(error instanceof HttpError)) throw error;
      // Offline / transient peer errors propagate so FileSends retries when the peer returns.
      if ([502, 503, 504].includes(error.status)) throw error;
      // Destination project is gone: propagate 404 so FileSends drops the job instead of uploading.
      if (error.status === 404) throw error;
      // Older peer rejects unknown peer endpoints with 403 Forbidden (or 501).
      if (error.status === 403 || error.status === 501) {
        return { status: "unsupported" };
      }
      return { status: "fallback" };
    }
  };

  const first = await ask(fp.sha256);
  if (first.status === "unsupported") return { reused: false, unsupported: true };
  if (first.status === "fallback" || first.status === "missing") return { reused: false };
  if (first.status === "reused") return { reused: true, media: first.media, size: fp.size };

  // Destination has a `(size, quickHash)` candidate and is warming its hash in parallel; compute our SHA-256 now.
  const sha256 = await computeLocalSha256(links.ctx, filePath, fp, {
    signal,
    beforeChunk: opts.beforeChunk,
  });
  const second = await ask(sha256);
  if (second.status === "reused") return { reused: true, media: second.media, size: fp.size };
  if (second.status === "unsupported") return { reused: false, unsupported: true };
  return { reused: false };
}
