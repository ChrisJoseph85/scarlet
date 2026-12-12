import { Hono } from "hono";
import { cors } from "hono/cors";
import { matchedRoutes } from "hono/route";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { ZodError } from "zod/v3";
import { MissingFilterError } from "@scarlet/render";
import { OpError, TimelinePlanningError } from "@scarlet/timeline";
import { authMiddleware, type AppEnv } from "./auth.js";
import { createContext, noteEngineStart, type Ctx, type ServerOptions } from "./context.js";
import { HttpError } from "./errors.js";
import { clip, humanDuration, requestLogId, REQUEST_ID_HEADER } from "./logText.js";
import { isOutOfDiskError, outOfDiskError } from "./services/diskSpace.js";
import { editorFirst } from "./services/editorFirst.js";
import { graphicsLoad, recentLoad, watchMachine } from "./services/machine.js";
import { startFileLog } from "./files.js";
import { logStateChanges } from "./eventLog.js";
import { deviceRoutes } from "./routes/devices.js";
import { authRoutes } from "./routes/auth.js";
import { changeRoutes } from "./routes/changes.js";
import { hostRoutes } from "./routes/hosts.js";
import { inspectionRoutes } from "./routes/inspection.js";
import { watchedFolderRoutes } from "./routes/watchedFolders.js";
import { mediaImportAccessRoutes } from "./routes/mediaImportAccess.js";
import { mediaRoutes } from "./routes/media.js";
import { noteRoutes } from "./routes/notes.js";
import { projectRoutes } from "./routes/projects.js";
import { headlessExportRoutes } from "./routes/headlessExport.js";
import { renderRoutes } from "./routes/renders.js";
import { storageRoutes } from "./routes/storage.js";
import { settingsRoutes } from "./routes/settings.js";
import { narrationRoutes } from "./routes/narration.js";
import { connectorRoutes } from "./routes/connectors.js";
import { ConnectorImports } from "./services/connectorImports.js";
import { youtubeRoutes } from "./routes/youtube.js";
import { skillRoutes } from "./routes/skills.js";
import { styleGuideRoutes } from "./routes/styleGuides.js";
import { learnRoutes } from "./routes/learn.js";
import { transitionRoutes } from "./routes/transitions.js";
import { kitRoutes } from "./routes/kits.js";
import { lutRoutes } from "./routes/luts.js";
import { graphicRoutes } from "./routes/graphics.js";
import { historyRoutes } from "./routes/history.js";
import { evalExportRoutes } from "./routes/evalExport.js";
import { scheduleTrashPurge } from "./services/trash.js";
import { scheduleCachePrune } from "./services/storage.js";
import { scheduleGraphicCompaction } from "./services/graphicStorage.js";
import { scanAheadOfPasses } from "./services/dialoguePrefetch.js";
import { migrateDialogueOperations, settleClosingChecks } from "./services/tasks.js";
import { taskRoutes } from "./routes/tasks.js";
import { continueReadyRuns, recoverTasks, wireContinueWhenReady } from "./services/taskRecovery.js";
import { sweepLeftovers } from "./services/leftovers.js";
import { syncLinkedMediaAllowlist } from "./services/mediaPath.js";
import { recoverSourcePreviews } from "./services/sourcePreviews.js";
import { recoverIngestInBackground, recoverUrlImports, resumeImportsInBackground } from "./services/ingest.js";
import { holdTranscriptions } from "./services/transcription.js";
import { recoverLearnVideos } from "./services/learn.js";
import { recoverYouTubeUploads } from "./services/youtubePublish.js";
import { timelineRoutes } from "./routes/timeline.js";
import { perceptionRoutes } from "./routes/perception.js";
import { foldStrandedPasses, reconcileRenderingChanges, recordLeftOutFootage, retireLeftoverPasses, wireChangeRenderCompletion } from "./services/changes.js";
import { PEER_HEADER, peerMediaValue } from "./devices/origin.js";
import { secureEarlierMoves } from "./devices/projectSnapshot.js";
import { wireHostExportCompletion } from "./devices/export.js";
import { recoverInterruptedRenders } from "./libraryRecovery.js";
import { RenderQueue } from "./services/renderQueue.js";
import { migrateQuickActions } from "./services/migrateQuickActions.js";
import { addCommandHeaders, retireMergedSkills, migrateGlobalSkills, seedSkillList, seedSkills } from "./services/skills.js";
import { migrateDialogueSettings } from "./services/migrateDialogueSettings.js";
import { BUNDLED_SKILLS } from "./bundledSkills.js";
import { featureForRequest } from "@scarlet/shared";

