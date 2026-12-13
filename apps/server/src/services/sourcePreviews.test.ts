import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os, { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi, onTestFinished } from "vitest";
import { createProject } from "@scarlet/timeline";
import type { SourceCacheStatus } from "@scarlet/shared";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken } from "../auth.js";
import type { RenderAdapter } from "../render/adapter.js";
import { scarletRenderAdapter } from "../render/scarletRender.js";
import * as machine from "./machine.js";
import { cacheTimeLeft, prepareSourceProxies, recoverSourcePreviews, wantSourceProxy } from "./sourcePreviews.js";
import * as storage from "./storage.js";

function estimator() {
  let at = 0;
  const timeLeft = cacheTimeLeft(() => at);
  return (seconds: number, fraction: number) => { at = seconds * 1000; return timeLeft(fraction); };
}

it("estimates a cache's time left from its pace, once there's enough of it to go on", () => {
  const report = estimator();
  expect(report(0, 0)).toBeUndefined();
  expect(report(3, 0.006)).toBeUndefined();
  // 4% in a minute leaves 24 minutes at the same pace.
  expect(report(60, 0.04)).toBe(1440);
  expect(report(750, 0.5)).toBe(750);
  expect(report(1500, 1)).toBeUndefined();
});

it("measures a resumed cache's pace from where its own encoding began, not from the parts it kept", () => {
  const report = estimator();
  // The kept parts are counted as the run starts.
  expect(report(0, 0.125)).toBeUndefined();
  expect(report(0.1, 0.25)).toBeUndefined();
  expect(report(4, 0.26)).toBeUndefined();
  // A quarter in 100 s since then, with half still to go.
  expect(report(100.1, 0.5)).toBe(200);
});

/**
 * An engine with one project of two ready videos and a voice recording. An encode hangs until it is stopped, as a
 * long one does, until `finish` lets them complete. `reopen` quits the engine and launches it again on the same library.
 */
