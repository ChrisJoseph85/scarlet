import { parseMultipartRequest } from "@remix-run/multipart-parser/future";
import { readFile, stat } from "node:fs/promises";
import { basename, isAbsolute } from "node:path";
import { Hono } from "hono";
import { z } from "zod/v3";
import type { AppEnv } from "../auth.js";
import type { Ctx } from "../context.js";
import { linkedDevices } from "../devices/links.js";
import { badRequest, HttpError, notFound } from "../errors.js";
import { requireLibraryPathAccess } from "./libraryAccess.js";
import { deleteLut, importLut, listLuts, MAX_LUT_BYTES } from "../services/luts.js";
import { jsonBody, multipartError } from "./util.js";

const ImportBody = z.object({ path: z.string().min(1).max(4096), name: z.string().trim().min(1).max(120).optional() });

/** LUTs saved for every project: the list, a file brought in (picked or dropped), and one removed. */
export function lutRoutes(ctx: Ctx) {
  const r = new Hono<AppEnv>();
  const tooLarge = () => new HttpError(413, "lut_too_large", `A LUT can be up to ${MAX_LUT_BYTES / 1024 / 1024} MB.`);

  r.get("/luts", (c) => c.json({ luts: listLuts(ctx) }));

  r.post("/luts/import", async (c) => {
    if (c.req.header("content-type")?.startsWith("application/json")) {
      requireLibraryPathAccess(c);
      const body = await jsonBody(c, ImportBody);
      const file = body.path, filename = basename(file);
      const info = isAbsolute(file) ? await stat(file).catch(() => null) : null;
      if (!info?.isFile()) throw notFound("file");
      if (info.size > MAX_LUT_BYTES) throw tooLarge();
      // Refused before the file is read: only a LUT's own kind of file is opened from a path.
      if (!/\.(cube|3dl)$/i.test(filename)) throw badRequest("bad_lut", "A LUT is a .cube or .3dl file.");
      const lut = await importLut(ctx, { filename: filename, text: await readFile(file, "utf8"), name: body.name });
      linkedDevices(ctx)?.library.notifyLocalChange();
      return c.json({ lut }, 201);
    }
    if (Number(c.req.header("content-length")) > MAX_LUT_BYTES + 64 * 1024) throw tooLarge();
    let name: string | undefined;
    let filePart: { filename: string; text: string } | undefined;
    try {
      for await (const part of parseMultipartRequest(c.req.raw, { maxFileSize: MAX_LUT_BYTES, maxParts: 4 })) {
        if (part.name === "name" && !part.isFile) name = (await part.text()).trim().slice(0, 120) || undefined;
        else if (part.name === "file" && part.isFile) filePart = { filename: part.filename || "look.cube", text: await part.text() };
      }
    } catch (error) {
      multipartError(error, { tooLarge, invalid: () => badRequest("bad_upload", "Incomplete or invalid upload. Please try again.") });
    }
    if (!filePart) throw badRequest("missing_file", "multipart field `file` is required");
    const lut = await importLut(ctx, { ...filePart, name });
    linkedDevices(ctx)?.library.notifyLocalChange();
    return c.json({ lut }, 201);
  });

  r.delete("/luts/:lutId", async (c) => {
    await deleteLut(ctx, c.req.param("lutId"));
    linkedDevices(ctx)?.library.notifyLocalChange();
    return c.json({});
  });

  return r;
}
