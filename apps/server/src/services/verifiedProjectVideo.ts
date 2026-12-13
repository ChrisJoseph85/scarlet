import { stat } from "node:fs/promises";
import { fileInDirectoryAsync } from "@scarlet/render";
import type { Ctx } from "../context.js";
import { sameStamp } from "../util.js";
import { AnalysisCache } from "./analysisCache.js";
import { isEditorMedia } from "./libraryMedia.js";

// A thumbnail and an import can ask for the same recording at once. Older imports
// have a digest but no file stamp, so verify their bytes once per unchanged file.
const checks = new WeakMap<Ctx, AnalysisCache<string>>();

/** Only substitute byte-identical, project-owned footage for a still-shared transfer.
 * A deleted project may supply bytes, never a new listing, name or path. */
export async function verifiedProjectVideo(ctx: Ctx, hash: string, size: number, signal?: AbortSignal): Promise<string | undefined> {
  if (!/^[a-f0-9]{64}$/.test(hash)) return;
  const matches = ctx.db.prepare(`SELECT id FROM media WHERE status = 'ready'
    AND json_extract(json, '$.hash') = ? AND json_extract(json, '$.kind') = 'video'
    AND COALESCE(json_extract(json, '$.storage'), 'library') = 'library'`).all(hash) as { id: string }[];
  for (const { id } of matches) {
    signal?.throwIfAborted();
    const asset = ctx.repos.projects.getMedia(id);
    if (!asset || !isEditorMedia(asset)) continue;
    const path = await fileInDirectoryAsync(ctx.paths.media(asset.projectId), asset.path);
    if (!path) continue;
    const info = await stat(path).catch(() => null);
    if (!info?.isFile() || info.size !== size) continue;
    const stamp = asset.fingerprintStamp;
    if (stamp && sameStamp(info, stamp)) return path;
    let cache = checks.get(ctx);
    if (!cache) checks.set(ctx, cache = new AnalysisCache(() => 64, 256 * 1024));
    const key = JSON.stringify([path, size, info.mtimeMs, info.ctimeMs, info.ino]);
    const digest = await cache.get(key, stop => ctx.render.hashFile(path, undefined, stop), { signal })
      .catch(() => { signal?.throwIfAborted(); });
    if (digest !== hash) continue;
    const after = await stat(path).catch(() => null);
    if (after?.isFile() && after.ino === info.ino && sameStamp(after, info)) return path;
  }
  return;
}