async function withVideos(render: Partial<RenderAdapter>, options: { prepareSourceProxies?: boolean },
  run: (engine: { app(): ScarletApp; reopen(): Promise<void>; projectId: string; encode: ReturnType<typeof vi.fn<RenderAdapter["makeProxy"]>>;
    finish(): void; settle(): Promise<void>; states(): Promise<Record<string, string>>; api(method: string, path: string, body?: unknown): Promise<Response> }) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "scarlet-source-caches-"));
  let finished = false;
  const encode = vi.fn<RenderAdapter["makeProxy"]>(async (_, file, opts) => {
    if (finished) return writeFileSync(file, "complete");
    await new Promise<void>((_, reject) => opts.signal!.addEventListener("abort", () => reject(Error("stopped")), { once: true }));
  });
  const open = () => createApp({ dataDir: dir, skillsSeedDir: join(dir, "empty-seed"), env: {}, log: () => {}, ...options,
    render: { ...scarletRenderAdapter, makeProxy: encode, ...render } });
  let app = open();
  try {
    const project = app.ctx.repos.projects.insert(createProject("Test"));
    app.ctx.paths.ensureProject(project.id);
    for (const id of ["first", "second"]) {
      app.ctx.repos.projects.putMedia(project.id, { id, name: id, path: id + ".mov", kind: "video", duration: 90, previewMode: "on-demand" }, "ready");
      writeFileSync(join(app.ctx.paths.media(project.id), id + ".mov"), "recording " + id);
    }
    app.ctx.repos.projects.putMedia(project.id, { id: "voice", name: "voice", path: "voice.wav", kind: "audio", duration: 90 }, "ready");
    const api = (method: string, path: string, body?: unknown) => app.app.request("/api" + path, { method, body: JSON.stringify(body),
      headers: { Authorization: `Bearer ${accessToken(app.ctx)}`, ...(body !== undefined && { "Content-Type": "application/json" }) } });
    await run({
      app: () => app, projectId: project.id, encode, api, finish: () => { finished = true; },
      async reopen() { await app.ctx.close(); app = open(); },
      async settle() { while (app.ctx.pending.size) await Promise.allSettled([...app.ctx.pending]); },
      // Each video's cache as Media reads it: its state, and whether it is waiting or held.
      async states() {
        const { caches } = await (await api("GET", `/projects/${project.id}/playback-caches`)).json() as { caches: SourceCacheStatus[] };
        return Object.fromEntries(caches.map(c => [c.mediaId, c.state + (c.queued ? ", queued" : "")]));
      },
    });
  } finally {
    await app.ctx.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

it("marks only a video's first cache after import, through pause and restart, then clears it for future copies", () =>
  withVideos({
    hardwareProxies: async () => true,
    probeMedia: async () => ({ kind: "video", duration: 90, hasAudio: false, hasAlpha: false, width: 320, height: 180, fps: 30 }),
  }, { prepareSourceProxies: true }, async engine => {
    const project = `/projects/${engine.projectId}`;
    const source = join(engine.app().ctx.paths.media(engine.projectId), "first.mov");
    const imported = await engine.api("POST", project + "/media/import", { path: source });
    expect(imported.status).toBe(201);
    const { media } = await imported.json();
    const status = async () => {
      const { caches } = await (await engine.api("GET", project + "/playback-caches")).json() as { caches: SourceCacheStatus[] };
      return caches.find(c => c.mediaId === media.id);
    };
    await vi.waitFor(() => expect(engine.encode).toHaveBeenCalledTimes(1));
    expect(await status()).toMatchObject({ state: "caching", initial: true });
    await engine.api("PATCH", project, { mediaPaused: true });
    await engine.settle();
    expect(await status()).toMatchObject({ state: "uncached", queued: true, initial: true });
    await engine.reopen();
    expect(await status()).toMatchObject({ state: "uncached", queued: true, initial: true });
    await engine.api("PATCH", project, { mediaPaused: false });
    await vi.waitFor(() => expect(engine.encode).toHaveBeenCalledTimes(2));
    expect(await status()).toMatchObject({ state: "caching", initial: true });
    await engine.api("PATCH", project, { mediaPaused: true });
    await engine.settle();
    engine.encode.mockImplementationOnce(async (_, file) => { writeFileSync(file, "complete"); });
    await engine.api("PATCH", project, { mediaPaused: false });
    await engine.settle();
    expect(await status()).toEqual({ mediaId: media.id, state: "ready" });
    const { fileKey } = await (await engine.api("GET", `/media/${media.id}/playback-cache`)).json();
    rmSync(join(engine.app().ctx.paths.proxies(engine.projectId), fileKey));
    prepareSourceProxies(engine.app().ctx, [media.id]);
    await vi.waitFor(() => expect(engine.encode).toHaveBeenCalledTimes(4));
    expect(await status()).toEqual({ mediaId: media.id, state: "caching", progress: 0 });
  }));

it("keeps a recovered import distinct from a recovered Locate of an existing video", () =>
  withVideos({ hardwareProxies: async () => true }, { prepareSourceProxies: true }, async engine => {
    const { ctx } = engine.app();
    ctx.db.exec("UPDATE media SET status = 'ingesting', ingest_pid = NULL WHERE id IN ('first', 'second')");
    ctx.repos.activity.put({ id: "locate", projectId: engine.projectId, type: "media.relinked", actor: { type: "human", name: "Editor" },
      summary: "Located second.mov", data: { mediaId: "second" }, createdAt: new Date().toISOString() });
    await engine.reopen();
    await vi.waitFor(async () => {
      const { caches } = await (await engine.api("GET", `/projects/${engine.projectId}/playback-caches`)).json() as { caches: SourceCacheStatus[] };
      expect(caches).toHaveLength(2);
      expect(caches.every(c => c.queued || c.state === "caching")).toBe(true);
      expect(caches.filter(c => c.initial).map(c => c.mediaId)).toEqual(["first"]);
    });
  }));

it("recognizes an initial video cache when a playback request won the race to start it", () =>
  withVideos({ hardwareProxies: async () => true }, { prepareSourceProxies: true }, async engine => {
    const { ctx } = engine.app();
    prepareSourceProxies(ctx, ["first", "second"], true);
    await vi.waitFor(() => expect(engine.encode).toHaveBeenCalledTimes(1));
    prepareSourceProxies(ctx, ["first", "second"], "import");
    await vi.waitFor(async () => {
      const { caches } = await (await engine.api("GET", `/projects/${engine.projectId}/playback-caches`)).json();
      expect(caches).toEqual([
        { mediaId: "first", state: "caching", progress: 0, initial: true },
        { mediaId: "second", state: "uncached", queued: true, initial: true },
      ]);
    });
    expect(engine.encode).toHaveBeenCalledTimes(1);
  }));

it.each(["requested", "queued"])("holds a %s source cache through memory pressure without losing the request", how =>
  withVideos({}, {}, async engine => {
    const { ctx } = engine.app();
    let limits: machine.RenderLimits = { concurrency: 4, burst: 1, lowMemory: false };
    const spy = vi.spyOn(machine, "effectiveRenderLimits").mockImplementation(() => limits);
    onTestFinished(() => spy.mockRestore());
    if (how === "requested") await engine.api("POST", "/media/first/playback-cache");
    else prepareSourceProxies(ctx, ["first"], true);
    await vi.waitFor(() => expect(engine.encode).toHaveBeenCalledTimes(1));
    limits = { concurrency: 1, burst: 0, lowMemory: true, criticalMemory: true };
    ctx.renders.onMemoryChange();
    await engine.settle();
    expect(engine.encode.mock.calls[0]![2].signal!.aborted).toBe(true);
    const deferred = await engine.api("POST", "/media/second/playback-cache");
    expect(await deferred.json()).toMatchObject({ state: "uncached", queued: true });
    prepareSourceProxies(ctx, ["first", "second"], true);
    limits = { concurrency: 2, burst: 0, lowMemory: true };
    ctx.renders.onMemoryChange();
    await engine.settle();
    expect(await engine.states()).toEqual({ first: "uncached, queued", second: "uncached, queued" });
    expect(engine.encode).toHaveBeenCalledTimes(1);
    engine.finish();
    limits = { concurrency: 4, burst: 1, lowMemory: false };
    ctx.renders.onMemoryChange();
    await engine.settle();
    expect(engine.encode).toHaveBeenCalledTimes(3);
    expect(await engine.states()).toEqual({ first: "ready", second: "ready" });
    expect(ctx.db.prepare("SELECT media_id FROM source_cache_requests").all()).toEqual([]);
  }));

it("stops a running source cache when disk space runs out, then waits for memory too", () =>
  withVideos({}, {}, async engine => {
    const { ctx } = engine.app();
    const log = vi.fn();
    ctx.log = log;
    let limits: machine.RenderLimits = { concurrency: 1, burst: 0, lowMemory: false };
    const capacity = vi.spyOn(machine, "effectiveRenderLimits").mockImplementation(() => limits);
    onTestFinished(() => capacity.mockRestore());
    prepareSourceProxies(ctx, ["first", "second"], true);
    await vi.waitFor(() => expect(engine.encode).toHaveBeenCalledTimes(1));
    const signal = engine.encode.mock.calls[0]![2].signal!;
    const disk = vi.spyOn(storage, "libraryDisk").mockResolvedValue({ freeBytes: 1024 ** 3, totalBytes: 32 * 1024 ** 3, low: true });
    const prune = vi.spyOn(storage, "relieveDiskSpaceIfLow").mockResolvedValue(undefined);
    onTestFinished(() => { disk.mockRestore(); prune.mockRestore(); });
    // The source encoder is the only worker. One sample must catch the drop in space.
    expect(ctx.renders.activeCount()).toBe(0);
    ctx.renders.onMemoryChange();
    await vi.waitFor(() => expect(signal.aborted).toBe(true));
    await engine.settle();
    for (let i = 0; i < 4; i++) ctx.renders.onMemoryChange();
    await engine.settle();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("reason=low_disk"));
    expect(await engine.states()).toEqual({ first: "uncached, queued", second: "uncached, queued" });
    limits = { ...limits, lowMemory: true };
    disk.mockResolvedValue({ freeBytes: 16 * 1024 ** 3, totalBytes: 32 * 1024 ** 3, low: false });
    ctx.renders.onMemoryChange();
    await engine.settle();
    expect(engine.encode).toHaveBeenCalledTimes(1);
    engine.finish();
    limits = { ...limits, lowMemory: false };
    ctx.renders.onMemoryChange();
    await engine.settle();
    expect(engine.encode).toHaveBeenCalledTimes(3);
    expect(await engine.states()).toEqual({ first: "ready", second: "ready" });
  }));

