import { Readable } from "node:stream";
import { Hono } from "hono";
import { z } from "zod/v3";
import { ImportKitRequest, KIT_EXTENSION, KitPreference, UndoKitImportRequest } from "@scarlet/shared";
import type { AppEnv } from "../auth.js";
import type { Ctx } from "../context.js";
import { requireLibraryPathAccess } from "./libraryAccess.js";
import { safeFileName } from "../services/fileName.js";
import { importKit, inspectKit, kitChoices, makeKit } from "../services/kits.js";
import { kitHistory, undoKitImport } from "../services/kitHistory.js";
import { checkZipFits, writeZip } from "../zip.js";
import { jsonBody } from "./util.js";

const list = z.string().default("").transform(text => text.split(",").filter(Boolean));
const ExportQuery = z.object({ name: z.string().trim().min(1).max(60), items: list, preferences: list.pipe(z.array(KitPreference)) });

/** Editing kits: what can go in one, one saved as a file, and one reviewed and brought in. */
export function kitRoutes(ctx: Ctx) {
  const r = new Hono<AppEnv>();

  r.get("/kits/library", (c) => c.json(kitChoices(ctx)));

  r.get("/kits/history", c => c.json({ imports: kitHistory(ctx) }));
  r.post("/kits/history/:id/undo", async c => {
    const { items } = await jsonBody(c, UndoKitImportRequest);
    undoKitImport(ctx, c.var.user, c.req.param("id"), items);
    return c.json({ imports: kitHistory(ctx) });
  });

  // A file the desktop app saves where the editor picked, as it does an exported video.
  r.get("/kits/export", async (c) => {
    const opts = ExportQuery.parse(c.req.query());
    const entries = await makeKit(ctx, opts);
    // Too large is said as the answer, not as a download that stops part-way.
    checkZipFits(entries);
    const body = Readable.toWeb(Readable.from(writeZip(entries))) as ReadableStream<Uint8Array>;
    return new Response(body, { headers: { "Content-Type": "application/zip", "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(safeFileName(opts.name) + KIT_EXTENSION)}` } });
  });

  // Both the preview and the import open a local file chosen in the desktop.
  r.use("/kits/inspect", async (c, next) => { requireLibraryPathAccess(c); await next(); });
  r.use("/kits/import", async (c, next) => { requireLibraryPathAccess(c); await next(); });
  r.post("/kits/inspect", async (c) => c.json(await inspectKit(ctx, (await jsonBody(c, z.object({ path: z.string().min(1).max(4096) }))).path)));

  r.post("/kits/import", async (c) => c.json(await importKit(ctx, c.var.user, await jsonBody(c, ImportKitRequest), AbortSignal.any([ctx.shutdown, c.req.raw.signal]))));

  return r;
}
