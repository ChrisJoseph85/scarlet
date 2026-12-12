import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { z } from "zod/v3";
import { canImportRequestedMedia, MediaPreferenceRequest, type MediaPreferencePrompt, type WsEvent } from "@scarlet/shared";
import { requestMediaPreferences } from "../services/mediaPreferences.js";
import { checkedFile, importApprovedMedia } from "../services/approvedMedia.js";
import type { AppEnv } from "../auth.js";
import type { Ctx } from "../context.js";
import { now } from "../db.js";
import { fromLinkedComputer } from "../devices/origin.js";
import { badRequest, forbidden, notFound, HttpError } from "../errors.js";
import { headlessImportFile, refuseHeadlessPath } from "../headless.js";
import { fileIdentity, localMediaPath, requestedMedia, requestedSearch } from "../services/requestedMedia.js";
import { relinkMedia } from "../services/ingest.js";
import { requestAttempt, requireProjectLocalPauseTarget } from "../services/taskAttempt.js";
import { jsonBody, requireMedia, requireProjectHeader } from "./util.js";

const decision = z.object({ decision: z.enum(["deny", "once", "folder"]) }).strict();
type Decision = z.infer<typeof decision>["decision"];
type Details = { projectId: string; projectName: string } & (
  { folder: string; files: string[]; destination?: string; relink?: string; search?: string[] } | { preferences: MediaPreferencePrompt }
);
type Prompt = Details & { id: string; expiresAt: number };

const searchBody = z.object({
  folder: z.string().trim().min(1).max(32767),
  terms: z.array(z.string().trim().min(1).max(128)).min(1).max(12),
}).strict();