it("keeps a source copy running on moderate memory pressure with a chosen single slot", () =>
  withVideos({}, {}, async engine => {
    const { ctx } = engine.app();
    prepareSourceProxies(ctx, ["first"], true);
    await vi.waitFor(() => expect(engine.encode).toHaveBeenCalledTimes(1));
    const capacity = vi.spyOn(machine, "effectiveRenderLimits").mockReturnValue({ concurrency: 1, burst: 0, lowMemory: true });
    onTestFinished(() => capacity.mockRestore());
    ctx.renders.onMemoryChange();
    expect(engine.encode.mock.calls[0]![2].signal!.aborted).toBe(false);
  }));

it.each(["pause", "quit"])("keeps a video that was waiting to cache through a %s, and caches it afterwards", how => withVideos({}, {}, async engine => {
  prepareSourceProxies(engine.app().ctx, ["first", "second"], true);
  await vi.waitFor(() => expect(engine.encode).toHaveBeenCalledTimes(1));
  expect(await engine.states()).toEqual({ first: "caching", second: "uncached, queued" });
  if (how === "pause") {
    await engine.api("PATCH", `/projects/${engine.projectId}`, { mediaPaused: true });
    await engine.settle();
    // Both are held, the one that never started too: Media says Caching paused, not Not cached.
    expect(await engine.states()).toEqual({ first: "uncached, queued", second: "uncached, queued" });
    engine.finish();
    await engine.api("PATCH", `/projects/${engine.projectId}`, { mediaPaused: false });
  } else {
    engine.finish();
    await engine.reopen();
  }
  await engine.settle();
  expect(await engine.states()).toEqual({ first: "ready", second: "ready" });
  // Nothing is left written down once they are cached.
  expect(engine.app().ctx.db.prepare("SELECT media_id FROM source_cache_requests").all()).toEqual([]);
}));