export interface ScarletApp {
  app: Hono<AppEnv>;
  ctx: Ctx;
}

const DEV_ORIGIN = /^(https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?|tauri:\/\/localhost|https?:\/\/tauri\.localhost)$/;
const SLOW_REQUEST_MS = 30_000;
/** A request this slow held the window back, even when it then succeeded. */
const NOTABLE_REQUEST_MS = 1000;
/** Frequent check-ins and preview requests only need a line when slow or unsuccessful. */
const ROUTINE_WRITES = /\/hosts\/[^/]+\/(heartbeat|claim)$|\/devices\/app-update$|\/renders$|\/renders\/[^/]+\/owners\/[^/]+$|\/(?:tool-diagnostic|prepare-playback|cut-playback-file)$/;

/**
 * Where a request failed validation: the first field and the kind of problem, with a count of the rest.
 * Never the issue's own message, which can quote the value that was sent.
 */
function invalidAt(error: { code?: string; details?: unknown }): string {
  if (error.code !== "validation_error" || !Array.isArray(error.details) || !error.details.length) return "";
  const [first] = error.details as Array<{ path?: unknown; code?: unknown }>;
  const path = Array.isArray(first?.path) && first.path.length ? first.path.join(".") : "the body";
  const more = error.details.length - 1;
  return ` at ${clip(path, 80)} (${typeof first?.code === "string" ? first.code : "invalid"})${more ? `, and ${more} more` : ""}`;
}

