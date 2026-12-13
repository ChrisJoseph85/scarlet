import { stat } from "node:fs/promises";
import { indexedFrameInput, logConversionOf } from "@scarlet/render";
import type { HandoffResponse, LinkedDevicesView } from "@scarlet/shared";
import { Hono, type Context } from "hono";
import { z } from "zod/v3";
import type { AppEnv } from "../auth.js";
import type { Ctx } from "../context.js";
import { AppUpdateReport } from "../devices/appUpdates.js";
import { devices, jsonRequest } from "../devices/links.js";
import { tryReuseRemoteMedia } from "../devices/mediaReuse.js";
import { approveTransfers, transferCheck } from "../devices/transferAccess.js";
import { localPath } from "../services/requestedMedia.js";
import { canBrowseVideoFolders } from "./libraryAccess.js";
import type { MediaAccess } from "./mediaImportAccess.js";
import { fileUpload, isLink } from "../devices/sends.js";
import { DeviceId } from "../devices/transport.js";
import { Id } from "../devices/files.js";
import { fromLinkedComputer } from "../devices/origin.js";
import { ReceiveVideos } from "../devices/videoRequests.js";
import { badRequest, forbidden, HttpError, notFound } from "../errors.js";
import { AnalysisCache } from "../services/analysisCache.js";
import { HandoffRequest } from "../services/handoff.js";
import { requestAttempt } from "../services/taskAttempt.js";
import { pictureLane } from "../services/pictureWork.js";
import { jsonBody, optionalNumberParam } from "./util.js";