it.each(["requested", "queued"])("continues a %s cache when media processing resumes before its encoder stops", how => withVideos({}, {}, async engine => {
  const finishAbort = Promise.withResolvers<void>();
  engine.encode.mockImplementationOnce((_, _file, { signal }) => new Promise((_, reject) => {
    signal!.addEventListener("abort", () => void finishAbort.promise.then(() => reject(signal!.reason)), { once: true });
  }));
  if (how === "requested") await engine.api("POST", "/media/first/playback-cache");
  else prepareSourceProxies(engine.app().ctx, ["first", "second"], true);
  try {
    await vi.waitFor(() => expect(engine.encode).toHaveBeenCalledTimes(1));
    await engine.api("PATCH", `/projects/${engine.projectId}`, { mediaPaused: true });
    await engine.api("PATCH", `/projects/${engine.projectId}`, { mediaPaused: false });
    expect(engine.encode).toHaveBeenCalledTimes(1);
  } finally {
    engine.finish();
    finishAbort.resolve();
  }
  await engine.settle();
  expect(await engine.states()).toEqual({ first: "ready", second: how === "queued" ? "ready" : "uncached" });
}));

// Only macOS is asked when a process began: elsewhere a cache stays with whatever process has its engine's id.
it.runIf(process.platform === "darwin")("caches a video a killed engine was caching once another program has its process id", () => withVideos({}, {}, async engine => {
  // The computer has been up for days: the engine's note is from since it started, so only `ps` can say it is gone.
  const up = vi.spyOn(os, "uptime").mockReturnValue(30 * 86_400);
  onTestFinished(() => up.mockRestore());
  const { ctx } = engine.app();
  const program = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], { stdio: "ignore" });
  try {
    // The engine noted that it began an hour before the program that has its id now did.
    ctx.db.prepare("INSERT INTO engines (pid, started_at) VALUES (?, ?)").run(program.pid, Date.now() - 3_600_000);
    ctx.db.prepare("INSERT INTO source_cache_requests (media_id, worker_pid) VALUES ('first', ?)").run(program.pid);
    engine.finish();
    // Media's first look only asks when that process began. Until that is known the cache is still its engine's.
    expect(await engine.states()).toEqual({ first: "caching", second: "uncached" });
    await engine.settle();
    recoverSourcePreviews(ctx);
    await engine.settle();
    expect(await engine.states()).toEqual({ first: "ready", second: "uncached" });
    expect(ctx.db.prepare("SELECT media_id FROM source_cache_requests").all()).toEqual([]);
  } finally { program.kill(); }
}));

