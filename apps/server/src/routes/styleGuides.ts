import { parseMultipartRequest } from "@remix-run/multipart-parser/future";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { basename, isAbsolute } from "node:path";
import { Hono } from "hono";
import { z } from "zod/v3";
import {
  CreateStyleGuideRequest,
  EditStyleGuideRequest,
  ImportStyleGuideMediaRequest,
  ImportStyleGuideSoundRequest,
  SetStyleGuidePreviewBackdropRequest,
  StyleGuideGraphic,
  StyleGuidePreviewRenderRequest,
  TaskStyleGuideDraft,
  UpdateStyleGuideRequest,
  styleGuideEditTarget,
  type StyleGuideRecord,
} from "@scarlet/shared";
import { fileInDirectoryAsync, resolveLutFile, resolveMediaFileAsync } from "@scarlet/render";
import type { AppEnv } from "../auth.js";
import type { Ctx } from "../context.js";
import { badRequest, conflict, forbidden, HttpError, notFound } from "../errors.js";
import { requireLibraryPathAccess } from "./libraryAccess.js";
import { contentTypeFor, serveOriginal } from "../files.js";
import { actorFor, agentName, logActivity, quote } from "../services/activity.js";
import { findAttachment, MAX_ATTACHMENT_BYTES, MAX_DOCUMENT_PAGES, mimeFor } from "../services/graphics.js";
import {
  builtInStyleSoundWav,
  clearStyleGuidePreviewBackdrop,
  createStyleGuide,
  deleteStyleGuide,
  deleteStyleGuideAsset,
  exportStyleGuideDefinition,
  findStyleGuideAsset,
  importStyleGuideDefinition,
  importStyleGuideMediaToProject,
  importStyleGuideSoundToProject,
  latestStyleGuideEdit,
  listStyleGuidePreviewSources,
  listStyleGuides,
  MAX_PREVIEW_BACKDROP_UPLOAD_BYTES,
  readStyleGuideAssetDocument,
  renderStyleGuidePreview,
  resolveActiveStyleGuides,
  saveStyleGuideAsset,
  setStyleGuidePreviewBackdrop,
  styleGuideEdits,
  styleGuideGraphicThumbnail,
  styleGuidePreviewBackdropPath,
  styleGuidePreviewImagePath,
  styleGuidePreviewSource,
  updateStyleGuide,
} from "../services/styleGuides.js";
import { requestAttempt, requireActiveAttempt, requireProjectLocalPauseTarget } from "../services/taskAttempt.js";
import { createTask, FINISHED_TASK, saveTask } from "../services/tasks.js";
import { jsonBody, multipartError, requireMedia, requireProjectHeader, requireScoped } from "./util.js";

