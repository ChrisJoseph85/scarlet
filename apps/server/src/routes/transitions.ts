import { parseMultipartRequest } from "@remix-run/multipart-parser/future";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, isAbsolute } from "node:path";
import { Hono } from "hono";
import { z } from "zod/v3";
import { TransitionPackMode } from "@scarlet/timeline";
import type { AppEnv } from "../auth.js";
import type { Ctx } from "../context.js";
import { linkedDevices } from "../devices/links.js";
import { badRequest, HttpError, notFound } from "../errors.js";
import { requireLibraryPathAccess } from "./libraryAccess.js";
import { serveOriginal } from "../files.js";
import {
  deleteTransitionPack, getTransitionPack, importTransitionPack, listTransitionPacks, MAX_TRANSITION_PACK_BYTES, transitionPackExtension,
} from "../services/transitions.js";
import { jsonBody, multipartError } from "./util.js";

const ImportPathBody = z.object({
  path: z.string().min(1).max(4096),
  name: z.string().trim().min(1).max(120).optional(),
  mode: TransitionPackMode.optional(),
});

export function transitionRoutes(ctx: Ctx) {
  const r = new Hono<AppEnv>();

  r.get("/transitions", (c) => {
    return c.json({ packs: listTransitionPacks(ctx) });
  });

  r.post("/transitions/import", async (c) => {
    const tooLarge = () => new HttpError(413, "transition_pack_too_large", `A transition file can be up to ${MAX_TRANSITION_PACK_BYTES / 1024 / 1024} MB.`);
    if (c.req.header("content-type")?.startsWith("application/json")) {
      requireLibraryPathAccess(c);
      const body = await jsonBody(c, ImportPathBody);
      const info = isAbsolute(body.path) ? await stat(body.path).catch(() => null) : null;
      if (!info?.isFile()) throw notFound("file");
      if (info.size > MAX_TRANSITION_PACK_BYTES) throw tooLarge();
      // Refused here, before the file is opened: a stream nobody reads keeps its file open.
      transitionPackExtension(body.path);
      const pack = await importTransitionPack(ctx, {
        filename: basename(body.path),
        stream: createReadStream(body.path),
        name: body.name,
        mode: body.mode,
      }, c.req.raw.signal);
      linkedDevices(ctx)?.library.notifyLocalChange();
      return c.json({ pack }, 201);
    }
    if (Number(c.req.header("content-length")) > MAX_TRANSITION_PACK_BYTES + 64 * 1024) throw tooLarge();
    let name: string | undefined;
    let mode: z.infer<typeof TransitionPackMode> | undefined;
    let filePart: { filename: string; bytes: Uint8Array } | undefined;
    try {
      for await (const part of parseMultipartRequest(c.req.raw, { maxFileSize: MAX_TRANSITION_PACK_BYTES, maxParts: 8 })) {
        if (part.name === "name" && !part.isFile) {
          const text = (await part.text()).trim();
          if (text) name = text.slice(0, 120);
        } else if (part.name === "mode" && !part.isFile) {
          const parsed = TransitionPackMode.safeParse((await part.text()).trim());
          if (parsed.success) mode = parsed.data;
        } else if (part.name === "file" && part.isFile) {
          filePart = { filename: part.filename || "transition.mov", bytes: await part.bytes() };
        }
      }
    } catch (error) {
      multipartError(error, { tooLarge, invalid: () => badRequest("bad_upload", "Incomplete or invalid upload. Please try again.") });
    }
    if (!filePart) throw badRequest("missing_file", "multipart field `file` is required");
    async function* singleChunk(data: Uint8Array) { yield data; }
    const pack = await importTransitionPack(ctx, {
      filename: filePart.filename,
      stream: singleChunk(filePart.bytes),
      name,
      mode,
    }, c.req.raw.signal);
    linkedDevices(ctx)?.library.notifyLocalChange();
    return c.json({ pack }, 201);
  });

  r.delete("/transitions/:packId", async (c) => {
    await deleteTransitionPack(ctx, c.req.param("packId"));
    linkedDevices(ctx)?.library.notifyLocalChange();
    return c.json({});
  });

  r.get("/transitions/:packId/media", async (c) => {
    const found = getTransitionPack(ctx, c.req.param("packId"));
    if (!found) throw notFound("transition pack");
    const ext = found.file.toLowerCase();
    const contentType = ext.endsWith(".webm") ? "video/webm" : ext.endsWith(".mov") ? "video/quicktime" : "video/mp4";
    return serveOriginal(c.req.raw, found.file, {
      contentType,
      cacheControl: "private, max-age=3600",
    });
  });

  return r;
}