it("makes the copy of a video Scarlet is reading from its original next, ahead of those that came in before it", () => withVideos({}, {}, async engine => {
  const { ctx } = engine.app();
  ctx.repos.projects.putMedia(engine.projectId, { id: "third", name: "third", path: "third.mov", kind: "video", duration: 90, previewMode: "on-demand" }, "ready");
  writeFileSync(join(ctx.paths.media(engine.projectId), "third.mov"), "recording third");
  const lines: string[] = [];
  ctx.log = line => { if (line.includes("proxy_moved_up")) lines.push(line); };
  prepareSourceProxies(ctx, ["first", "second", "third"], true);
  await vi.waitFor(() => expect(engine.encode).toHaveBeenCalledTimes(1));
  // The one being made, or the one already next, stays where it is.
  wantSourceProxy(ctx, "first", "frame");
  wantSourceProxy(ctx, "second", "frame");
  // A pass reads the third's pictures from its original: it goes ahead of the second.
  wantSourceProxy(ctx, "third", "picture-cuts");
  expect(lines).toEqual(["[media] proxy_moved_up media=unknown kind=picture-cuts ahead=1"]);
  engine.finish();
  // The first, still hanging, is stopped and made again by a pause, as a long encode would be.
  await engine.api("PATCH", `/projects/${engine.projectId}`, { mediaPaused: true });
  await engine.api("PATCH", `/projects/${engine.projectId}`, { mediaPaused: false });
  await engine.settle();
  const made = engine.encode.mock.calls.map(([file]) => String(file).replace(/^.*[\\/]/, "")).filter((name, i, all) => all.indexOf(name) === i);
  expect(made).toEqual(["first.mov", "third.mov", "second.mov"]);
  expect(await engine.states()).toEqual({ first: "ready", second: "ready", third: "ready" });
  // A video that isn't waiting has nothing to move.
  wantSourceProxy(ctx, "second", "frame");
  expect(lines).toHaveLength(1);
}));