export function styleGuideRoutes(ctx: Ctx) {
  const r = new Hono<AppEnv>();

  const requireStyleGuide = (styleGuideId: string): StyleGuideRecord =>
    requireScoped(ctx.repos.styleGuides, "style guide", styleGuideId);

  r.get("/style-guides", (c) => {
    return c.json({ styleGuides: listStyleGuides(ctx) });
  });

  r.get("/style-guides/active", (c) => {
    const projectId = c.req.query("projectId") || undefined;
    const taskId = c.req.query("taskId") || undefined;
    return c.json({ styleGuides: resolveActiveStyleGuides(ctx, { projectId, taskId }) });
  });

  r.get("/style-guides/preview-sources", async (c) => {
    return c.json({ projects: await listStyleGuidePreviewSources(ctx) });
  });

  r.post("/style-guides", async (c) => {
    const body = await jsonBody(c, CreateStyleGuideRequest);
    const styleGuide = ctx.db.transaction(() => createStyleGuide(ctx, c.var.user, body), "immediate")();
    return c.json({ styleGuide }, 201);
  });

  // Import a portable JSON file defining a style guide's full settings (graphics, transitions, sounds, color look).
  // Returns `{ imported: false }` if the file isn't a structured style guide definition so callers can pass it to Scarlet in chat.
  r.post("/style-guides/import-file", async (c) => {
    const MAX_IMPORT_BYTES = 5 * 1024 * 1024;
    const tooLarge = () => new HttpError(413, "attachment_too_large", "A style definition file can be up to 5 MB.");
    const queryStyleGuideId = c.req.query("styleGuideId") || undefined;

    let rawText = "";
    let fileName = "style-guide.json";
    let styleGuideId = queryStyleGuideId;

    if (c.req.header("content-type")?.startsWith("application/json")) {
      requireLibraryPathAccess(c);
      const body = await jsonBody(c, z.object({
        path: z.string().min(1).max(4096),
        styleGuideId: z.string().min(1).max(120).optional(),
      }));
      styleGuideId = body.styleGuideId ?? styleGuideId;
      const info = isAbsolute(body.path) ? await stat(body.path).catch(() => null) : null;
      if (!info?.isFile()) throw notFound("file");
      if (info.size > MAX_IMPORT_BYTES) return c.json({ imported: false as const });
      fileName = basename(body.path);
      rawText = await readFile(body.path, "utf8");
    } else {
      if (Number(c.req.header("content-length")) > MAX_IMPORT_BYTES + 64 * 1024) return c.json({ imported: false as const });
      let found = false;
      try {
        for await (const part of parseMultipartRequest(c.req.raw, { maxFileSize: MAX_IMPORT_BYTES, maxParts: 8 })) {
          if (part.name !== "file" || !part.isFile) continue;
          found = true;
          fileName = part.filename || fileName;
          const chunks: Uint8Array[] = [];
          let total = 0;
          for await (const chunk of part) {
            total += chunk.byteLength;
            if (total > MAX_IMPORT_BYTES) throw tooLarge();
            chunks.push(chunk);
          }
          rawText = Buffer.concat(chunks).toString("utf8");
          break;
        }
      } catch (error) {
        multipartError(error, { tooLarge, invalid: () => badRequest("bad_upload", "Incomplete or invalid upload. Please try again.") });
      }
      if (!found) throw badRequest("missing_file", "multipart field `file` is required");
    }

    const result = await importStyleGuideDefinition(ctx, c.var.user, rawText, fileName, {
      styleGuideId,
      signal: AbortSignal.any([ctx.shutdown, c.req.raw.signal]),
    });
    return c.json(result, result.imported ? (styleGuideId ? 200 : 201) : 200);
  });

  r.get("/style-guides/sounds/builtin/:soundId", (c) => {
    const wav = builtInStyleSoundWav(c.req.param("soundId"));
    if (!wav) throw notFound("built-in sound");
    const total = wav.byteLength;
    const rangeHeader = c.req.header("range");
    const headers: Record<string, string> = {
      "Content-Type": "audio/wav",
      "Accept-Ranges": "bytes",
      "Cache-Control": "public, max-age=31536000, immutable",
    };
    if (rangeHeader) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
      if (m) {
        // "bytes=-N" asks for the last N bytes; "bytes=A-" from A to the end.
        const suffix = !m[1] && !!m[2];
        const start = suffix ? Math.max(0, total - Number(m[2])) : m[1] ? Number(m[1]) : 0;
        const end = m[2] && !suffix ? Math.min(total - 1, Number(m[2])) : total - 1;
        if (start >= 0 && start <= end && end < total) {
          const slice = wav.subarray(start, end + 1);
          return new Response(Buffer.from(slice), {
            status: 206,
            headers: {
              ...headers,
              "Content-Range": `bytes ${start}-${end}/${total}`,
              "Content-Length": String(slice.byteLength),
            },
          });
        }
      }
    }
    return new Response(Buffer.from(wav), {
      status: 200,
      headers: { ...headers, "Content-Length": String(total) },
    });
  });

  r.get("/style-guides/:styleGuideId", (c) => {
    const styleGuide = requireStyleGuide(c.req.param("styleGuideId"));
    return c.json({ styleGuide, edits: styleGuideEdits(ctx, styleGuide.id) });
  });

  r.get("/style-guides/:styleGuideId/export", async (c) => {
    const id = c.req.param("styleGuideId");
    return c.json({ definition: await exportStyleGuideDefinition(ctx, id) });
  });

  r.put("/style-guides/:styleGuideId", async (c) => {
    const id = c.req.param("styleGuideId");
    requireStyleGuide(id);
    const body = await jsonBody(c, UpdateStyleGuideRequest);
    const styleGuide = ctx.db.transaction(
      () => updateStyleGuide(ctx, c.var.user, requireStyleGuide(id), body),
      "immediate",
    )();
    return c.json({ styleGuide });
  });

  r.delete("/style-guides/:styleGuideId", (c) => {
    const id = c.req.param("styleGuideId");
    ctx.db.transaction(() => deleteStyleGuide(ctx, requireStyleGuide(id), c.var.user), "immediate")();
    return c.json({});
  });

  // Design or update a style guide in chat. Like skill edits, borrows the most recent live project to run on a host
  // while staying completely out of that project's conversation and queue.
  r.post("/style-guides/:styleGuideId/edit", async (c) => {
    const id = c.req.param("styleGuideId");
    const body = await jsonBody(c, EditStyleGuideRequest);
    const user = c.var.user;
    const task = ctx.db.transaction(() => {
      const guide = requireStyleGuide(id);
      const running = latestStyleGuideEdit(ctx, guide.id);
      if (running && !FINISHED_TASK.has(running.state)) {
        throw conflict("style_guide_edit_running", "Scarlet is already updating this style.");
      }
      const home = ctx.db
        .prepare("SELECT id FROM projects WHERE deleted_at IS NULL ORDER BY updated_at DESC LIMIT 1")
        .get() as { id: string } | undefined;
      if (!home) throw conflict("no_project", "Create a project first. Scarlet runs its requests from one.");
      const known = new Set(guide.assets.map(a => a.id));
      const attachments = body.attachments?.filter(a => known.has(a.id));
      if (!body.prompt && !attachments?.length) {
        throw badRequest("empty_prompt", "Describe a look or attach a file.");
      }
      const task = createTask(ctx, {
        projectId: home.id,
        kind: "style_guide_edit",
        agent: body.agent ?? ctx.settings().defaultAgent,
        model: body.model,
        effort: body.effort,
        fast: body.fast,
        serviceTier: body.serviceTier,
        instruction: body.prompt,
        context: {
          styleGuideId: guide.id,
          ...(attachments?.length && { attachments }),
        },
        createdBy: actorFor(user),
      });
      const detail = body.prompt
        ? quote(body.prompt, 120)
        : quote(attachments!.map(a => a.name).join(", "), 120);
      logActivity(ctx, {
        projectId: null,
        actor: actorFor(user),
        type: "style_guide.edit_requested",
        summary: `${user.name} asked ${agentName(task.agent)} to update @${guide.name}: ${detail}`,
        data: { styleGuideId: guide.id, taskId: task.id },
      });
      return task;
    }, "immediate")();
    return c.json({ task }, 201);
  });

  // Save updated style guide sections from an authorized style_guide_edit task.
  r.post("/projects/:id/tasks/:taskId/style-guide-edit", async (c) => {
    const body = await jsonBody(c, TaskStyleGuideDraft.extend({ styleGuideId: z.string(), hostId: z.string() }).strict());
    if (
      body.description === undefined &&
      body.instructions === undefined &&
      body.captionStyle === undefined &&
      body.transitions === undefined &&
      body.graphics === undefined &&
      body.sounds === undefined &&
      body.colorLook === undefined
    ) {
      throw badRequest("empty_update", "Provide at least one style guide field to update.");
    }
    const projectId = c.req.param("id");
    const styleGuide = ctx.db.transaction(() => {
      const task = ctx.repos.tasks.get(c.req.param("taskId"));
      if (!task || task.projectId !== projectId) throw notFound("style guide task");
      const target = styleGuideEditTarget(task, projectId);
      if (!target || task.createdBy.id !== c.var.user.id || target.styleGuideId !== body.styleGuideId || target.hostId !== body.hostId) {
        throw forbidden("This task is not authorized to change this style guide.");
      }
      requireActiveAttempt(ctx, requestAttempt(c.req.raw), projectId, task.id);
      const guide = requireStyleGuide(target.styleGuideId);
      const resolvedGraphics = body.graphics?.map(item => {
        const existing = guide.graphics.find(g => g.id === item.id);
        const merged = !item.assetId && !item.html?.trim() && existing
          ? { ...item, ...(existing.assetId && { assetId: existing.assetId }), ...(existing.html && { html: existing.html }) }
          : item;
        const parsed = StyleGuideGraphic.safeParse(merged);
        if (!parsed.success) {
          throw badRequest("invalid_graphic", `Graphic "${item.name}" (${item.id}) needs an attached file (assetId) or HTML source (html).`);
        }
        return parsed.data;
      });
      const saved = updateStyleGuide(
        ctx,
        c.var.user,
        guide,
        {
          ...(body.description !== undefined && { description: body.description }),
          ...(body.instructions !== undefined && { instructions: body.instructions }),
          ...(body.captionStyle !== undefined && { captionStyle: body.captionStyle }),
          ...(body.transitions !== undefined && { transitions: body.transitions }),
          ...(resolvedGraphics !== undefined && { graphics: resolvedGraphics }),
          ...(body.sounds !== undefined && { sounds: body.sounds }),
          ...(body.colorLook !== undefined && { colorLook: body.colorLook }),
        },
        { author: { type: "agent", id: task.agent, name: task.agent, model: task.model } },
      );
      saveTask(ctx, { ...task, resultStyleGuideId: saved.id });
      return saved;
    }, "immediate")();
    return c.json({ styleGuide });
  });

  // Save or clear a style guide's custom design preview background from an authorized style_guide_edit task.
  r.post("/projects/:id/tasks/:taskId/style-guide-preview-backdrop", async (c) => {
    const body = await jsonBody(c, z.object({
      styleGuideId: z.string(),
      hostId: z.string(),
      action: z.enum(["set", "clear"]),
      projectId: z.string().min(1).optional(),
      mediaId: z.string().min(1).optional(),
      assetId: z.string().min(1).optional(),
      time: z.number().nonnegative().max(86400).optional(),
      mode: z.enum(["video", "image"]).optional(),
    }).strict());
    const projectId = c.req.param("id");
    const task = ctx.repos.tasks.get(c.req.param("taskId"));
    if (!task || task.projectId !== projectId) throw notFound("style guide task");
    const target = styleGuideEditTarget(task, projectId);
    if (!target || task.createdBy.id !== c.var.user.id || target.styleGuideId !== body.styleGuideId || target.hostId !== body.hostId) {
      throw forbidden("This task is not authorized to change this style guide.");
    }
    requireActiveAttempt(ctx, requestAttempt(c.req.raw), projectId, task.id);
    const author = { type: "agent" as const, id: task.agent, name: task.agent, model: task.model };
    const styleGuide = body.action === "clear"
      ? ctx.db.transaction(() => clearStyleGuidePreviewBackdrop(ctx, c.var.user, target.styleGuideId, { author }), "immediate")()
      : await setStyleGuidePreviewBackdrop(
          ctx,
          c.var.user,
          target.styleGuideId,
          {
            kind: "request",
            body: {
              ...(body.projectId && { projectId: body.projectId }),
              ...(body.mediaId && { mediaId: body.mediaId }),
              ...(body.assetId && { assetId: body.assetId }),
              ...(body.time !== undefined && { time: body.time }),
              ...(body.mode && { mode: body.mode }),
            },
          },
          { signal: AbortSignal.any([ctx.shutdown, c.req.raw.signal]), author },
        );
    // Changing the design preview backdrop is an intermediate step, not the finished style edit;
    // keep `resultStyleGuideId` unset so an interruption here still resumes the rest of the edit.
    return c.json({ styleGuide });
  });

  // Import a built-in starter SFX or style guide sound effect into a project's media library.
  r.post("/projects/:id/media/from-style-sound", async (c) => {
    const projectId = c.req.param("id");
    requireProjectHeader(ctx, projectId);
    const attempt = requestAttempt(c.req.raw);
    requireProjectLocalPauseTarget(ctx, attempt, projectId);
    const body = await jsonBody(c, ImportStyleGuideSoundRequest);
    const imported = await importStyleGuideSoundToProject(ctx, projectId, c.var.user, body, {
      signal: AbortSignal.any([ctx.shutdown, c.req.raw.signal]),
      checkAttempt: () => { requireProjectLocalPauseTarget(ctx, attempt, projectId); },
    });
    return c.json(imported, 201);
  });

  // Import a reusable graphic, sting, overlay, intro/outro, or sound effect from a style guide into a project's media library.
  r.post("/projects/:id/media/from-style-media", async (c) => {
    const projectId = c.req.param("id");
    requireProjectHeader(ctx, projectId);
    const attempt = requestAttempt(c.req.raw);
    requireProjectLocalPauseTarget(ctx, attempt, projectId);
    const body = await jsonBody(c, ImportStyleGuideMediaRequest);
    const imported = await importStyleGuideMediaToProject(ctx, projectId, c.var.user, body, {
      signal: AbortSignal.any([ctx.shutdown, c.req.raw.signal]),
      checkAttempt: () => { requireProjectLocalPauseTarget(ctx, attempt, projectId); },
    });
    return c.json(imported, 201);
  });

  // -- assets ---------------------------------------------------------------

  r.post("/style-guides/:styleGuideId/assets", async (c) => {
    const id = c.req.param("styleGuideId");
    requireStyleGuide(id);
    const tooLarge = () => new HttpError(413, "attachment_too_large", `A file can be up to ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB.`);
    if (c.req.header("content-type")?.startsWith("application/json")) {
      const body = await jsonBody(c, z.union([
        z.object({ path: z.string().min(1).max(4096) }),
        z.object({ mediaId: z.string().min(1) }),
        z.object({ projectId: z.string().min(1), attachmentId: z.string().min(1).max(128) }),
        z.object({ projectId: z.string().min(1), lutFile: z.string().min(1).max(4096) }),
      ]));
      if ("path" in body) requireLibraryPathAccess(c);
      let attachmentPath: string | undefined;
      if ("attachmentId" in body) {
        const project = requireProjectHeader(ctx, body.projectId);
        const found = await findAttachment(ctx, project.id, body.attachmentId);
        if (found) attachmentPath = await fileInDirectoryAsync(ctx.paths.attachments(project.id), found.path);
        if (!attachmentPath) throw notFound("project attachment");
      }
      const media = "mediaId" in body ? requireMedia(ctx, body.mediaId) : undefined;
      const lut = "lutFile" in body
        ? resolveLutFile(body.lutFile, ctx.paths.media(requireProjectHeader(ctx, body.projectId).id), ctx.paths.lutRoots)
        : undefined;
      if ("lutFile" in body && (!lut || !/\.(cube|3dl)$/i.test(lut))) throw notFound("LUT file");
      const path = media
        ? await resolveMediaFileAsync(ctx.paths.media(media.projectId), media)
        : lut ?? attachmentPath ?? ("path" in body ? body.path : undefined);
      if (!path) throw notFound("source file");
      const info = isAbsolute(path) ? await stat(path).catch(() => null) : null;
      if (!info?.isFile()) throw notFound("file");
      if (info.size > MAX_ATTACHMENT_BYTES) throw tooLarge();
      const assetFileName = media?.name ?? (lut ? basename(lut).replace(/-[0-9a-f]{10}(\.(?:cube|3dl))$/i, "$1") : basename(path));
      const saved = await saveStyleGuideAsset(ctx, id, assetFileName, createReadStream(path), mimeFor(path) ?? (media ? mimeFor(media.name) : undefined), c.req.raw.signal);
      return c.json(saved, 201);
    }
    if (Number(c.req.header("content-length")) > MAX_ATTACHMENT_BYTES + 64 * 1024) throw tooLarge();
    try {
      for await (const part of parseMultipartRequest(c.req.raw, { maxFileSize: MAX_ATTACHMENT_BYTES, maxParts: 8 })) {
        if (part.name !== "file" || !part.isFile) continue;
        const saved = await saveStyleGuideAsset(ctx, id, part.filename || "asset", part, part.mediaType, c.req.raw.signal);
        return c.json(saved, 201);
      }
    } catch (error) {
      multipartError(error, { tooLarge, invalid: () => badRequest("bad_upload", "Incomplete or invalid upload. Please try again.") });
    }
    throw badRequest("missing_file", "multipart field `file` is required");
  });

  r.get("/style-guides/:styleGuideId/assets/:assetId", async (c) => {
    const id = c.req.param("styleGuideId");
    requireStyleGuide(id);
    const found = await findStyleGuideAsset(ctx, id, c.req.param("assetId"));
    if (!found) throw notFound("style guide asset");
    const contentType = found.asset.mime && found.asset.mime !== "application/octet-stream"
      ? found.asset.mime
      : contentTypeFor(found.path);
    const active = /^image\/svg\+xml|^text\/html/i.test(contentType);
    return serveOriginal(c.req.raw, found.path, {
      contentType,
      cacheControl: "private, no-cache",
      ...(active && { downloadName: found.asset.name }),
    });
  });

  r.delete("/style-guides/:styleGuideId/assets/:assetId", (c) => {
    const id = c.req.param("styleGuideId");
    const assetId = c.req.param("assetId");
    requireStyleGuide(id);
    const styleGuide = ctx.db.transaction(
      () => deleteStyleGuideAsset(ctx, c.var.user, id, assetId),
      "immediate",
    )();
    return c.json({ styleGuide });
  });

  r.post("/style-guides/:styleGuideId/assets/:assetId/read", async (c) => {
    const id = c.req.param("styleGuideId");
    requireStyleGuide(id);
    const body = await jsonBody(c, z.object({ pages: z.array(z.number().int().positive()).max(MAX_DOCUMENT_PAGES).optional() }));
    const doc = await readStyleGuideAssetDocument(
      ctx,
      id,
      c.req.param("assetId"),
      body.pages,
      AbortSignal.any([ctx.shutdown, c.req.raw.signal]),
    );
    return c.json(doc);
  });

  r.get("/style-guides/:styleGuideId/graphics/:graphicId/thumbnail", async (c) => {
    const id = c.req.param("styleGuideId");
    requireStyleGuide(id);
    const thumb = await styleGuideGraphicThumbnail(
      ctx,
      id,
      c.req.param("graphicId"),
      AbortSignal.any([ctx.shutdown, c.req.raw.signal]),
    );
    return serveOriginal(c.req.raw, thumb.path, {
      contentType: thumb.contentType,
      cacheControl: "private, no-cache",
    });
  });

  // -- live 16:9 visual preview --------------------------------------------

  r.post("/style-guides/:styleGuideId/preview", async (c) => {
    const id = c.req.param("styleGuideId");
    requireStyleGuide(id);
    const body = await jsonBody(c, StyleGuidePreviewRenderRequest, 1024 * 1024);
    const result = await renderStyleGuidePreview(
      ctx,
      id,
      body,
      AbortSignal.any([ctx.shutdown, c.req.raw.signal]),
    );
    return c.json(result);
  });

  r.get("/style-guides/:styleGuideId/preview", async (c) => {
    const id = c.req.param("styleGuideId");
    requireStyleGuide(id);
    const path = styleGuidePreviewImagePath(ctx, id);
    const info = await stat(path).catch(() => null);
    if (!info?.isFile()) throw notFound("style guide preview");
    return serveOriginal(c.req.raw, path, {
      contentType: "image/png",
      cacheControl: "private, no-cache",
    });
  });

  r.get("/style-guides/:styleGuideId/preview/source", async (c) => {
    const id = c.req.param("styleGuideId");
    return c.json(await styleGuidePreviewSource(ctx, id, AbortSignal.any([ctx.shutdown, c.req.raw.signal])));
  });

  // -- custom design preview background (photo/video or existing project clip) --

  r.post("/style-guides/:styleGuideId/preview-backdrop", async (c) => {
    const id = c.req.param("styleGuideId");
    requireStyleGuide(id);
    const signal = AbortSignal.any([ctx.shutdown, c.req.raw.signal]);
    const tooLarge = () => new HttpError(
      413,
      "attachment_too_large",
      `A preview file can be up to ${MAX_PREVIEW_BACKDROP_UPLOAD_BYTES / 1024 / 1024} MB.`,
    );

    if (c.req.header("content-type")?.startsWith("application/json")) {
      const body = await jsonBody(c, SetStyleGuidePreviewBackdropRequest);
      if (body.path !== undefined) requireLibraryPathAccess(c);
      const styleGuide = await setStyleGuidePreviewBackdrop(ctx, c.var.user, id, { kind: "request", body }, { signal });
      return c.json({ styleGuide });
    }

    if (Number(c.req.header("content-length")) > MAX_PREVIEW_BACKDROP_UPLOAD_BYTES + 64 * 1024) throw tooLarge();
    try {
      for await (const part of parseMultipartRequest(c.req.raw, { maxFileSize: MAX_PREVIEW_BACKDROP_UPLOAD_BYTES, maxParts: 8 })) {
        if (part.name !== "file" || !part.isFile) continue;
        const styleGuide = await setStyleGuidePreviewBackdrop(
          ctx,
          c.var.user,
          id,
          { kind: "upload", name: part.filename || "preview", data: part, mime: part.mediaType },
          { signal },
        );
        return c.json({ styleGuide });
      }
    } catch (error) {
      multipartError(error, { tooLarge, invalid: () => badRequest("bad_upload", "Incomplete or invalid upload. Please try again.") });
    }
    throw badRequest("missing_file", "multipart field `file` is required");
  });

  r.get("/style-guides/:styleGuideId/preview-backdrop", async (c) => {
    const id = c.req.param("styleGuideId");
    const guide = requireStyleGuide(id);
    if (!guide.previewBackdrop) throw notFound("style guide preview background");
    const requested = c.req.query("variant");
    const wantVideo = requested === "video" || (requested !== "poster" && guide.previewBackdrop.kind === "video");
    const primaryVariant = wantVideo ? "video" : "poster";
    let filePath = styleGuidePreviewBackdropPath(ctx, id, primaryVariant);
    let contentType = primaryVariant === "video" ? "video/mp4" : "image/jpeg";
    let info = await stat(filePath).catch(() => null);
    if (!info?.isFile() && primaryVariant === "video") {
      filePath = styleGuidePreviewBackdropPath(ctx, id, "poster");
      contentType = "image/jpeg";
      info = await stat(filePath).catch(() => null);
    }
    if (!info?.isFile()) throw notFound("style guide preview background");
    return serveOriginal(c.req.raw, filePath, {
      contentType,
      cacheControl: "private, no-cache",
    });
  });

  r.delete("/style-guides/:styleGuideId/preview-backdrop", (c) => {
    const id = c.req.param("styleGuideId");
    requireStyleGuide(id);
    const styleGuide = ctx.db.transaction(
      () => clearStyleGuidePreviewBackdrop(ctx, c.var.user, id),
      "immediate",
    )();
    return c.json({ styleGuide });
  });

  return r;
}