export function createApp(options: ServerOptions): ScarletApp {
  const partial = createContext(options);
  const ctx = partial as Ctx;
  secureEarlierMoves(ctx.db);
  const projects = ctx.db.prepare(`SELECT id, head, media_paused FROM projects WHERE deleted_at IS NULL
    ORDER BY updated_at DESC LIMIT 2000`).all() as { id: string; head: string | null; media_paused: number }[];
  const stopLogging = logStateChanges(ctx, projects);
  migrateGlobalSkills(ctx);
  ctx.renders = new RenderQueue(ctx);
  wireChangeRenderCompletion(ctx);
  wireHostExportCompletion(ctx);
  // Before anything is recovered or claimed: an engine that was killed may have had the process id this one was given.
  const inheritedPid = noteEngineStart(ctx);
  const downloads = new ConnectorImports(ctx);
  // Each step runs whether or not the one before it threw, and again on the next tick.
  const step = (tag: string, what: string, run: () => void) => {
    try {
      run();
    } catch (err) {
      ctx.log(`[${tag}] ${what} failed and will run again: ${(err as Error).message}`);
    }
  };
  // Recovery can queue work immediately. On a Mac its first turn waits for the asynchronous memory reading.
  const first = watchMachine(ctx.shutdown, () => step("render", "responding to resource changes", () => ctx.renders.onMemoryChange()));
  if (first) void ctx.track(first);
  recoverInterruptedRenders(ctx.db, () => ctx.renders.recover(inheritedPid), ctx.log);
  try {
    reconcileRenderingChanges(ctx);
  } catch (err) {
    ctx.log(`[review] settling rendering changes failed and will run again: ${(err as Error).message}`);
  }
  try {
    recoverYouTubeUploads(ctx, inheritedPid);
  } catch (err) {
    ctx.log(`[youtube] recovering interrupted uploads failed and will run again: ${(err as Error).message}`);
  }
  // Never keeps Scarlet from starting: what it couldn't recover is tried again in half a minute.
  try {
    recoverTasks(ctx, true, inheritedPid);
  } catch (err) {
    ctx.log(`[task] recovering interrupted runs failed and will run again: ${(err as Error).message}`);
  }
  try {
    recoverLearnVideos(ctx);
  } catch (err) {
    ctx.log(`[learn] recovering reference videos failed and will run again: ${(err as Error).message}`);
  }
  // The project worked on last reads its dialogue pages ahead of a pass, once startup's own work has had its turn.
  const latest = projects.find(p => !p.media_paused);
  if (latest) setTimeout(() => { try { scanAheadOfPasses(ctx, latest.id); } catch (err) { ctx.log(`[dialogue-scan] couldn’t read ahead: ${(err as Error).message}`); } }, 30_000).unref();
  // A repair of earlier builds' leftovers. It must never keep Scarlet from starting.
  try {
    retireLeftoverPasses(ctx);
  } catch (err) {
    ctx.log(`[edit] couldn’t put away leftover versions of applied passes: ${(err as Error).message}`);
  }
  try {
    foldStrandedPasses(ctx);
  } catch (err) {
    ctx.log(`[edit] couldn’t gather the waiting parts of dialogue passes: ${(err as Error).message}`);
  }
  try {
    recordLeftOutFootage(ctx);
  } catch (err) {
    ctx.log(`[edit] couldn’t read the footage that built videos left out: ${(err as Error).message}`);
  }
  try {
    sweepLeftovers(ctx);
  } catch (err) {
    ctx.log(`[storage] couldn’t remove leftover working files: ${(err as Error).message}`);
  }
  try {
    syncLinkedMediaAllowlist(ctx);
  } catch (err) {
    ctx.log(`[storage] couldn’t refresh linked media allow-list: ${(err as Error).message}`);
  }
  wireContinueWhenReady(ctx);
  continueReadyRuns(ctx);
  // Another desktop engine can trash or pause a project in the shared library.
  const dataVersion = ctx.db.prepare("PRAGMA data_version");
  let seenVersion = (dataVersion.get() as { data_version: number }).data_version;
  let peerFailure = false;
  const followPeers = () => {
    const { data_version } = dataVersion.get() as { data_version: number };
    if (data_version === seenVersion) return;
    ctx.settings(); // Revoke a provider selected before another engine changed it.
    ctx.telemetry.refreshPreference();
    for (const [id, worker] of ctx.transcriptions) {
      if (ctx.repos.tasks.get(id)?.state !== "running") worker.controller.abort();
    }
    const stopped = ctx.db.prepare("SELECT id, deleted_at FROM projects WHERE deleted_at IS NOT NULL OR media_paused = 1").all() as
      Array<{ id: string; deleted_at: string | null }>;
    for (const row of stopped) {
      ctx.stopMedia(row.id, !!row.deleted_at);
      ctx.renders.stopProject(row.id, !row.deleted_at);
      if (!row.deleted_at) holdTranscriptions(ctx, row.id);
    }
    // Only once it has been acted on, so a change that couldn't be is taken up on the next tick.
    seenVersion = data_version;
    peerFailure = false;
  };
  const peerChanges = setInterval(() => {
    // Nothing catches a throw from a timer: it would stop the engine.
    try {
      followPeers();
    } catch (err) {
      // Once per failure, not once a second while it lasts.
      if (!peerFailure) ctx.log(`[project] reacting to another engine’s change failed and will run again: ${(err as Error).message}`);
      peerFailure = true;
    }
  }, 1000);
  peerChanges.unref();
  let lastRecovery = Date.now();
  // How late the rounds have come, added up over those that came late one after another.
  let behind = 0;
  step("connectors", "resuming downloads", () => downloads.recover(inheritedPid));
  const taskRecovery = setInterval(() => {
    // A round that comes late means the computer slept or the engine stalled, and no worker could say it was alive
    // meanwhile. A worker's last word can be half a minute old as that begins and it is given up after 90 s without
    // one, so a minute is too long to lose. The lateness of rounds that come late one after another adds up, since a
    // worker asleep through them has said nothing in between. Past 15 s the workers get their window again, which
    // leaves one late round a quarter of a minute for a word that is itself late. Sleep that ends before a round is
    // due is not seen here.
    const late = Date.now() - lastRecovery - 30_000;
    lastRecovery = Date.now();
    behind = late > 1_000 ? behind + late : 0;
    const wokeFromSleep = behind > 15_000;
    if (wokeFromSleep) behind = 0;
    step("task", "recovering interrupted runs", () => recoverTasks(ctx, wokeFromSleep));
    step("task", "continuing waiting runs", () => continueReadyRuns(ctx));
    step("render", "recovering interrupted renders", () => ctx.renders.recover());
    step("review", "settling rendering changes", () => reconcileRenderingChanges(ctx));
    step("connectors", "resuming downloads", () => downloads.recover());
    step("youtube", "recovering interrupted uploads", () => recoverYouTubeUploads(ctx));
    step("learn", "recovering reference videos", () => recoverLearnVideos(ctx));
    recoverIngestInBackground(ctx);
    void ctx.track(recoverUrlImports(ctx).catch(() => undefined));
    step("media", "resuming source previews", () => recoverSourcePreviews(ctx));
  }, 30_000);
  taskRecovery.unref();
  const stopPurge = scheduleTrashPurge(ctx);
  const stopCachePrune = scheduleCachePrune(ctx);
  const stopGraphicCompaction = scheduleGraphicCompaction(ctx);
  resumeImportsInBackground(ctx);
  recoverSourcePreviews(ctx);
  const close = ctx.close.bind(ctx);
  ctx.close = async () => {
    stopPurge();
    stopCachePrune();
    stopGraphicCompaction();
    clearInterval(taskRecovery);
    clearInterval(peerChanges);
    try { await close(); } finally { stopLogging(); }
  };
  migrateQuickActions(ctx);
  const seeded = options.skillsSeedDir ? seedSkills(ctx, options.skillsSeedDir) : seedSkillList(ctx, BUNDLED_SKILLS);
  addCommandHeaders(ctx);
  migrateDialogueSettings(ctx);
  retireMergedSkills(ctx);
  migrateDialogueOperations(ctx);
  // After the runs a quit cut short are back in line, and after the dialogue operations they're read by are known. A
  // repair of an earlier build's leftovers, so it never keeps Scarlet from starting.
  try {
    settleClosingChecks(ctx);
  } catch (err) {
    ctx.log(`[task] couldn’t finish the closing checks an earlier build left: ${(err as Error).message}`);
  }
  if (seeded) ctx.log(`[skills] seeded ${seeded} skill(s) from ${options.skillsSeedDir ?? "the bundled set"}`);
  if (ctx.telemetry.active) {
    const { projectCount } = ctx.db.prepare("SELECT count(*) AS projectCount FROM projects WHERE deleted_at IS NULL").get() as { projectCount: number };
    ctx.telemetry.record("server.boot.heartbeat", { projectCount });
  }
  ctx.telemetry.start();

  const app = new Hono<AppEnv>();

  app.onError((err, c) => {
    if (err instanceof HttpError) {
      return c.json({ error: { code: err.code, message: err.message, details: err.details } }, err.status as ContentfulStatusCode);
    }
    // The FFmpeg in use can't do what was asked. The message says what to install; no path, no FFmpeg output.
    if (err instanceof MissingFilterError) {
      return c.json({ error: { code: "ffmpeg_missing_filter", message: err.message, details: { filter: err.filter } } }, 422);
    }
    if (err instanceof TimelinePlanningError) {
      return c.json({ error: { code: "timeline_limit", message: err.message } }, 422);
    }
    if (err instanceof ZodError) {
      return c.json({ error: { code: "validation_error", message: "request validation failed", details: err.issues } }, 400);
    }
    if (err instanceof OpError) {
      return c.json({ error: { code: "invalid_ops", message: err.message, details: { op: err.op } } }, 400);
    }
    // A caller that went away aborts its own work, or the body it was still sending. That is a cancellation, not a
    // fault: no stack in the log, and the same answer the routes that check for it give.
    const cancelled = err.name === "AbortError" || (err as NodeJS.ErrnoException).code === "ECONNRESET" || err.message === "aborted";
    if (cancelled && (c.req.raw.signal?.aborted || ctx.shutdown.aborted)) return new Response(null, { status: ctx.shutdown.aborted ? 503 : 499 });
    if (isOutOfDiskError(err)) {
      const diskErr = outOfDiskError();
      ctx.log(`[error] ${c.req.method} ${c.req.path}: out of disk space (${clip(err.message, 200)})`);
      return c.json({ error: { code: diskErr.code, message: diskErr.message } }, 507);
    }
    ctx.log(`[error] ${c.req.method} ${c.req.path}: ${err.stack ?? err.message}`);
    return c.json({ error: { code: "internal_error", message: err.message || "internal error" } }, 500);
  });

  app.notFound((c) => c.json({ error: { code: "not_found", message: `no route for ${c.req.method} ${c.req.path}` } }, 404));

  const api = new Hono<AppEnv>();
  // A request that holds its caller this long is usually waiting on media work. Log it, and whether the caller
  // gave up first (Node's fetch stops waiting for headers after 5 minutes). Long polls ask to wait.
  // Below that, every request that changed something, failed or was slow gets a line: what the window or an agent
  // asked for, whether it worked, and the engine's reason when it didn't. Quick reads and routine writes don't.
  const repeats = new Map<string, { at: number; more: number }>();
  const inFlight = watchEventLoop(ctx);
  api.use("*", async (c, next) => {
    const started = Date.now();
    const request = requestLogId(c.req.raw);
    const route = () => matchedRoutes(c).findLast(r => /^\/api(?:\/(?:[a-z0-9.-]+|:[a-z][a-z0-9]*))+$/i.test(r.path))?.path ?? "unmatched";
    startFileLog(c.req.raw, line => ctx.log(line), route);
    c.header(REQUEST_ID_HEADER, request);
    const flight = { method: c.req.method, route };
    inFlight.add(flight);
    try { await next(); } finally { inFlight.delete(flight); }
    const ms = Date.now() - started;
    const { method, path } = c.req;
    const status = c.res.status;
    const waited = c.req.query("wait") !== undefined;
    const gone = c.req.raw.signal?.aborted ? "; the caller had already disconnected" : "";
    if (method === "OPTIONS") return;
    const failed = status >= 400, writes = method !== "GET" && method !== "HEAD";
    if (!failed && ms - (c.get("claimWaitMs") ?? 0) < NOTABLE_REQUEST_MS && (!writes || ROUTINE_WRITES.test(path))) return;
    const slow = ms >= SLOW_REQUEST_MS && !waited;
    let code = "", reason = "";
    if (failed && c.res.headers.get("content-type")?.includes("json")) {
      const body = await c.res.clone().json().catch(() => undefined) as { error?: { code?: string; message?: string; details?: unknown } } | undefined;
      if (body?.error) {
        const error = body.error;
        code = typeof error.code === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(error.code) ? error.code : "error";
        // The response can name a private selection. The error code already describes the failure.
        if (code !== "selected_model_unavailable" && code !== "agent_unavailable") {
          reason = `: ${code}: ${clip(error.message ?? "", 200)}${invalidAt(error)}`;
        }
      }
    }
    // The same request answered the same way again and again (a poll for something that isn't there) is one line
    // every ten seconds, with a count of the rest.
    const key = `${method} ${path} ${status} ${code}`;
    const last = repeats.get(key);
    if (last && started - last.at < 10_000 && ms < NOTABLE_REQUEST_MS) { last.more++; return; }
    repeats.delete(key);
    repeats.set(key, { at: started, more: 0 });
    if (repeats.size > 500) repeats.delete(repeats.keys().next().value!);
    ctx.log(`[http] ${slow ? "slow request: " : ""}${method} ${path} → ${status} ${slow ? "after" : "in"} ${humanDuration(ms)}` +
      ` request=${request} route=${route()}${code ? ` code=${code}` : ""}${slow ? ` ${machineBusy()}` : ""}${last?.more ? ` (and ${last.more} more like it)` : ""}${gone}${reason}`);
    if (slow) void graphicsLoad().then(chips => { for (const chip of chips) ctx.log(`[http] slow_graphics request=${request} ${chip}`); });
  });
  api.use(
    "*",
    cors({
      origin: (origin) => (DEV_ORIGIN.test(origin) ? origin : null),
      allowHeaders: ["Authorization", "Content-Type", "Range", REQUEST_ID_HEADER],
      exposeHeaders: ["Content-Range", "Accept-Ranges", "Content-Length", "Content-Disposition", "X-Scarlet-Next-Start", "X-Scarlet-Progressive", "X-Scarlet-Playback-Windows", "X-Scarlet-Playback-Deferred", REQUEST_ID_HEADER],
      allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"],
      credentials: true,
    }),
  );
  const auth = authMiddleware(ctx);
  api.use("*", async (c, next) => {
    if (c.req.method === "OPTIONS") return next();
    if (c.req.header(PEER_HEADER) === "1") {
      // Project and media records also turn up in edit and import replies. Filter while serializing
      // this request's JSON, so large replies aren't buffered twice and file streams stay untouched.
      c.json = ((value: unknown, status?: ContentfulStatusCode, headers?: Record<string, string | string[]>): Response =>
        c.body(JSON.stringify(value, peerMediaValue), status, { "Content-Type": "application/json", ...headers })) as typeof c.json;
    }
    return auth(c, next);
  });
  // Counted once the request has succeeded, so a refused or failed one isn't reported as use.
  api.use("*", async (c, next) => {
    await next();
    if (c.res.status < 200 || c.res.status >= 300) return;
    const feature = featureForRequest(c.req.method, c.req.path.replace(/^\/api/, ""));
    if (feature) ctx.telemetry.record("feature.used", { feature });
  });

  const mediaAccess = mediaImportAccessRoutes(ctx);
  api.route("/devices", deviceRoutes(ctx, mediaAccess));
  api.route("/", authRoutes());
  api.route("/", projectRoutes(ctx));
  api.route("/", timelineRoutes(ctx));
  api.route("/", mediaAccess.routes);
  api.route("/", watchedFolderRoutes(ctx));
  api.route("/", mediaRoutes(ctx));
  api.route("/", perceptionRoutes(ctx));
  api.route("/", inspectionRoutes(ctx));
  api.route("/", changeRoutes(ctx));
  api.route("/", noteRoutes(ctx));
  api.route("/", renderRoutes(ctx));
  if (ctx.options.headless) api.route("/", headlessExportRoutes(ctx));
  api.route("/", taskRoutes(ctx));
  api.route("/", historyRoutes(ctx));
  api.route("/", hostRoutes(ctx));
  api.route("/", skillRoutes(ctx));
  api.route("/", styleGuideRoutes(ctx));
  api.route("/", learnRoutes(ctx));
  api.route("/", transitionRoutes(ctx));
  api.route("/", lutRoutes(ctx));
  api.route("/", kitRoutes(ctx));
  api.route("/", graphicRoutes(ctx));
  api.route("/", settingsRoutes(ctx));
  api.route("/", youtubeRoutes(ctx));
  api.route("/", connectorRoutes(ctx, downloads));
  api.route("/", narrationRoutes(ctx));
  api.route("/", storageRoutes(ctx));
  api.route("/", evalExportRoutes(ctx));
  app.route("/api", api);

  app.get("/health", (c) => c.json({ ok: true }));

  return { app, ctx };
}