it("empties Trash during an active playback cache in another project", () => withVideos({}, {}, async engine => {
  const { ctx } = engine.app();
  const trashed = ctx.repos.projects.insert(createProject("Unused project"));
  ctx.paths.ensureProject(trashed.id);
  ctx.repos.projects.putMedia(trashed.id, {
    id: "unused", name: "Unused", path: "unused.mov", kind: "video", duration: 90, previewMode: "on-demand",
  }, "ready");
  writeFileSync(join(ctx.paths.media(trashed.id), "unused.mov"), "unused recording");
  prepareSourceProxies(ctx, ["first", "unused"], true);
  await vi.waitFor(() => expect(engine.encode).toHaveBeenCalledTimes(1));
  expect(ctx.db.prepare("SELECT worker_pid FROM source_cache_requests WHERE media_id = ?").get("unused")).toMatchObject({ worker_pid: null });

  await engine.api("DELETE", `/projects/${trashed.id}`);
  const projects = ctx.repos.projects.listDeleted().map(({ id, deletedAt }) => ({ id, deletedAt }));
  expect((await engine.api("POST", "/storage/cleanup", { kind: "trash", projects })).status).toBe(200);
  expect(existsSync(ctx.paths.project(trashed.id))).toBe(false);
  expect((await engine.states()).first).toBe("caching");
}));

it("writes down a cache nobody asked for only where the GPU can make it, and never a file it can't cache", async () => {
  const waiting = (app: ScarletApp) => (app.ctx.db.prepare("SELECT media_id FROM source_cache_requests ORDER BY media_id").all() as { media_id: string }[]).map(row => row.media_id);
  for (const gpu of [false, true]) {
    await withVideos({ hardwareProxies: async () => gpu }, { prepareSourceProxies: true }, async engine => {
      prepareSourceProxies(engine.app().ctx, ["first", "second"]);
      if (!gpu) {
        // Resume and relaunch cache whatever is written down, so a video the GPU can't encode must not be.
        await engine.settle();
        expect(engine.encode).not.toHaveBeenCalled();
        return expect(waiting(engine.app())).toEqual([]);
      }
      await vi.waitFor(() => expect(engine.encode).toHaveBeenCalledTimes(1));
      expect(waiting(engine.app())).toEqual(["first", "second"]);
      // A recording with no picture takes its turn and is let go.
      prepareSourceProxies(engine.app().ctx, ["voice"], true);
      await engine.api("PATCH", `/projects/${engine.projectId}`, { mediaPaused: true });
      await engine.settle();
      expect(waiting(engine.app())).toEqual(["first", "second"]);
    });
  }
});

it("skips automatic queue writes for a verified copy and rechecks the source, track, size and copy", () =>
  withVideos({ hardwareProxies: async () => true }, { prepareSourceProxies: true }, async engine => {
    const ctx = engine.app().ctx;
    const queued: string[] = [];
    ctx.log = line => { if (line.includes("proxy_queued")) queued.push(line); };
    const prepare = async () => { prepareSourceProxies(ctx, ["first"]); await engine.settle(); };
    engine.finish();
    await prepare();
    for (let i = 0; i < 8; i++) await prepare();
    expect(queued).toHaveLength(1);
    expect(engine.encode).toHaveBeenCalledTimes(1);
    const first = ctx.repos.projects.getMedia("first")!;
    ctx.repos.projects.putMedia(engine.projectId, { ...first, audioTrack: 1 }, "ready");
    await prepare();
    ctx.repos.settings.update({ render: { previewHeight: 720 } });
    await prepare();
    writeFileSync(join(ctx.paths.media(engine.projectId), "first.mov"), "changed source file");
    await prepare();
    const cached = (await (await engine.api("GET", "/media/first/playback-cache")).json()).fileKey;
    rmSync(join(ctx.paths.proxies(engine.projectId), cached));
    await prepare();
    expect(engine.encode).toHaveBeenCalledTimes(5);
    expect(queued).toHaveLength(5);
  }));

it("passes the latest requested source time to a running encode, once", () => withVideos({}, {}, async engine => {
  const ctx = engine.app().ctx;
  prepareSourceProxies(ctx, ["first"], true);
  await vi.waitFor(() => expect(engine.encode).toHaveBeenCalledTimes(1));
  const options = engine.encode.mock.calls[0]![2];
  wantSourceProxy(ctx, "first", "monitor", 65);
  wantSourceProxy(ctx, "first", "monitor", 33);
  expect(options.takePriorityTime?.()).toBe(33);
  expect(options.takePriorityTime?.()).toBeUndefined();
}));

