import { Hono } from "hono";
import { z } from "zod/v3";
import type { AppEnv } from "../auth.js";
import type { Ctx } from "../context.js";
import { badRequest, forbidden, notFound } from "../errors.js";
import { AnalysisCache } from "../services/analysisCache.js";
import { pictureLane } from "../services/pictureWork.js";
import { ALL_CACHE_SCOPES, claimProjectCache, clearClaimedCache, libraryDisk, missingSource, storageProjects, validateSelection } from "../services/storage.js";
import { libraryMedia } from "../services/libraryMedia.js";
import { purgeDate, removeTrashed } from "../services/trash.js";
import { folderUnavailable, listFolderVideos, resolveFolderVideo } from "../services/videoFolders.js";
import { canBrowseVideoFolders } from "./libraryAccess.js";
import { jsonBody, optionalNumberParam } from "./util.js";

export function storageRoutes(ctx: Ctx) {
  const r = new Hono<AppEnv>();
  const folderThumbs = new AnalysisCache<Buffer>(buf => buf.length, 16 * 1024 * 1024, 3);
  // A trashed project's row says when it goes for good, so Settings words it as the Trash does.
  r.get("/storage", async c => {
    const [projects, disk] = await Promise.all([storageProjects(ctx), libraryDisk(ctx)]);
    return c.json({
      projects: projects.map(p => p.deletedAt ? { ...p, purgeAt: purgeDate(p.deletedAt) } : p),
      ...(disk && { disk }),
    });
  });
  // Settings › Media › All media and remote video selection: every file in projects plus videos in Scarlet's video folders.
  r.get("/storage/media", async c => {
    const canSendVideos = canBrowseVideoFolders(c);
    let unavailable = false;
    const [projects, folderVideos] = await Promise.all([
      libraryMedia(ctx),
      canSendVideos ? listFolderVideos(ctx, { signal: c.req.raw.signal, onUnavailable: () => { unavailable = true; } }) : [],
    ]);
    if (unavailable && !folderVideos.length && !projects.some(p => p.files.length)) {
      throw folderUnavailable();
    }
    return c.json({ projects, folderVideos, canSendVideos });
  });
  // Thumbnail frame for a video in Scarlet's default video folder or an enabled shared folder.
  r.get("/storage/folder-videos/:videoId/frame", async c => {
    if (!canBrowseVideoFolders(c)) throw forbidden("Import the video into a project before requesting a frame.");
    const video = await resolveFolderVideo(ctx, c.req.param("videoId"), c.req.raw.signal);
    if (!video) throw notFound("video");
    const w = Math.max(40, Math.min(960, Math.round(optionalNumberParam(c.req.query("w"), "w") ?? 160)));
    const t = Math.max(0, optionalNumberParam(c.req.query("t"), "t") ?? (video.duration ? Math.min(1, video.duration / 2) : 0));
    const key = JSON.stringify([video.path, video.size, video.mtimeMs, w, t]);
    try {
      const bytes = await folderThumbs.get(
        key,
        signal => pictureLane(ctx).run(active => ctx.render.extractFrame(video.path, t, { width: w, format: "jpeg", signal: active }),
          { signal, thumbnail: true }),
        { signal: c.req.raw.signal },
      );
      return new Response(new Uint8Array(bytes), {
        headers: { "Content-Type": "image/jpeg", "Cache-Control": "private, max-age=3600" },
      });
    } catch (error) {
      if (c.req.raw.signal.aborted) return new Response(null, { status: 499 });
      throw error;
    }
  });
  r.post("/storage/cleanup", async c => {
    const { kind, projects, scopes, force } = await jsonBody(c, z.object({
      kind: z.enum(["cache", "trash"]),
      projects: z.array(z.object({ id: z.string().regex(/^[a-zA-Z0-9_-]+$/), deletedAt: z.string().datetime().nullable() })).min(1),
      scopes: z.array(z.enum(["segments", "renders", "proxies", "unusedGraphics"])).min(1).optional(),
      force: z.boolean().optional(),
    }));
    if (new Set(projects.map(p => p.id)).size !== projects.length ||
        projects.some(p => (kind === "trash") !== (p.deletedAt !== null))) {
      throw badRequest("storage_selection", "Invalid storage selection.");
    }
    if (kind === "trash") await removeTrashed(ctx, projects, false, { force });
    else {
      const targetScopes = scopes ?? ALL_CACHE_SCOPES;
      const needsSources = targetScopes.some(s => s !== "unusedGraphics");
      // What to delete is decided with the selection checked; the files go after, so the engine isn't held up meanwhile.
      // Whether the recordings are all there is asked first, for the same reason.
      const missing = needsSources
        ? await Promise.all(projects.map(p => missingSource(ctx, p.id)))
        : projects.map(() => false);
      const files = ctx.db.transaction(() => {
        projects.forEach((p, i) => validateSelection(ctx, p, missing[i]));
        return projects.map(p => claimProjectCache(ctx, p.id, targetScopes));
      }, "immediate")();
      await Promise.all(projects.map((p, i) => clearClaimedCache(ctx, p.id, files[i]!)));
      ctx.log(`[storage] cleared the cached renders of ${projects.length} ${projects.length === 1 ? "project" : "projects"}: ${projects.map(p => p.id).join(", ")}`);
    }
    return c.json({ projects: projects.length });
  });
  return r;
}