/** The engine's thread held this long by one piece of work is logged: every request waits behind it. */
const STALL_MS = 250;
const STALL_TICK_MS = 100;

/**
 * Log each time the engine's only JavaScript thread was blocked for STALL_MS or more, with the requests that were in
 * flight. The `[http]` timer starts when a request is picked up, so time spent queued behind a blocked thread shows
 * nowhere else.
 */
/** How busy the computer was as a slow request ended: its cores, its free memory, and the background work beside it. */
function machineBusy(): string {
  const background = editorFirst.snapshot();
  return `${recentLoad()} background=${background.length} yielding=${background.filter(p => p.lowered).length}`;
}

function watchEventLoop(ctx: Ctx) {
  const inFlight = new Set<{ method: string; route: () => string }>();
  let expected = Date.now() + STALL_TICK_MS;
  const timer = setInterval(() => {
    const now = Date.now(), late = now - expected;
    expected = now + STALL_TICK_MS;
    if (late < STALL_MS) return;
    const routes = [...inFlight].slice(0, 8).map(f => `${f.method} ${f.route()}`);
    ctx.log(`[stall] blocked ${late} ms; requests=${inFlight.size} background=${editorFirst.snapshot().length} renders=${ctx.renders.activeCount()} ${recentLoad()}${routes.length ? `; in flight: ${routes.join(", ")}${inFlight.size > routes.length ? ` and ${inFlight.size - routes.length} more` : ""}` : ""}`);
  }, STALL_TICK_MS);
  timer.unref();
  ctx.shutdown.addEventListener("abort", () => clearInterval(timer), { once: true });
  return inFlight;
}