it("says which video couldn't be cached and why, and shows it as failed", () => withVideos({
  makeProxy: async () => { throw new Error("encoder exited with code 1"); },
}, {}, async engine => {
  const lines: string[] = [];
  engine.app().ctx.log = line => lines.push(line);
  prepareSourceProxies(engine.app().ctx, ["first"], true);
  await engine.settle();
  expect(lines.filter(line => line.startsWith("[media]"))).toEqual([
    "[media] proxy_queued media=unknown",
    expect.stringContaining("[media] proxy_started media=unknown"),
    expect.stringContaining("outcome=failed elapsed_ms="),
    "[media] first couldn’t cache its source preview: Error: encoder exited with code 1",
  ]);
  expect(await engine.states()).toEqual({ first: "failed", second: "uncached" });
  // Nothing is left written down for a cache that failed: it is not retried by itself.
  expect(engine.app().ctx.db.prepare("SELECT media_id FROM source_cache_requests").all()).toEqual([]);
}));

it("logs a GPU that can't be asked about, and a video whose turn to cache couldn't start", async () => {
  await withVideos({ hardwareProxies: async () => { throw new Error("no driver"); } }, { prepareSourceProxies: true }, async engine => {
    const lines: string[] = [];
    engine.app().ctx.log = line => lines.push(line);
    prepareSourceProxies(engine.app().ctx, ["first", "second"]);
    await engine.settle();
    expect(lines.filter(line => line.startsWith("[media]"))).toEqual(["[media] couldn’t check for a GPU to prepare 2 source proxies: Error: no driver"]);
    expect(engine.encode).not.toHaveBeenCalled();
  });
  await withVideos({}, {}, async engine => {
    const { ctx } = engine.app();
    const lines: string[] = [];
    ctx.log = line => lines.push(line);
    const proxies = vi.spyOn(ctx.paths, "proxies").mockImplementation(() => { throw new Error("EACCES: permission denied"); });
    prepareSourceProxies(ctx, ["first"], true);
    await engine.settle();
    expect(lines.filter(line => line.startsWith("[media]"))).toEqual(["[media] proxy_queued media=unknown", "[media] first couldn’t prepare its source proxy: Error: EACCES: permission denied"]);
    proxies.mockRestore();
  });
});

it("logs a cache whose status can't be read once, however often the window asks", () => withVideos({}, {}, async engine => {
  const { ctx } = engine.app();
  const lines: string[] = [];
  ctx.log = line => lines.push(line);
  const proxies = vi.spyOn(ctx.paths, "proxies").mockImplementation(() => { throw new Error("EACCES: permission denied"); });
  // Media polls this while it is open.
  for (let poll = 0; poll < 5; poll++) expect(await engine.states()).toEqual({ first: "failed", second: "failed" });
  expect(lines.filter(line => line.startsWith("[media]")).sort()).toEqual([
    "[media] first couldn’t read its playback cache: EACCES: permission denied",
    "[media] second couldn’t read its playback cache: EACCES: permission denied",
  ]);
  proxies.mockRestore();
  expect(await engine.states()).toEqual({ first: "uncached", second: "uncached" });
}));

it("caches portrait video at the same short-edge resolution as landscape and reopens the higher-resolution file", () =>
  withVideos({}, {}, async engine => {
    const ctx = engine.app().ctx;
    const first = ctx.repos.projects.getMedia("first")!;
    ctx.repos.projects.putMedia(engine.projectId, { ...first, width: 1080, height: 1920 }, "ready");
    engine.finish();
    prepareSourceProxies(ctx, ["first"], true);
    await engine.settle();
    expect(engine.encode).toHaveBeenCalledTimes(1);
    expect(engine.encode.mock.calls[0]![2].height).toBe(960);
    expect(engine.encode.mock.calls[0]![1]).toContain("-960");
    await engine.reopen();
    expect(await engine.states()).toEqual({ first: "ready", second: "uncached" });
  }));