export function deviceRoutes(ctx: Ctx, access: MediaAccess) {
  function requireLocalTool(c: Context<AppEnv>) {
    if (fromLinkedComputer() || requestAttempt(c.req.raw)) throw forbidden("Only a local tool can request a transfer.");
  }
  const r = new Hono<AppEnv>();
  // Linking computers is the desktop's. A headless engine starts no links and opens none of their paths.
  r.use("*", async (_c, next) => {
    if (ctx.options.headless) throw forbidden("A headless engine doesn't link computers.");
    await next();
  });
  const progress = new Map<string,number>();
  const sendThumbs = new AnalysisCache<Buffer>(buf => buf.length, 16 * 1024 * 1024, 3);
  // Only the native editor receives the discovery list, including computers with no link yet.
  const view = (c: Context<AppEnv>, data: LinkedDevicesView) => {
    if (c.var.editor) return c.json(data);
    const { tailnetNodeId, tailnetPeers, ...linked } = data;
    return c.json(linked);
  };
  // Bound the live Tailscale status wait so slow helper startup (such as Windows cold boot) still reports remembered peers immediately.
  r.get("/", async c => view(c, await devices(ctx).view({ maxWaitMs: 300 })));
  r.put("/tailnet-peers", async c => {
    if (!c.var.editor) throw forbidden("Only the local editor can change computer access.");
    const { id, approved } = await jsonBody(c, z.object({ id: z.string().min(1).max(256), approved: z.boolean() }));
    return view(c, await devices(ctx).setApproval(id, approved));
  });
  // Lightweight local identity (name and hardware kind) without waiting on Tailscale startup or peer probes.
  r.get("/self", async c => c.json(await devices(ctx).identity()));
  // Signing in opens Tailscale's page in the browser; the same account on each computer links them.
  r.post("/sign-in", async c => view(c, await devices(ctx).signIn()));
  r.post("/sign-out", async c => view(c, await devices(ctx).signOut()));
  // Stay awake while linked (Settings): the editor's choice, and what the desktop app polls to hold off idle sleep.
  r.put("/stay-awake", async c => view(c, await devices(ctx).setStayAwake((await jsonBody(c, z.object({ on: z.boolean() }))).on)));
  r.get("/keep-awake", c => c.json({ awake: devices(ctx).keepAwake() }));
  // This computer's desktop app says how its own update stands, and hears of a restart another computer asked for.
  r.put("/app-update", async c => c.json(devices(ctx).updates.report(await jsonBody(c, AppUpdateReport))));
  // The editor's other computers, their installed versions, and any updates ready to install.
  r.get("/updates", async c => {
    const links = devices(ctx);
    const [device, computers] = await Promise.all([links.identity(), links.updates.others()]);
    return c.json({ device, computers });
  });
  r.post("/updates/check", async c => {
    const links = devices(ctx);
    const [device, computers] = await Promise.all([links.identity(), links.updates.others(true)]);
    return c.json({ device, computers });
  });
  r.post("/updates/restart", async c => {
    const { ids, offers } = await jsonBody(c, z.object({
      ids: z.array(DeviceId).max(64).optional(),
      offers: z.array(z.object({ id: DeviceId, ready: z.string().min(1).max(64), release: z.boolean() })).max(64).optional(),
    }));
    return c.json(await devices(ctx).updates.restart(ids ?? offers?.map(offer => offer.id), offers));
  });
  r.delete("/peers/:id", async c => view(c, await devices(ctx).remove(DeviceId.parse(c.req.param("id")), c.var.editor)));
  // Reconnect on an offline computer (or one of its projects): try it now. With no id, every computer this one knows.
  r.post("/reconnect", async c => {
    const { id } = await jsonBody(c, z.object({ id: DeviceId.optional() }));
    return view(c, await devices(ctx).reconnect(id));
  });
  r.get("/projects", async c => c.json({devices:await devices(ctx).catalogs({ allowStale: c.req.query("cached") === "1" })}));
  r.get("/progress/:id", c => c.json({fraction:progress.get(c.req.param("id")) ?? 0}));
  r.post("/exports/:peer", async c => {
    const body=await jsonBody(c,z.object({renderId:Id,owner:z.string().uuid()}));
    return devices(ctx).request(DeviceId.parse(c.req.param("peer")),"/export/save",jsonRequest(body));
  });
  r.delete("/handoffs/:id",async c=>{await devices(ctx).handoffs.release(c.req.param("id")); return c.body(null,204);});
  r.get("/moves", c => c.json({moves:devices(ctx).moves.list()}));
  r.post("/moves", async c => {
    const {projectId,destination,source} = await jsonBody(c,z.object({projectId:Id,destination:DeviceId,source:DeviceId.optional()}));
    const links = devices(ctx);
    if (!source || source === links.id) return c.json(links.moves.start(projectId,destination),202);
    return links.request(source,"/move/start",jsonRequest({projectId,destination}));
  });
  r.get("/moves/:source", async c => {
    const links=devices(ctx), source=c.req.param("source");
    return source===links.id ? c.json({moves:links.moves.list()}) : links.request(DeviceId.parse(source),"/move/status");
  });
  // Incoming requests are owned by this desktop. Peer workspace routes never have access to its other links.
  r.use("/receive/*", async (c, next) => {
    if (fromLinkedComputer() || !canBrowseVideoFolders(c)) throw forbidden("Only the editor can request videos from another computer.");
    await next();
  });
  r.post("/receive", async c => {
    await devices(ctx).videoRequests.start(await jsonBody(c, ReceiveVideos), c.req.raw.signal);
    return c.json({ ok: true }, 202);
  });
  r.put("/receive/:source/:id", async c => {
    const { paused } = await jsonBody(c, z.object({ paused: z.boolean() }));
    await devices(ctx).videoRequests.change(DeviceId.parse(c.req.param("source")), z.string().uuid().parse(c.req.param("id")), c.req.raw.signal, paused);
    return c.json({ ok: true });
  });
  r.delete("/receive/:source/:id", async c => {
    await devices(ctx).videoRequests.change(DeviceId.parse(c.req.param("source")), z.string().uuid().parse(c.req.param("id")), c.req.raw.signal);
    return c.json({ ok: true });
  });
  // Poll transfers in both directions. Local outbound actions don't wait on another computer to reply.
  r.get("/sends", async c => {
    const links = devices(ctx);
    const incoming = await links.videoRequests.list();
    return c.json({ sends: [...links.sends.list(), ...incoming] });
  });
  r.post("/sends", async c => {
    const { destination, projectId, sources } = await jsonBody(c, z.object({ destination: DeviceId, projectId: Id, sources: z.array(z.string().min(1)).min(1).max(10_000) }));
    const links = devices(ctx);
    if (c.var.editor) return c.json(await links.sends.start(destination, projectId, sources, "editor"), 202);
    if (sources.every(isLink)) return c.json(await links.sends.start(destination, projectId, sources, new Map()), 202);
    requireLocalTool(c);
    const normalized = sources.map(source => isLink(source) ? source : localPath(source));
    const approvals = await approveTransfers(links, access, destination, projectId, normalized.filter(path => !isLink(path)), c.req.raw.signal);
    return c.json(await links.sends.start(destination, projectId, normalized, approvals), 202);
  });
  r.put("/sends/:id", async c => c.json(devices(ctx).sends.pause(c.req.param("id"), (await jsonBody(c, z.object({ paused: z.boolean() }))).paused)));
  r.delete("/sends/:id", c => c.json(devices(ctx).sends.cancel(c.req.param("id"))));
  // Thumbnail frame for a local file still being sent to another computer, decoded directly from this computer's disk.
  r.get("/sends/:id/items/:index/frame", async c => {
    if (c.var.standalone || fromLinkedComputer() || requestAttempt(c.req.raw)) throw forbidden("Only the local editor can preview a transfer.");
    const rawIndex = c.req.param("index");
    if (!/^\d+$/.test(rawIndex)) throw badRequest("bad_index", "Invalid file index.");
    const file = devices(ctx).sends.itemSource(c.req.param("id"), Number(rawIndex));
    if (!file) throw notFound("Transfer file");
    const info = await stat(file).catch(() => null);
    if (!info?.isFile()) throw notFound("source file");
    const w = Math.max(40, Math.min(960, Math.round(optionalNumberParam(c.req.query("w"), "w") ?? 480)));
    const key = JSON.stringify([file, info.size, info.mtimeMs, info.ctimeMs, w]);
    try {
      const bytes = await sendThumbs.get(
        key,
        shared => pictureLane(ctx).run(async signal => {
          const probed = await ctx.render.probeMedia(file, signal).catch(() => undefined);
          signal.throwIfAborted();
          if (probed && probed.kind !== "video" && probed.kind !== "image") throw notFound("Transfer frame");
          const still = probed?.kind === "image";
          const t = still || !probed ? 0 : Math.min(2, (probed.duration ?? 4) / 2);
          const hdr = probed?.color?.hdr;
          const sdrLook = probed?.color?.sdrLook;
          const log = still ? undefined : logConversionOf(probed?.color);
          const indexedMp4 = probed && !still ? await indexedFrameInput(file, probed, signal) : undefined;
          return ctx.render.extractFrame(file, t, { width: w, format: "jpeg", signal, hdr, sdrLook, log, indexedMp4, fps: probed?.fps, still });
        }, { signal: shared, thumbnail: true }),
        { signal: c.req.raw.signal },
      );
      return new Response(new Uint8Array(bytes), {
        headers: { "Content-Type": "image/jpeg", "Cache-Control": "private, max-age=3600" },
      });
    } catch (error) {
      if (c.req.raw.signal.aborted) return new Response(null, { status: 499 });
      if (error instanceof HttpError) throw error;
      throw notFound("Transfer frame");
    }
  });
  r.delete("/moves/:source/:id", async c => {
    const links=devices(ctx), id=z.string().uuid().parse(c.req.param("id")), source=c.req.param("source");
    return source===links.id ? c.json(links.moves.cancel(id)) : links.request(DeviceId.parse(source),"/move/cancel/" + id,{method:"POST"});
  });
  r.all("/to/:peer/api/*",async c => {
    const peer=DeviceId.parse(c.req.param("peer"));
    const url=new URL(c.req.url);
    const route=url.pathname.slice(("/api/devices/to/"+peer).length);
    // A proxy request arrives with the peer's workspace credential. Enforce the caller's limits here too.
    if (!canBrowseVideoFolders(c) && /^\/api\/storage\/(?:media|folder-videos)(?:\/|$)/.test(route)) {
      throw forbidden("Choose shared videos in Scarlet.");
    }
    if (route.startsWith("/api/connectors/") && !c.var.editor) throw forbidden("Only the editor can use Connectors.");
    url.search = new URLSearchParams([...url.searchParams].filter(([name]) => name !== "token")).toString();
    const media = /^\/api\/projects\/([\w-]+)\/media\/import$/.exec(route);
    const attachment = /^\/api\/projects\/([\w-]+)\/attachments$/.exec(route);
    if (c.req.method === "POST" && (media || (attachment && c.req.header("content-type")?.includes("application/json")))) {
      const input = await jsonBody(c,z.object({path:z.string().optional(),name:z.string().optional(),importId:z.string().uuid().optional(),
        deferFormat:z.boolean().optional()}).passthrough());
      if (media && input.folderVideoId !== undefined && !canBrowseVideoFolders(c)) throw forbidden("Choose shared videos in Scarlet.");
      if (!input.path) {
        const links = devices(ctx);
        const response = await links.request(peer, route, { ...jsonRequest(input), signal: c.req.raw.signal });
        if (response.ok) links.invalidateCatalog(peer);
        return response;
      }
      const { importId } = input;
      let check: ReturnType<typeof transferCheck> | undefined;
      if (!c.var.editor) {
        requireLocalTool(c);
        const project = (media ?? attachment)![1]!;
        input.path = localPath(input.path);
        const approvals = await approveTransfers(devices(ctx), access, peer, project, [input.path], c.req.raw.signal);
        check = transferCheck(ctx, peer, project, input.path, approvals.get(input.path)!);
      }
      if (media && !check) {
        const links = devices(ctx);
        const reused = await tryReuseRemoteMedia(links, peer, media[1]!, input.path, {
          name: input.name || undefined,
          importId,
          deferFormat: input.deferFormat,
          signal: c.req.raw.signal,
        }).catch(error => {
          if (c.req.raw.signal.aborted) throw error;
          if (error instanceof HttpError && (error.code === "file_changed" || error.status === 404)) throw error;
          return { reused: false as const };
        });
        if (reused.reused) {
          links.invalidateCatalog(peer);
          return c.json({ media: reused.media }, 201);
        }
      }
      let uploaded = 0;
      const upload = await fileUpload(input.path, { check, name: input.name || undefined, signal: c.req.raw.signal, onChunk: (bytes, size) => {
        uploaded += bytes;
        if (importId) progress.set(importId, uploaded / Math.max(1, size));
      } });
      const query = new URLSearchParams();
      if (input.deferFormat) query.set("deferFormat","true");
      if (importId) query.set("importId",importId);
      try {
        return await devices(ctx).request(peer,(media ? route.slice(0,-7) : route)+"?"+query,upload);
      } finally { if(importId) progress.delete(importId); }
    }
    const links=devices(ctx);
    if (route.endsWith("/handoff") && c.req.method === "POST") {
      const body = await jsonBody(c, HandoffRequest);
      const response = await links.request(peer, route + url.search, { ...jsonRequest(body), signal: c.req.raw.signal });
      if (!response.ok) return response;
      const result = await response.json() as HandoffResponse;
      if (body.includeProcessedAudio && result.processedAudio === undefined) {
        throw new HttpError(409, "handoff_update_needed", "Update Scarlet on the project computer to include processed audio.");
      }
      return links.handoffs.stage(links, peer, result, c.req.raw.signal);
    }
    const response=await links.request(peer, route+url.search,{method:c.req.method,headers:c.req.raw.headers,body:c.req.raw.body,signal:c.req.raw.signal});
    if (response.ok && c.req.method !== "GET" && c.req.method !== "HEAD" && /^\/api\/(?:projects|changes|media|notes|tasks)(?:\/|$)/.test(route)) {
      const trashed = c.req.method === "DELETE" ? /^\/api\/projects\/([\w-]+)$/.exec(route)?.[1] : undefined;
      const restored = c.req.method === "POST" && /^\/api\/projects\/[\w-]+\/restore$/.test(route);
      links.invalidateCatalog(peer, { trashed, restored });
      if (trashed) links.sends.cancelProject(peer, trashed);
    }
    return response;
  });
  return r;
}