export function mediaImportAccessRoutes(ctx: Ctx) {
  const r = new Hono<AppEnv>();
  const matches = requestedMedia(ctx);
  const pending = new Map<string, { prompt: Prompt; finish: (answer: Decision) => void; settled?: Promise<void> }>();
  const changed = () => ctx.bus.publish({ type: "media_import_access.updated" });
  const editor: MiddlewareHandler<AppEnv> = async (c, next) => {
    if (!c.var.editor) throw forbidden("Only the editor on this computer can manage folder access.");
    await next();
  };

  function ask(details: Details, signal: AbortSignal, settled?: Promise<void>) {
    if (pending.size >= 12) throw new HttpError(429, "too_many_requests", "Wait for the editor to review the pending requests.");
    const id = randomUUID();
    const prompt = { id, ...details, expiresAt: Date.now() + 45_000 };
    return new Promise<Decision>(resolve => {
      const cancel = () => finish("deny");
      const timer = setTimeout(cancel, 45_000);
      function finish(answer: Decision) {
        if (!pending.delete(id)) return;
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
        resolve(Date.now() < prompt.expiresAt ? answer : "deny");
        changed();
      }
      pending.set(id, { prompt, finish, settled });
      if (signal.aborted) return cancel();
      signal.addEventListener("abort", cancel, { once: true });
      changed();
    });
  }

  r.get("/media-import-access", editor, c => {
    const grants = ctx.db.prepare(`SELECT g.id, g.project_id AS projectId, p.name AS projectName, g.folder
      FROM media_import_grants g JOIN projects p ON p.id = g.project_id ORDER BY p.name, g.folder`).all();
    grants.push(...ctx.db.prepare(`SELECT id, project_id AS projectId, project_name AS projectName, destination, folder
      FROM transfer_grants ORDER BY destination, project_name, folder`).all());
    return c.json({ pending: Array.from(pending.values(), entry => entry.prompt), grants });
  });

  r.post("/media-import-access/requests/:id", editor, async c => {
    const body = await jsonBody(c, decision);
    const entry = pending.get(c.req.param("id"));
    if (!entry) throw notFound("import request");
    if (body.decision === "folder" && ("preferences" in entry.prompt || entry.prompt.search)) throw forbidden("This request cannot grant lasting folder access.");
    entry.finish(body.decision);
    // The editor waits for this response on quit. Approval can still require a provider check before saving.
    if (body.decision === "once") await entry.settled;
    return c.json({ ok: true });
  });

  r.post("/projects/:id/media-preferences", async c => {
    if (ctx.options.headless) throw forbidden("Changing media preferences requires the desktop editor’s approval.");
    if (fromLinkedComputer() || requestAttempt(c.req.raw) || c.var.editor) throw forbidden("Only a local external tool can request media preferences.");
    const project = requireProjectHeader(ctx, c.req.param("id"));
    const body = await jsonBody(c, MediaPreferenceRequest, 4096);
    const signal = AbortSignal.any([c.req.raw.signal, ctx.projectSignal(project.id), ctx.shutdown]);
    let finish!: () => void;
    const settled = new Promise<void>(resolve => { finish = resolve; });
    try {
      return c.json(await requestMediaPreferences(ctx, body, async preferences =>
        await ask({ projectId: project.id, projectName: project.name, preferences }, signal, settled) === "once", signal));
    } finally { finish(); }
  });

  r.delete("/media-import-access/grants/:id", editor, c => {
    ctx.db.prepare("DELETE FROM media_import_grants WHERE id = ?").run(c.req.param("id"));
    ctx.db.prepare("DELETE FROM transfer_grants WHERE id = ?").run(c.req.param("id"));
    changed();
    return c.json({ ok: true });
  });

  async function authorize(project: { id: string; name: string }, path: string, request: Request, relink?: string) {
    const folder = dirname(path);
    const signal = AbortSignal.any([request.signal, ctx.projectSignal(project.id), ctx.shutdown]);
    // With no desktop app there is nobody to ask: the folder the operator started the engine with is the approval.
    if (ctx.options.headless) {
      const identity = await headlessImportFile(ctx.options.headless, path);
      return checkedFile(path, identity, () => {
        if (signal.aborted) throw new HttpError(408, "import_cancelled", "The import was cancelled.");
      });
    }
    const grant = () => (ctx.db.prepare("SELECT id FROM media_import_grants WHERE project_id = ? AND folder = ?")
      .get(project.id, folder) as { id: string } | undefined)?.id;
    let permission = grant();
    const answer = permission ? "folder" : await ask({ projectId: project.id, projectName: project.name, folder, files: [basename(path)], relink }, signal);
    if (answer === "deny" || signal.aborted) throw forbidden("Import not approved. Ask the editor to allow the file or its folder in Scarlet and retry.");
    // No disk probes before consent. Validate every file, including repeats, before returning a cached result.
    const { importId, info } = await fileIdentity(path);
    if (answer === "folder" && !permission && !signal.aborted) {
      requireProjectHeader(ctx, project.id);
      ctx.db.prepare("INSERT OR IGNORE INTO media_import_grants(id, project_id, folder) VALUES (?, ?, ?)").run(randomUUID(), project.id, folder);
      permission = grant();
      changed();
    }
    const check = () => {
      if (signal.aborted) throw new HttpError(408, "import_cancelled", "The import was cancelled.");
      if (answer === "folder" && (!permission || grant() !== permission)) throw forbidden("Folder access revoked.");
    };
    return checkedFile(path, { importId, info }, check);
  }

  function chatRequest(c: Context<AppEnv>, projectId: string) {
    const attempt = requestAttempt(c.req.raw);
    if (!attempt || fromLinkedComputer() || c.var.standalone) throw forbidden("Only a local chat request can search for media.");
    const project = requireProjectHeader(ctx, projectId);
    const signal = AbortSignal.any([c.req.raw.signal, ctx.projectSignal(projectId), ctx.shutdown]);
    function check() {
      if (signal.aborted) throw new HttpError(408, "import_cancelled", "The request was cancelled.");
      const task = requireProjectLocalPauseTarget(ctx, attempt, projectId);
      if (!task || !canImportRequestedMedia(task)) throw forbidden("Only a local chat request can search for media.");
      return task;
    }
    return { task: check(), check, project, signal };
  }

  r.post("/projects/:id/media/find-local", async c => {
    const body = await jsonBody(c, z.union([searchBody, z.object({}).strict()]));
    const { project, task, signal, check } = chatRequest(c, c.req.param("id"));
    if (!("folder" in body)) return c.json(matches.previous(task));
    const search = requestedSearch(ctx, task, body.folder, body.terms);
    // A stopped request must not leave a permission dialog waiting above another project.
    const stopped = new AbortController();
    const updated = (event: WsEvent) => {
      if (event.type === "task.updated" && event.task.id === task.id &&
          (event.task.startedAt !== task.startedAt || !canImportRequestedMedia(event.task))) stopped.abort();
    };
    const lifetime = AbortSignal.any([signal, stopped.signal]);
    ctx.bus.on("ws", updated);
    try {
      const decision = await ask({ projectId: project.id, projectName: project.name,
        folder: search.folder, files: [], search: search.terms }, lifetime);
      if (decision !== "once") {
        matches.forget(task);
        throw forbidden("Media search was not approved. Do not retry without a new request from the editor.");
      }
      return c.json(await matches.find(task, search, lifetime, check));
    } finally {
      ctx.bus.off("ws", updated);
    }
  });

  r.post("/projects/:id/media/import-match", async c => {
    const { matchId } = await jsonBody(c, z.object({ matchId: z.string().uuid() }).strict());
    const { project, task, check } = chatRequest(c, c.req.param("id"));
    const source = matches.lookup(task, matchId);
    const identity = await fileIdentity(source.path);
    if (identity.importId !== source.importId || identity.info.nlink !== 1) {
      throw forbidden("This file changed after the search. Find it again before importing.");
    }
    await access(source.path, constants.R_OK).catch(() => { throw forbidden("Scarlet cannot read the selected file. Check its permissions."); });
    const file = checkedFile(source.path, identity, () => { matches.lookup(check(), matchId); });
    const result = await importApprovedMedia(ctx, project, file, c.var.user.id,
      { by: "human", name: c.var.user.name, taskId: task.id, createdAt: now() }).catch(error => {
        // Copy and decoder errors can include the source or private library path.
        if (error instanceof HttpError && error.code !== "probe_failed") throw error;
        throw badRequest("import_failed", "Scarlet couldn’t import the selected file. Check that it’s readable and in a supported media format.");
      });
    // Keep paths and storage details inside the engine, even for linked originals.
    const { id, name, kind, duration, status, missing, transcriptId } = result.media;
    return c.json({ media: { id, name, kind, duration, status, missing, transcriptId },
      deduplicatedFrom: result.deduplicatedFrom }, result.deduplicatedFrom ? 200 : 201);
  });

  r.put("/projects/:id/media/:mediaId/relink", async c => {
    const project = requireProjectHeader(ctx, c.req.param("id"));
    // A search authorizes adding the selected originals only. Replacing an existing source by
    // arbitrary path would bypass the editor's decision, including a denied search.
    if (fromLinkedComputer() || requestAttempt(c.req.raw)) throw forbidden("Only the editor or an approved external client can relink a local file.");
    // Relinking reads the file in place for as long as the media is used. A headless client imports a copy instead.
    refuseHeadlessPath(ctx);
    const { path } = await jsonBody(c, z.object({ path: z.string().min(1) }));
    const id = c.req.param("mediaId");
    const access = c.var.standalone ? await authorize(project, localMediaPath(path), c.req.raw, requireMedia(ctx, id, project.id).name) : undefined;
    const media = await relinkMedia(ctx, project.id, id, path, c.var.user, access?.verify);
    return c.json({ media });
  });

  r.post("/projects/:id/media/import-local", async c => {
    if (fromLinkedComputer() || requestAttempt(c.req.raw)) throw forbidden("Only a local external client can request a file import.");
    const project = requireProjectHeader(ctx, c.req.param("id"));
    const path = localMediaPath((await jsonBody(c, z.object({ path: z.string().min(1).max(32767) }).strict())).path);
    const file = await authorize(project, path, c.req.raw);
    const result = await importApprovedMedia(ctx, project, file, c.var.user.id, { by: "agent", name: "External agent", createdAt: now() });
    return c.json(result, result.deduplicatedFrom ? 200 : 201);
  });

  return { routes: r, ask, changed };
}

export type MediaAccess = ReturnType<typeof mediaImportAccessRoutes>;