it("automatically prepares lightweight .mov preview copies for large transparent graphics even without a GPU encoder", () =>
  withVideos({ hardwareProxies: async () => false }, { prepareSourceProxies: true }, async engine => {
    const ctx = engine.app().ctx;
    ctx.repos.projects.putMedia(engine.projectId, {
      id: "gfx4k", name: "Card.mov", path: "gfx4k.mov", kind: "graphic", duration: 8, fps: 30, width: 3840, height: 2160, hasAlpha: true,
    }, "ready");
    writeFileSync(join(ctx.paths.media(engine.projectId), "gfx4k.mov"), "prores-4k");
    // A still graphic (no duration/fps) is never queued for a proxy.
    ctx.repos.projects.putMedia(engine.projectId, {
      id: "gfxpng", name: "Still.png", path: "gfxpng.png", kind: "graphic", width: 3840, height: 2160, hasAlpha: true,
    }, "ready");
    writeFileSync(join(ctx.paths.media(engine.projectId), "gfxpng.png"), "png");
    engine.finish();
    prepareSourceProxies(ctx, ["first", "gfx4k", "gfxpng"]);
    await engine.settle();
    expect(engine.encode).toHaveBeenCalledTimes(1);
    expect(engine.encode.mock.calls[0]![0]).toMatch(/gfx4k\.mov$/);
    expect(engine.encode.mock.calls[0]![1]).toMatch(/\.part\.mov$/);
    expect(engine.encode.mock.calls[0]![2]).toMatchObject({ preserveAlpha: true, height: ctx.settings().render.previewHeight });
    // Graphic proxies stay out of the Raw files Media cache status list.
    expect(await engine.states()).toEqual({ first: "uncached", second: "uncached" });
  }));

it.each(["automatic", "requested"])("keeps a replacement cache when the track changes during an %s encode", async how => {
  const held = Promise.withResolvers<void>();
  const encode = vi.fn<RenderAdapter["makeProxy"]>(async (_, file, opts) => {
    if (!opts.audioTrack) await held.promise;
    writeFileSync(file, String(opts.audioTrack ?? 0));
  });
  await withVideos({ hardwareProxies: async () => true, makeProxy: encode }, { prepareSourceProxies: how === "automatic" }, async engine => {
    const { ctx } = engine.app();
    ctx.repos.projects.putMedia(engine.projectId, { ...ctx.repos.projects.getMedia("first")!, hasAudio: true,
      audioStreams: [{ index: 0 }, { index: 1 }] }, "ready");
    try {
      if (how === "automatic") prepareSourceProxies(ctx, ["first"]);
      else await engine.api("POST", "/media/first/playback-cache");
      await vi.waitFor(() => expect(encode).toHaveBeenCalledTimes(1));
      expect((await engine.api("PUT", "/media/first/audio-track", { audioTrack: 1 })).status).toBe(200);
    } finally { held.resolve(); }
    await engine.settle();
    expect(encode.mock.calls.map(([, , opts]) => opts.audioTrack ?? 0)).toEqual([0, 1]);
    expect((await engine.states()).first).toBe("ready");
    expect(ctx.db.prepare("SELECT media_id FROM source_cache_requests").all()).toEqual([]);
  });
});

it("doesn't multiply extra hardware sessions when the editor opens a second uncached recording", () =>
  withVideos({}, {}, async engine => {
    const capacity = vi.spyOn(machine, "effectiveRenderLimits").mockReturnValue({ concurrency: 6, burst: 2, lowMemory: false });
    onTestFinished(() => capacity.mockRestore());
    for (const id of ["first", "second"]) {
      await engine.api("POST", "/media/" + id + "/playback-cache");
      await vi.waitFor(() => expect(engine.encode).toHaveBeenCalledTimes(id === "first" ? 1 : 2));
    }
    expect(engine.encode.mock.calls.map(([, , opts]) => opts.checkpointConcurrency)).toEqual([3, 1]);
  }));
