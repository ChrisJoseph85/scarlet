import { lstatSync } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { mediaFilePath, resolveMediaFileAsync } from "@scarlet/render";
import type { LibraryMediaFile, LibraryMediaProject } from "@scarlet/shared";
import { engineIsAlive, type Ctx } from "../context.js";
import { conflict } from "../errors.js";
import type { MediaWithStatus } from "../repo/projects.js";
import { fromLinkedComputer } from "../devices/origin.js";
import { checkedProjectDir } from "./storage.js";

export const isEditorMedia = (m: MediaWithStatus) => m.kind !== "graphic" && (!m.provenance || m.provenance.by === "human");

/** Recheck the exact video and the action the editor confirmed, including when a Locate or import just finished. */
export function checkLibraryVideo(ctx: Ctx, projectId: string, media: MediaWithStatus, confirmed: Pick<LibraryMediaFile, "name" | "storage">) {
  const { id, path, name } = media;
  const changed = () => conflict("media_changed", "This video changed. Refresh All media and try again.");
  if (!ctx.repos.projects.header(projectId) || !isEditorMedia(media) || media.kind !== "video" ||
      name !== confirmed.name || (media.storage ?? "library") !== confirmed.storage) throw changed();
  const cache = ctx.db.prepare("SELECT worker_pid FROM source_cache_requests WHERE media_id = ?").get(id) as { worker_pid: number | null } | undefined;
  if ((media.status !== "ready" && media.status !== "failed") || (cache?.worker_pid && engineIsAlive(ctx, cache.worker_pid)) ||
      ctx.repos.tasks.hasActiveTranscription(projectId, id)) {
    throw conflict("media_busy", `Scarlet is still preparing ${name}. Try again when it finishes.`);
  }
  if (ctx.repos.notes.count("project_id = ? AND state = 'open' AND json_extract(json, '$.mediaId') = ?", [projectId, id])) {
    throw conflict("media_notes", `Remove the notes on ${name} before removing the video.`);
  }
  // The project owns only regular files directly in its media folder. Never follow a link to an original.
  if (media.storage === "linked") return;
  const dir = join(checkedProjectDir(ctx, projectId), "media");
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(path) || !lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() ||
      !lstatSync(join(dir, path), { throwIfNoEntry: false })?.isFile()) throw changed();
}

/**
 * Every file the editor added to their projects on this computer, project by project, newest project first (as the
 * Projects list orders them). Graphics and anything else Scarlet made itself are left out. Each file is looked for
 * on disk, so its size is real and one that went missing says so. Where a file is stays on this computer: another of
 * the editor's computers is told its name, size and length, not its path.
 */
export async function libraryMedia(ctx: Ctx): Promise<LibraryMediaProject[]> {
  const local = !fromLinkedComputer();
  const rows = ctx.db.prepare("SELECT id, name, updated_at AS updatedAt FROM projects WHERE deleted_at IS NULL ORDER BY updated_at DESC, id")
    .all() as { id: string; name: string; updatedAt: string }[];
  return Promise.all(rows.map(async row => {
    const root = ctx.paths.media(row.id);
    const assets = ctx.repos.projects.listMedia(row.id).filter(isEditorMedia);
    const files = await Promise.all(assets.map(async (m): Promise<LibraryMediaFile> => {
      const found = await resolveMediaFileAsync(root, m);
      const size = found ? await stat(found).then(s => s.size, () => undefined) : undefined;
      return {
        id: m.id,
        name: m.name,
        kind: m.kind as LibraryMediaFile["kind"],
        ...(m.duration !== undefined && m.kind !== "image" && { duration: m.duration }),
        ...(size !== undefined && { size }),
        ...(m.addedAt && { addedAt: m.addedAt }),
        storage: m.storage === "linked" ? "linked" : "library",
        ...(!found && { missing: true }),
        ...(m.status === "failed" && { failed: true }),
        ...(m.hash && { hash: m.hash }),
        ...(local && { file: found ?? mediaFilePath(root, m) }),
      };
    }));
    return { id: row.id, name: row.name, updatedAt: row.updatedAt, files };
  }));
}
