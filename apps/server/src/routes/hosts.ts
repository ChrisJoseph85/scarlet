import { Hono } from "hono";
import { z } from "zod/v3";
import { AgentAvailability, RegisterHostRequest, type AgentHost } from "@scarlet/shared";
import { newId } from "@scarlet/timeline";
import type { AppEnv } from "../auth.js";
import type { Ctx } from "../context.js";
import { now } from "../db.js";
import { waitFor } from "../events.js";
import { claimTask } from "../services/taskQueue.js";
import { prefetchDialoguePass } from "../services/dialoguePrefetch.js";
import { jsonBody, requireScoped } from "./util.js";

const ONLINE_WINDOW_MS = 90_000;

export function hostRoutes(ctx: Ctx) {
  const r = new Hono<AppEnv>();

  function withOnline(h: AgentHost): AgentHost {
    const seen = h.lastSeenAt ? Date.parse(h.lastSeenAt) : 0;
    return { ...h, online: Date.now() - seen < ONLINE_WINDOW_MS };
  }

  const requireHost = (hostId: string) => requireScoped(ctx.repos.hosts, "host", hostId);

  /** `announce`: tell the window. A check-in that changes nothing it shows is saved without a word. */
  function save(host: AgentHost, announce = true): AgentHost {
    const saved = ctx.repos.hosts.put(host);
    const out = withOnline(saved);
    if (announce) ctx.bus.publish({ type: "host.updated", host: out });
    return out;
  }

  function seen(host: AgentHost): AgentHost {
    const fresh = ctx.repos.hosts.seen(host);
    if (!withOnline(host).online) ctx.bus.publish({ type: "host.updated", host: fresh });
    return fresh;
  }

  r.post("/hosts/register", async (c) => {
    const body = await jsonBody(c, RegisterHostRequest);
    // Re-registering the same host name for the same user reuses the id.
    const existing = ctx.repos.hosts.select("user_id = ?", [c.var.user.id]).find((h) => h.name === body.name && h.platform === body.platform);
    const host = save({
      id: existing?.id ?? newId("host"),
      userId: c.var.user.id,
      name: body.name,
      platform: body.platform,
      agents: body.agents,
      online: true,
      lastSeenAt: now(),
    });
    return c.json({ host }, existing ? 200 : 201);
  });

  r.post("/hosts/:hostId/heartbeat", async (c) => {
    const body = await jsonBody(c, z.object({ agents: z.array(AgentAvailability).optional(), running: z.array(z.string()).optional() }));
    const host = requireHost(c.req.param("hostId"));
    // The window reads a host's assistants and whether it is online. A heartbeat every 30 s that changes neither
    // was half of everything the socket sent it (5,238 of 10,937 events over two days, 2026-11-25).
    if (body.agents) {
      save({ ...host, agents: body.agents, lastSeenAt: now(), online: true }, !withOnline(host).online || JSON.stringify(body.agents) !== JSON.stringify(host.agents));
    } else {
      seen(host);
    }
    // An older host only reports its presence. Current hosts renew exactly the jobs they own.
    const running = body.running ? JSON.stringify(body.running) : null;
    ctx.db.prepare(`UPDATE tasks SET worker_seen_at = ? WHERE host_id = ? AND state IN ('claimed','running')
      AND (? IS NULL OR id IN (SELECT value FROM json_each(?)))`)
      .run(now(), host.id, running, running);
    // A cancellation or timeout/superseded recovery may have happened while the host was disconnected, or in another engine.
    const cancelled = body.running?.length ? ctx.db.prepare(`SELECT id FROM tasks WHERE state IN ('cancelled','failed','done')
      AND id IN (SELECT value FROM json_each(?))`).all(running) as { id: string }[] : [];
    return c.json({ cancelled: cancelled.map(task => task.id) });
  });

  r.post("/hosts/:hostId/claim", async (c) => {
    // `checkAgents`: runtimes with a free side-check slot, from a host that runs side checks in slots of their own.
    const body = await jsonBody(c, z.object({ taskId: z.string().optional(), agents: z.array(z.string()).optional(),
      checkAgents: z.array(z.string()).optional(), desktopPid: z.number().int().positive().optional() }));
    const host = requireHost(c.req.param("hostId"));
    const desktopPid = body.desktopPid === ctx.options.desktopPid ? body.desktopPid : undefined;
    // A host that hung up can't receive a claim. Its task would sit claimed until recovery failed it.
    const signal = AbortSignal.any([c.req.raw.signal, ctx.shutdown]);
    if (signal.aborted) return c.json({ task: null });
    // A host back from being away often claims before its next heartbeat: the window hears it is back from whichever comes first.
    const fresh = seen(host);
    const waitSeconds = Math.min(60, Math.max(0, Number(c.req.query("wait") ?? 0) || 0));
    const deadline = Date.now() + waitSeconds * 1000;
    let task = claimTask(ctx, fresh, body.taskId, body.agents, desktopPid, body.checkAgents);
    while (!task && !body.taskId) {
      const started = Date.now();
      const timeout = Math.min(deadline - started, 25_000);
      if (timeout <= 0) break;
      const fired = await waitFor(ctx.bus, "task.queued", timeout, undefined, signal);
      // Discount only the intentional wait. A late wake-up or slow database read still deserves a log.
      if (signal.aborted) break;
      c.set("claimWaitMs", (c.var.claimWaitMs ?? 0) + Math.min(timeout, Date.now() - started));
      if (!fired) break;
      // An in-flight edit may have invalidated a sign-in while this claim was waiting.
      task = claimTask(ctx, requireHost(host.id), undefined, body.agents, desktopPid, body.checkAgents);
    }
    // A dialogue pass reads its recordings first. Start on them while the host starts the agent.
    // What it can't start, the pass's own calls start or report.
    if (task) {
      try { prefetchDialoguePass(ctx, task); } catch (err) { ctx.log(`[dialogue-scan] ${task.id}: couldn’t read ahead of the pass: ${(err as Error).message}`); }
    }
    return c.json({ task });
  });

  r.get("/hosts", (c) => {
    return c.json({ hosts: ctx.repos.hosts.select().map(withOnline) });
  });

  r.post("/hosts/quota/refresh", async (c) => {
    const body = await jsonBody(c, z.object({ force: z.boolean().optional() }).optional());
    ctx.bus.publish({ type: "host.quota_refresh", force: Boolean(body?.force) });
    return c.json({ ok: true });
  });

  return r;
}
