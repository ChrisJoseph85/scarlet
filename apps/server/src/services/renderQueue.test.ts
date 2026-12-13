import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import os, { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi, onTestFinished } from "vitest";
import { DELIVERY_AUDIO_REVISION, FfmpegError, MissingFilterError, missingTextFilterMessage, packSeekableGraphic, rememberGraphicStamp, restoreGraphicFile, runCapture, seekableGraphicsSupported, segmentKey } from "@scarlet/render";
import { createProject, makeMediaClip, planTransitions, sha256, stableStringify, timelineFromKeepRanges, Transform, type Effect, type Project } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken } from "../auth.js";
import { downloadHostExport } from "../devices/export.js";
import { scarletRenderAdapter } from "../render/scarletRender.js";
import { OpenAIProvider } from "../transcribe/openai.js";
import { editorFirst } from "./editorFirst.js";
import * as machine from "./machine.js";
import { requestCutPlaybackFile } from "./playback.js";
import { previewIdentity, previewPictures } from "./previewPictures.js";
import { computeRenderContentKey } from "./renderKeys.js";
import * as renderKeys from "./renderKeys.js";
import { isLibraryDiskCritical, libraryDisk, relieveDiskSpaceIfLow } from "./storage.js";
import { storeVersion } from "./timeline.js";

vi.mock("@scarlet/timeline", async importOriginal => {
  const timeline = await importOriginal<typeof import("@scarlet/timeline")>();
  return { ...timeline, planTransitions: vi.fn(timeline.planTransitions) };
});

vi.mock("./storage.js", async importOriginal => {
  const storage = await importOriginal<typeof import("./storage.js")>();
  return {
    ...storage,
    isLibraryDiskCritical: vi.fn(storage.isLibraryDiskCritical),
    libraryDisk: vi.fn(storage.libraryDisk),
    relieveDiskSpaceIfLow: vi.fn(storage.relieveDiskSpaceIfLow),
  };
});

let directory: string;
let workspace: ScarletApp;
let project: Project;
let version: string;
let lines: string[];
const programs: ChildProcess[] = [];
const renderLimitsForHost = machine.effectiveRenderLimits;

beforeEach(() => {
  // Queue ordering assumes room to run. A busy runner must not pause speculative reads
  // midway through a test. Pressure tests supply their own samples and exercise recovery.
  vi.spyOn(machine, "effectiveRenderLimits").mockImplementation((settings, host) =>
    renderLimitsForHost(settings, { available: 8 * 1024 ** 3, compressorRatio: 0, ...host }));
  vi.mocked(isLibraryDiskCritical).mockReset().mockReturnValue(false);
  vi.mocked(libraryDisk).mockReset().mockResolvedValue({ freeBytes: 12 * 1024 ** 3, totalBytes: 32 * 1024 ** 3, low: false });
  vi.mocked(relieveDiskSpaceIfLow).mockReset();
  directory = mkdtempSync(join(tmpdir(), "scarlet-render-queue-test-"));
  const said: string[] = lines = [];
  workspace = createApp({
    dataDir: directory, skillsSeedDir: join(directory, "empty-seed"), env: {}, log: line => said.push(line),
    render: {
      ...scarletRenderAdapter,
      async renderRange(_project, _timeline, _range, file) { writeFileSync(file, "section"); },
      async renderPlaybackSegment(_project, _timeline, _range, _cache, file) { writeFileSync(file, "fragment"); },
    },
  });
  const { ctx } = workspace;
  project = ctx.repos.projects.insert(createProject("Renders"));
  ctx.repos.projects.putMedia(project.id, { id: "camera", kind: "video", name: "Camera", path: "camera.mp4", duration: 30, hasAudio: true }, "ready");
  version = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 30 }]), { parent: null }).version;
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const program of programs.splice(0)) program.kill();
  await workspace.ctx.close();
  rmSync(directory, { recursive: true, force: true });
});

const settle = async (held?: ReadonlySet<Promise<unknown>>) => {
  for (;;) {
    const tasks = [...workspace.ctx.pending].filter(task => !held?.has(task));
    if (!tasks.length) return;
    await Promise.allSettled(tasks);
  }
};
const section = () => ({ projectId: project.id, version, kind: "segment", quality: "delivery", range: { start: 1, end: 3 } }) as const;

it("shares an audition only with listeners, then reuses the finished picture for the same sound", async () => {
  const { ctx } = workspace;
  const draw = vi.spyOn(ctx.render, "renderRange");
  const input = { ...section(), quality: "preview" as const };
  const sound = { ...input, audioOnly: true as const };
  const first = ctx.renders.request(sound);
  expect(ctx.renders.request(sound).id).toBe(first.id);
  await settle();
  expect(draw.mock.calls[0]![4].audioOnly).toBe(true);
  expect(ctx.renders.request(sound).id).toBe(first.id);
  const current = ctx.repos.projects.get(project.id)!;
  expect(await ctx.renders.coveringPreview(current, version, input.range, 1)).toBeUndefined();
  const picture = ctx.renders.request(input);
  expect(picture.key).not.toBe(first.key);
  expect(picture.previewContentKey).not.toBe(first.previewContentKey);
  await settle();
  expect(draw.mock.calls[1]![4].audioOnly).toBeUndefined();
  expect(ctx.renders.request(sound).id).toBe(picture.id);
  expect((await ctx.renders.coveringPreview(current, version, input.range, 1))?.id).toBe(picture.id);
});

it("uses the player's program mix when auditioning whole sections", async () => {
  const { ctx } = workspace;
  const assemble = vi.spyOn(ctx.render, "renderFullCached").mockImplementation(async (_p, _t, _cache, file) => {
    writeFileSync(file, "assembled");
    return { encoder: "copy", rendered: 0 };
  });
  const range = ctx.renders.sectionWindow(project, version, section().range);
  const input = { ...section(), quality: "preview" as const, range };
  const first = ctx.renders.request({ ...input, audioOnly: true });
  expect(first.audioOnly).toBe(true);
  await settle();
  expect(assemble).toHaveBeenCalledOnce();
  expect(assemble.mock.calls[0]![4]).toMatchObject({ audioOnly: true, exportRange: range });
});

it.each(["preview", "proxy"] as const)("rebuilds an older %s request that has no separate source key", async kind => {
  const { ctx } = workspace;
  const draw = vi.spyOn(ctx.render, "renderRange");
  const input = { ...section(), kind, quality: "preview" as const };
  const first = ctx.renders.request(input);
  await settle();
  const done = ctx.repos.renders.get(first.id)!;
  expect(done.state).toBe("done");
  expect(done.previewContentKey).toBeUndefined();
  const old = ctx.repos.renders.put({ ...done, key: done.key.replace(`-mix${DELIVERY_AUDIO_REVISION}`, "") });
  expect(ctx.renders.isCurrent(old, project)).toBe(false);
  const rebuilt = ctx.renders.request(input);
  await settle();
  expect(rebuilt.id).not.toBe(old.id);
  expect(ctx.renders.request(input).id).toBe(rebuilt.id);
  expect(draw).toHaveBeenCalledTimes(2);
});

it("finds a scrub frame by indexed preview bounds, still preferring the shortest current file", async () => {
  const { ctx } = workspace;
  vi.spyOn(ctx.render, "renderFullCached").mockImplementation(async (_p, _t, _c, file) => { writeFileSync(file, "full"); });
  const full = ctx.renders.request({ ...section(), kind: "full", quality: "preview", range: null });
  await settle();
  const part = ctx.renders.request({ ...section(), kind: "playback", quality: "preview" });
  await settle();
  const inputs = ctx.repos.projects.get(project.id)!;
  const find = (start: number) => ctx.renders.coveringPreview(inputs, version, { start, end: start + 0.1 }, 1);
  const prepare = vi.spyOn(ctx.db, "prepare");
  expect((await find(1))?.id).toBe(part.id);
  expect((await find(3))?.id).toBe(full.id);
  const query = prepare.mock.calls.find(([sql]) => sql.includes("FROM renders") && sql.includes("$.range.start"))![0];
  expect(ctx.db.prepare("EXPLAIN QUERY PLAN " + query).all()).toContainEqual(
    expect.objectContaining({ detail: expect.stringContaining("renders_covering_preview") }));
  ctx.repos.renders.put({ ...ctx.repos.renders.get(part.id)!, state: "cancelled" });
  expect((await find(1))?.id).toBe(full.id);
});

it("keeps HDR playback separate from the SDR file, its cached pictures and exports", async () => {
  const { ctx, app } = workspace;
  const assemble = vi.spyOn(ctx.render, "renderFullCached").mockImplementation(async (_p, _t, _cache, out) => { writeFileSync(out, "movie"); });
  const url = "/api/projects/" + project.id + "/renders";
  const headers = { Authorization: `Bearer ${accessToken(ctx)}`, "Content-Type": "application/json" };
  const request = (body: object) => app.request(url, { method: "POST", headers,
    body: JSON.stringify({ version, quality: "preview", kind: "full", ...body }) });
  expect((await request({ hdrPreview: true, quality: "delivery" })).status).toBe(400);
  expect((await request({ hdrPreview: true, range: { start: 0, end: 1 } })).status).toBe(400);
  const { render: hdr } = await (await request({ hdrPreview: true })).json();
  await settle();
  expect(hdr.hdrPreview).toBe(true);
  expect(assemble.mock.calls[0]?.[4].hdrPreview).toBe(true);
  expect(ctx.renders.fullPreview(project, version)).toBeUndefined();
  expect(await ctx.renders.coveringPreview(project, version, { start: 0, end: 1 }, 1)).toBeUndefined();
  const { render: sdr } = await (await request({})).json();
  await settle();
  expect(hdr.key).not.toBe(sdr.key);
  expect(hdr.previewContentKey).not.toBe(sdr.previewContentKey);
  expect(assemble).toHaveBeenCalledTimes(2);
  const { fullRenderKeys } = await (await app.request(url + "?kind=full&version=" + version, { headers })).json();
  expect(fullRenderKeys).toMatchObject({ preview: sdr.key, hdrPreview: hdr.key });
  expect((await (await request({ hdrPreview: true })).json()).render.id).toBe(hdr.id);
});

it("plays cold fragments and review windows independently of measurement, pins a stream's gain and keeps exports exact", async () => {
  const { ctx, app } = workspace;
  const audio = await import("@scarlet/render");
  let ready = false;
  vi.spyOn(audio, "loudnessReady").mockImplementation(async () => ready);
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const measure = vi.spyOn(audio, "resolveLoudness").mockImplementation(async (_project, timeline) => {
    await gate;
    ready = true;
    return timeline;
  });
  const timeline = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 30 }]);
  timeline.audioEffects = [{ type: "loudnorm", params: { i: -14 }, enabled: true }];
  const v = storeVersion(ctx, project.id, timeline, { parent: version }).version;
  const play = (stream: string, start = 0) => post("/renders?wait=1&stream=" + stream,
    { version: v, kind: "playback", quality: "preview", range: { start, end: start + 4 } });
  const post = (path: string, body: unknown) => app.request("/api/projects/" + project.id + path, {
    method: "POST", headers: { Authorization: `Bearer ${accessToken(ctx)}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const fragment = vi.spyOn(ctx.render, "renderPlaybackSegment");
  const assemble = vi.spyOn(ctx.render, "renderFullCached").mockImplementation(async (_p, _t, _cache, out) => { writeFileSync(out, "movie"); });
  const window = () => post(`/versions/${v}/cut-playback-file`, { start: 0, end: 3 });
  try {
    expect(await ctx.renders.playbackLevels(project, v, "abandoned")).toBe(true);
    expect(measure).not.toHaveBeenCalled();
    const [a, b] = await Promise.all([play("one"), play("one", 4)]);
    expect(await a.text()).toBe("fragment");
    expect(await b.text()).toBe("fragment");
    expect(fragment.mock.calls.map(call => call[5].temporaryLevels)).toEqual([true, true]);
    const cold = await (await window()).json();
    expect(cold.temporaryLevels).toBe(true);
    expect(assemble.mock.calls[0]![4].temporaryLevels).toBe(true);
    expect(measure).toHaveBeenCalledTimes(1);
    expect(ready).toBe(false);
    finish();
    await settle();
    expect(await (await play("one", 8)).text()).toBe("fragment");
    expect(fragment.mock.calls.at(-1)![5].temporaryLevels).toBe(true);
    expect(await (await play("new")).text()).toBe("fragment");
    expect(fragment.mock.calls.at(-1)![5].temporaryLevels).toBeUndefined();
    const exact = await (await window()).json();
    expect(exact.temporaryLevels).toBeUndefined();
    expect(exact.renderId).not.toBe(cold.renderId);
    expect(assemble.mock.calls.at(-1)![4].temporaryLevels).toBeUndefined();
    const delivery = await post("/renders", { version: v, kind: "export", quality: "delivery", temporaryLevels: true });
    expect(delivery.status).toBe(201);
    await settle();
    expect(assemble.mock.calls.at(-1)![4]).toMatchObject({ quality: "delivery" });
    expect(assemble.mock.calls.at(-1)![4].temporaryLevels).toBeUndefined();
  } finally {
    finish();
  }
});

it("starts the playhead's section beside a full set of guesses instead of killing one, when the computer sizes the queue", async () => {
  const { ctx } = workspace;
  // This case needs spare memory for an urgent slot, independent of load on the test machine.
  const limits = machine.effectiveRenderLimits(ctx.settings(), {
    cores: 8, memory: 16 * 1024 ** 3, available: 8 * 1024 ** 3, compressorRatio: 0,
  });
  vi.spyOn(machine, "effectiveRenderLimits").mockReturnValue(limits);
  const slots = limits.concurrency;
  const releases: Array<() => void> = [];
  const draw = vi.spyOn(ctx.render, "renderPlaybackSegment").mockImplementation(async (_p, _t, range, _c, out, opts) => {
    if (range.start < 20) await new Promise<void>(resolve => {
      releases.push(resolve);
      opts.signal!.addEventListener("abort", () => resolve(), { once: true });
    });
    writeFileSync(out, "fragment");
  });
  const input = (start: number) => ({ projectId: project.id, version, kind: "playback" as const, quality: "preview" as const, range: { start, end: start + 1 } });
  const guesses = Array.from({ length: slots }, (_, i) => ctx.renders.request({ ...input(i * 2), speculative: true }, `guess-${i}`));
  await vi.waitFor(() => expect(draw).toHaveBeenCalledTimes(slots));
  const playing = ctx.renders.request(input(24), "viewer");
  await vi.waitFor(() => expect(ctx.repos.renders.get(playing.id)?.state).toBe("done"));
  // None of the guesses was killed to make room.
  expect(lines.some(line => line.includes("preempted"))).toBe(false);
  for (const [i, guess] of guesses.entries()) expect(draw.mock.calls[i]![5].signal!.aborted, guess.id).toBe(false);
  for (const go of releases.splice(0)) go();
  await settle();
  for (const guess of guesses) expect(ctx.repos.renders.get(guess.id)?.state).toBe("done");
});

it("lets a whole-video cache that's let go of finish the batches it's encoding instead of killing them", async () => {
  const { ctx } = workspace;
  let stopped: AbortSignal | undefined, killed: AbortSignal | undefined;
  let saw!: () => void;
  const seen = new Promise<void>(resolve => { saw = resolve; });
  vi.spyOn(ctx.render, "renderFullCached").mockImplementation(async (_p, _t, _c, _file, opts) => {
    stopped = opts.stopBeforeBatch;
    killed = opts.signal;
    // The batch under way finishes, then the cache stops before the next.
    await new Promise<void>(resolve => opts.stopBeforeBatch!.addEventListener("abort", () => resolve(), { once: true }));
    saw();
    opts.stopBeforeBatch!.throwIfAborted();
  });
  const full = ctx.renders.request({ projectId: project.id, version, kind: "full", quality: "preview", range: null }, "player");
  await vi.waitFor(() => expect(stopped).toBeDefined());
  ctx.renders.release(full.id, "player");
  expect(ctx.repos.renders.get(full.id)?.state).toBe("cancelled");
  await seen;
  expect(killed!.aborted).toBe(false);
  await settle();
  expect(ctx.repos.renders.get(full.id)?.state).toBe("cancelled");
  expect(lines.some(line => line.includes("winding down"))).toBe(true);
  expect(lines.some(line => line.includes(`${full.id} failed`))).toBe(false);
});

it("lets a guess wait for a full preview but still yields to the playhead", async () => {
  const { ctx } = workspace;
  ctx.repos.settings.update({ render: { concurrency: 1 } });
  const order: string[] = [];
  const untilAbort = (signal: AbortSignal) => new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
  vi.spyOn(ctx.render, "renderFullCached").mockImplementationOnce(async (_p, _t, _c, _out, opts) => {
    order.push("full"); await untilAbort(opts.signal!);
  }).mockImplementation(async (_p, _t, _c, out) => { order.push("full"); writeFileSync(out, "full"); });
  vi.spyOn(ctx.render, "renderPlaybackSegment").mockImplementation(async (_p, _t, range, _c, out) => {
    order.push(range.start ? "play" : "warm"); writeFileSync(out, "fragment");
  });
  const input = { projectId: project.id, version, quality: "preview" } as const;
  const full = ctx.renders.request({ ...input, kind: "full", range: null }, "cache");
  const warm = ctx.renders.request({ ...input, kind: "playback", range: { start: 0, end: 4 }, speculative: true }, "next");
  const interruptedBeforePlay = lines.some(line => line.includes("preempted"));
  const playing = ctx.renders.request({ ...input, kind: "playback", range: { start: 8, end: 12 } }, "viewer");
  await settle();
  expect(interruptedBeforePlay).toBe(false);
  expect(order).toEqual(["full", "play", "warm", "full"]);
  for (const render of [full, warm, playing]) expect(ctx.repos.renders.get(render.id)?.state).toBe("done");
});

it("lets Play interrupt a guess before a whole preview even when the preview started last", async () => {
  const { ctx } = workspace;
  ctx.repos.settings.update({ render: { concurrency: 2, concurrencyChosen: true } });
  let finish!: () => void;
  const ready = new Promise<void>(resolve => { finish = resolve; });
  const full = vi.spyOn(ctx.render, "renderFullCached").mockImplementation(async (_p, _t, _c, file) => {
    await ready;
    writeFileSync(file, "preview");
  });
  const warm = vi.spyOn(ctx.render, "renderRange").mockImplementation(async (_p, _t, _range, file) => {
    await ready;
    writeFileSync(file, "window");
  });
  const input = { ...section(), quality: "preview" as const };
  const guess = ctx.renders.request({ ...input, speculative: true }, "review");
  const cache = ctx.renders.request({ ...input, kind: "full", range: null }, "cache");
  const viewer = ctx.renders.request({ ...input, kind: "playback", range: { start: 8, end: 12 } }, "viewer");
  try {
    expect(full.mock.calls[0]![4].signal!.aborted).toBe(false);
    expect(warm.mock.calls[0]![4].signal!.aborted).toBe(true);
  } finally { finish(); await settle(); }
  expect(full).toHaveBeenCalledTimes(1);
  for (const job of [guess, cache, viewer]) expect(ctx.repos.renders.get(job.id)?.state).toBe("done");
});

it("shares four background encoders between a cache and at most two guesses on a large computer", async () => {
  const { ctx } = workspace;
  vi.spyOn(machine, "effectiveRenderLimits").mockReturnValue({ concurrency: 8, burst: 2, lowMemory: false });
  vi.spyOn(machine, "renderConcurrency").mockReturnValue(8);
  const { encoding, finishAll } = wholeVideoRenders(ctx);
  const gates = Array.from({ length: 6 }, () => Promise.withResolvers<void>());
  const draw = vi.spyOn(ctx.render, "renderPlaybackSegment").mockImplementation(async (_p, _t, range, _c, file) => {
    await gates[range.start / 2]!.promise;
    writeFileSync(file, "fragment");
  });
  const input = (start: number) => ({ projectId: project.id, version, kind: "playback" as const, quality: "preview" as const, range: { start, end: start + 1 } });
  const guesses = Array.from({ length: 6 }, (_, i) => ctx.renders.request({ ...input(i * 2), speculative: true }, "guess"));
  const full = ctx.renders.request({ ...input(0), kind: "full", range: null }, "cache");
  await turns();
  try {
    expect(draw).toHaveBeenCalledTimes(2);
    expect(encoding.size).toBe(2);
    const opened = ctx.renders.request(input(10), "viewer");
    expect(opened.id).toBe(guesses.at(-1)!.id);
    expect(draw.mock.calls.map(call => call[2].start)).toEqual([0, 2, 10]);
    // When the viewer leaves, the same worker becomes a guess again. Let it finish,
    // and count it against the limit before starting any more.
    ctx.renders.release(opened.id, "viewer");
    gates[0]!.resolve();
    await turns();
    expect(draw).toHaveBeenCalledTimes(3);
    gates[1]!.resolve();
    await turns();
    expect(draw).toHaveBeenCalledTimes(4);
    expect(lines.some(line => line.includes("preempted"))).toBe(false);
  } finally { for (const gate of gates) gate.resolve(); await finishAll(); }
  for (const job of [...guesses, full]) expect(ctx.repos.renders.get(job.id)?.state).toBe("done");
});

it("gives a waiting cache the next free encoder while another guess is running", async () => {
  const { ctx } = workspace;
  ctx.repos.settings.update({ render: { concurrency: 2, concurrencyChosen: true } });
  const first = Promise.withResolvers<void>(), others = Promise.withResolvers<void>();
  const draw = vi.spyOn(ctx.render, "renderPlaybackSegment").mockImplementation(async (_p, _t, range, _c, file) => {
    await (range.start === 0 ? first : others).promise;
    writeFileSync(file, "fragment");
  });
  const full = vi.spyOn(ctx.render, "renderFullCached").mockImplementation(async (_p, _t, _c, file) => {
    await others.promise;
    writeFileSync(file, "preview");
  });
  const input = { projectId: project.id, version, quality: "preview" } as const;
  for (const start of [0, 4, 8]) ctx.renders.request({ ...input, kind: "playback", range: { start, end: start + 4 }, speculative: true }, "guess");
  ctx.renders.request({ ...input, kind: "full", range: null }, "cache");
  first.resolve();
  await turns();
  try {
    expect(full).toHaveBeenCalledOnce();
    expect(draw).toHaveBeenCalledTimes(2);
  } finally { others.resolve(); await settle(); }
  expect(draw).toHaveBeenCalledTimes(3);
});

function previewOrder(ctx: ScarletApp["ctx"]) {
  const first = Promise.withResolvers<void>();
  const order: string[] = [];
  vi.spyOn(ctx.render, "renderPlaybackSegment").mockImplementation(async (_p, _t, range, _c, file) => {
    order.push(String(range.start));
    if (!range.start) await first.promise;
    writeFileSync(file, "fragment");
  });
  vi.spyOn(ctx.render, "renderFullCached").mockImplementation(async (_p, _t, _c, file) => {
    order.push("cache");
    writeFileSync(file, "preview");
  });
  return { order, first };
}

it.each(["guess", "standby", "busy"] as const)("shares one free encoder in arrival order with a backlog of %s reads", async mode => {
  const { ctx } = workspace;
  ctx.repos.settings.update({ render: { concurrency: mode === "busy" ? 2 : 1, concurrencyChosen: true } });
  const release = Promise.withResolvers<void>();
  if (mode === "busy") {
    vi.spyOn(ctx.render, "renderRange").mockImplementation(async (_p, _t, _r, file) => {
      await release.promise;
      writeFileSync(file, "requested");
    });
    ctx.renders.request(section());
  }
  // The busy encoder stays occupied until the ordering check. Wait for the other
  // encoder to drain the backlog, even when file writes take longer than a second.
  const held = new Set(ctx.pending);
  const { order, first } = previewOrder(ctx);
  const input = { projectId: project.id, version, quality: "preview" } as const;
  const read = (start: number) => ctx.renders.request({ ...input, kind: "playback", range: { start, end: start + 1 },
    ...(mode === "guess" || mode === "busy" ? { speculative: true } : { playbackPriority: mode }) }, "reader");
  read(0);
  for (let i = 1; i <= 5; i++) {
    const saved = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: i, end: 30 }]), { parent: version });
    ctx.renders.request({ ...input, version: saved.version, kind: "full", range: null }, "cache");
    read(i);
  }
  first.resolve();
  try {
    await settle(held);
    expect(order).toHaveLength(11);
    expect(order).toEqual(["0", "cache", "1", "cache", "2", "cache", "3", "cache", "4", "cache", "5"]);
  } finally { release.resolve(); await settle(); }
  expect(lines.some(line => line.includes("preempted"))).toBe(false);
});

it("gives the section right after a paused seek the first spare encoder before a cache or a guess", async () => {
  const { ctx } = workspace;
  ctx.repos.settings.update({ render: { concurrency: 1 } });
  const { order, first } = previewOrder(ctx);
  const input = { projectId: project.id, version, kind: "playback", quality: "preview" } as const;
  ctx.renders.request({ ...input, range: { start: 0, end: 4 } }, "viewer");
  ctx.renders.request({ ...input, kind: "full", range: null }, "cache");
  ctx.renders.request({ ...input, range: { start: 8, end: 12 }, speculative: true }, "guess");
  const next = ctx.renders.request({ ...input, range: { start: 4, end: 8 }, playbackPriority: "standby" }, "near");
  ctx.renders.setPlaybackPriority(next.id, "near", "next");
  first.resolve();
  await settle();
  expect(order).toEqual(["0", "4", "cache", "8"]);
});

it("does not refill a critical memory slot with the next guess and lets a viewer promote it", async () => {
  const { ctx } = workspace;
  let limits = { concurrency: 1, burst: 0, lowMemory: true };
  vi.spyOn(machine, "effectiveRenderLimits").mockImplementation(() => limits);
  const draw = vi.spyOn(ctx.render, "renderPlaybackSegment");
  const first = { ...section(), kind: "playback", quality: "preview" } as const;
  const next = { ...first, range: { start: 4, end: 8 } };
  const cold = ctx.renders.request({ ...first, speculative: true }, "guess");
  const opened = ctx.renders.request({ ...next, speculative: true }, "guess");
  expect(draw).not.toHaveBeenCalled();
  expect(ctx.renders.request(next, "viewer").id).toBe(opened.id);
  await settle();
  expect(draw).toHaveBeenCalledTimes(1);
  expect(ctx.repos.renders.get(cold.id)?.state).toBe("queued");
  limits = { concurrency: 2, burst: 1, lowMemory: false };
  ctx.renders.onMemoryChange();
  await settle();
  expect(ctx.repos.renders.get(cold.id)?.state).toBe("done");
});

it.each(["promote", "cancel"])("lets a request %s a preview while it waits to restart", async action => {
  const { ctx } = workspace;
  ctx.repos.settings.update({ render: { concurrency: 1 } });
  const draw = vi.spyOn(ctx.render, "renderFullCached")
    .mockImplementationOnce(async (_p, _t, _c, _file, { signal }) => {
      await new Promise<void>(resolve => signal!.addEventListener("abort", () => resolve(), { once: true }));
    })
    .mockImplementation(async (_p, _t, _c, file) => { writeFileSync(file, "done"); });
  const preview = { projectId: project.id, version, kind: "full", quality: "preview", range: null } as const;
  const full = ctx.renders.request(preview, "cache");
  ctx.renders.request({ ...preview, kind: "playback", range: { start: 0, end: 4 } }, "viewer");
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(ctx.repos.renders.get(full.id)?.state).toBe("queued");
  if (action === "promote") {
    expect(ctx.renders.request(preview).id).toBe(full.id);
    expect(draw).toHaveBeenCalledTimes(2);
    expect(draw.mock.calls[1]![4].shortPreviewRuns).toBe(false);
  } else {
    ctx.renders.release(full.id, "cache");
  }
  await settle();
  expect(ctx.repos.renders.get(full.id)?.state).toBe(action === "promote" ? "done" : "cancelled");
  expect(draw).toHaveBeenCalledTimes(action === "promote" ? 2 : 1);
});

it("lets Play interrupt a long inspection preview and resumes it under the same request", async () => {
  const { ctx } = workspace;
  ctx.repos.settings.update({ render: { concurrency: 1 } });
  const order: string[] = [];
  vi.spyOn(ctx.render, "renderRange").mockImplementationOnce(async (_p, _t, _r, _file, opts) => {
    order.push("inspect");
    await new Promise<void>(resolve => opts.signal!.addEventListener("abort", () => resolve(), { once: true }));
  }).mockImplementation(async (_p, _t, _r, file) => { order.push("resume"); writeFileSync(file, "inspection"); });
  vi.spyOn(ctx.render, "renderPlaybackSegment").mockImplementation(async (_p, _t, range, _c, file) => {
    order.push(range.start ? "play" : "prepare"); writeFileSync(file, "fragment");
  });
  const inspection = ctx.renders.request({ ...section(), quality: "preview" });
  const input = { projectId: project.id, version, kind: "playback", quality: "preview" } as const;
  const next = ctx.renders.request({ ...input, range: { start: 0, end: 4 }, speculative: true }, "next");
  expect(order).toEqual(["inspect"]);
  const playing = ctx.renders.request({ ...input, range: { start: 8, end: 12 } }, "viewer");
  await settle();
  expect(order).toEqual(["inspect", "play", "resume", "prepare"]);
  for (const render of [inspection, next, playing]) expect(ctx.repos.renders.get(render.id)?.state).toBe("done");
});

it.each(["open", "closed", "inspection"] as const)("lets only the playhead interrupt an open review movie and respects its remaining readers (%s)", async state => {
  const { ctx } = workspace;
  ctx.repos.settings.update({ render: { concurrency: 1, concurrencyChosen: true } });
  const order: string[] = [];
  const movie = vi.spyOn(ctx.render, "renderFullCached").mockImplementationOnce(async (_p, _t, _c, file, { signal }) => {
    order.push("review");
    writeFileSync(file, "partial");
    await new Promise<void>(resolve => signal!.addEventListener("abort", () => resolve(), { once: true }));
  }).mockImplementation(async (_p, _t, _c, file) => {
    order.push("resume");
    writeFileSync(file, "finished");
  });
  vi.spyOn(ctx.render, "renderPlaybackSegment").mockImplementation(async (_p, _t, _r, _c, file) => {
    order.push("play");
    writeFileSync(file, "fragment");
  });
  const review = requestCutPlaybackFile(ctx, project, version, section().range, "card", undefined, true);
  if (state === "inspection") {
    expect(ctx.renders.request({ ...section(), quality: "preview", range: review.range }).id).toBe(review.id);
  }
  const first = movie.mock.calls[0]!;
  const playing = ctx.renders.request({ ...section(), kind: "playback", quality: "preview", range: { start: 0, end: 4 },
    playbackPriority: "ahead" }, "player");
  try {
    expect(first[4].signal!.aborted).toBe(false);
    ctx.renders.setPlaybackPriority(playing.id, "player", "playback");
    expect(first[4].signal!.aborted).toBe(true);
    if (state !== "open") ctx.renders.release(review.id, "card");
  } finally {
    if (!first[4].signal!.aborted) ctx.renders.cancel(review.id);
    await settle();
  }
  expect(order).toEqual(state === "closed" ? ["review", "play"] : ["review", "play", "resume"]);
  expect(ctx.repos.renders.get(playing.id)?.state).toBe("done");
  expect(ctx.repos.renders.get(review.id)?.state).toBe(state === "closed" ? "cancelled" : "done");
  if (state === "closed") expect(existsSync(first[3])).toBe(false);
});

it("keeps the next section in flight when an inspection can yield to the playhead instead", async () => {
  const { ctx } = workspace;
  ctx.repos.settings.update({ render: { concurrency: 2, concurrencyChosen: true } });
  let finish!: () => void;
  const ready = new Promise<void>(resolve => { finish = resolve; });
  const inspect = vi.spyOn(ctx.render, "renderRange").mockImplementationOnce(async (_p, _t, _r, _file, opts) => {
    await Promise.race([ready, new Promise<void>(resolve => opts.signal!.addEventListener("abort", () => resolve(), { once: true }))]);
  });
  const draw = vi.spyOn(ctx.render, "renderPlaybackSegment").mockImplementation(async (_p, _t, _r, _c, file) => {
    await ready;
    writeFileSync(file, "fragment");
  });
  const input = { projectId: project.id, version, quality: "preview", kind: "playback" } as const;
  ctx.renders.request({ ...section(), quality: "preview" });
  ctx.renders.request({ ...input, range: { start: 4, end: 8 }, playbackPriority: "ahead" }, "next");
  ctx.renders.request({ ...input, range: { start: 0, end: 4 } }, "play");
  try {
    expect(inspect.mock.calls[0]![4].signal!.aborted).toBe(true);
    expect(draw.mock.calls[0]![5].signal!.aborted).toBe(false);
  } finally { finish(); await settle(); }
  expect(draw).toHaveBeenCalledTimes(2);
});

it.each(["delivery", "saved preview", "requested full preview", "YouTube preview"] as const)("never interrupts an explicit %s for playback", async mode => {
  const { ctx } = workspace;
  ctx.repos.settings.update({ render: { concurrency: 1 } });
  let finish!: () => void;
  let background: (() => boolean) | undefined;
  const encode = vi.spyOn(ctx.render, "renderFullCached").mockImplementation(async (_p, _t, _c, file) => {
    background = editorFirst.current();
    await new Promise<void>(resolve => { finish = resolve; });
    writeFileSync(file, "finished");
  });
  const input = { projectId: project.id, version, kind: "full", range: null,
    quality: mode === "delivery" ? "delivery" : "preview" } as const;
  const render = mode === "requested full preview" ? ctx.renders.request(input)
    : ctx.renders.request(input, crypto.randomUUID(), mode === "YouTube preview" ? "youtube" : { ticket: 2, name: "Movie.mp4" });
  const playing = ctx.renders.request({ ...section(), kind: "playback", quality: "preview" }, "viewer");
  try {
    expect(encode.mock.calls[0]![4].signal?.aborted).toBe(false);
    expect(background?.()).toBe(false);
    expect(ctx.repos.renders.get(playing.id)?.state).toBe("queued");
  } finally { finish(); await settle(); }
  expect(encode).toHaveBeenCalledTimes(1);
  for (const job of [render, playing]) expect(ctx.repos.renders.get(job.id)?.state).toBe("done");
});

it("promotes the same preparation when its viewer arrives and preserves playback when the preparation leaves", async () => {
  const { ctx } = workspace;
  ctx.repos.settings.update({ render: { concurrency: 1 } });
  let finish!: () => void;
  let background: (() => boolean) | undefined;
  const encode = vi.spyOn(ctx.render, "renderPlaybackSegment").mockImplementationOnce(async (_p, _t, _r, _c, out, opts) => {
    background = editorFirst.current();
    await new Promise<void>(resolve => {
      finish = resolve;
      opts.signal!.addEventListener("abort", () => resolve(), { once: true });
    });
    writeFileSync(out, "shared fragment");
  }).mockImplementation(async (_p, _t, _r, _c, out) => { writeFileSync(out, "second fragment"); });
  const input = { projectId: project.id, version, kind: "playback", quality: "preview", range: { start: 0, end: 4 } } as const;
  const warm = ctx.renders.request({ ...input, speculative: true }, "next");
  expect(background?.()).toBe(true);
  expect(ctx.renders.request(input, "viewer").id).toBe(warm.id);
  expect(background?.()).toBe(false);
  const other = ctx.renders.request({ ...input, range: { start: 8, end: 12 } }, "second viewer");
  ctx.renders.release(warm.id, "next");
  expect(encode.mock.calls[0]![5].signal?.aborted).toBe(false);
  expect(ctx.repos.renders.get(other.id)?.state).toBe("queued");
  finish();
  await settle();
  expect(encode).toHaveBeenCalledTimes(2);
  expect(ctx.repos.renders.get(warm.id)?.state).toBe("done");
});

it("serves the visible frame before two earlier waits, then the next section, then the parked decoder", async () => {
  const { ctx } = workspace;
  ctx.repos.settings.update({ render: { concurrency: 1 } });
  const input = (start: number) => ({ projectId: project.id, version, kind: "playback" as const,
    quality: "preview" as const, range: { start, end: start + 4 } });
  const order: number[] = [];
  let free!: () => void;
  vi.spyOn(ctx.render, "renderPlaybackSegment").mockImplementation(async (_p, _t, range, _c, file) => {
    order.push(range.start);
    if (!range.start) await new Promise<void>(resolve => { free = resolve; });
    writeFileSync(file, "fragment");
  });
  ctx.renders.request(input(0), "occupied");
  const parked = ctx.renders.request(input(4), "parked");
  ctx.renders.setPlaybackPriority(parked.id, "parked", "standby");
  ctx.renders.request({ ...input(8), playbackPriority: "ahead" }, "next");
  const requested = ctx.renders.request({ ...input(12), playbackPriority: "standby" }, "visible");
  ctx.renders.setPlaybackPriority(requested.id, "visible", "playback");
  free();
  await settle();
  expect(order).toEqual([0, 12, 8, 4]);
});

it.each(["ahead", "next"] as const)("keeps passive reads behind a full cache and lets playback preempt %s", async priority => {
  const { ctx } = workspace;
  ctx.repos.settings.update({ render: { concurrency: 1 } });
  const input = { projectId: project.id, version, quality: "preview" } as const;
  const order: string[] = [];
  let finish!: () => void;
  const ready = new Promise<void>(resolve => { finish = resolve; });
  const full = vi.spyOn(ctx.render, "renderFullCached").mockImplementation(async (_p, _t, _c, file) => {
    order.push("cache");
    await ready;
    writeFileSync(file, "preview");
  });
  const draw = vi.spyOn(ctx.render, "renderPlaybackSegment").mockImplementation(async (_p, _t, range, _c, file, opts) => {
    order.push(String(range.start));
    if (order.length === 2) await new Promise<void>(resolve => opts.signal!.addEventListener("abort", () => resolve(), { once: true }));
    if (!opts.signal!.aborted) writeFileSync(file, "fragment");
  });
  ctx.renders.request({ ...input, kind: "full", range: null }, "cache");
  const wait = (start: number) => ctx.renders.request({ ...input, kind: "playback", range: { start, end: start + 4 }, playbackPriority: "standby" }, String(start));
  const next = wait(4), visible = wait(8);
  ctx.renders.setPlaybackPriority(next.id, "4", "next");
  try { expect(full.mock.calls[0]![4].signal!.aborted).toBe(false); } finally { finish(); }
  await vi.waitFor(() => expect(draw).toHaveBeenCalledTimes(1));
  ctx.renders.setPlaybackPriority(next.id, "4", priority);
  ctx.renders.setPlaybackPriority(visible.id, "8", priority);
  expect(draw.mock.calls[0]![5].signal!.aborted).toBe(false);
  ctx.renders.setPlaybackPriority(visible.id, "8", "playback");
  expect(draw.mock.calls[0]![5].signal!.aborted).toBe(true);
  await settle();
  expect(order).toEqual(["cache", "4", "8", "4"]);
});

it.each(["played", "demoted", "exported", "cancelled", "shared"])("pauses new batches of an active cache during playback until %s", async action => {
  const { ctx } = workspace;
  ctx.repos.settings.update({ render: { concurrency: 2, concurrencyChosen: true } });
  const input = { projectId: project.id, version, quality: "preview" } as const;
  let next!: () => void, finish!: () => void;
  const firstBatch = new Promise<void>(resolve => { next = resolve; });
  const picture = new Promise<void>(resolve => { finish = resolve; });
  let resumed = false;
  const full = vi.spyOn(ctx.render, "renderFullCached").mockImplementation(async (_p, _t, _c, file, opts) => {
    await firstBatch;
    await opts.beforePictureBatch!(opts.signal!);
    resumed = true;
    if (!opts.signal!.aborted) writeFileSync(file, "preview");
  });
  vi.spyOn(ctx.render, "renderPlaybackSegment").mockImplementation(async (_p, _t, _r, _c, file) => {
    await picture;
    writeFileSync(file, "fragment");
  });
  const preview = { ...input, kind: "full", range: null } as const;
  const cache = ctx.renders.request(preview, "cache");
  const section = { ...input, kind: "playback", range: { start: 0, end: 4 } } as const;
  const play = ctx.renders.request({ ...section, playbackPriority: action === "shared" ? "standby" : "playback" }, "view");
  if (action === "shared") {
    // A reader on a later revision borrows the active worker to make the same section.
    const other = storeVersion(ctx, project.id, { ...ctx.repos.versions.get(project.id, version)!.timeline, name: "New cut" },
      { parent: version, changeId: "new-edit" }).version;
    const alias = ctx.renders.request({ ...section, version: other }, "other");
    expect(alias.previewContentKey).toBe(play.previewContentKey);
    ctx.renders.release(play.id, "view");
  }
  try {
    next();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(resumed).toBe(false);
    expect(full.mock.calls[0]![4].signal!.aborted).toBe(false);
    if (action === "played" || action === "shared") finish();
    if (action === "demoted") ctx.renders.setPlaybackPriority(play.id, "view", "ahead");
    if (action === "exported") ctx.renders.request(preview, crypto.randomUUID(), { ticket: 1, name: "Interview.mp4" });
    if (action === "cancelled") ctx.renders.release(cache.id, "cache");
    await vi.waitFor(() => expect(resumed).toBe(true));
  } finally { next(); finish(); await settle(); }
  expect(full).toHaveBeenCalledTimes(1);
  expect(ctx.repos.renders.get(cache.id)?.state).toBe(action === "cancelled" ? "cancelled" : "done");
});

it("keeps the final copy and lends at most one extra slot to the playhead during assembly", async () => {
  const { ctx } = workspace;
  ctx.repos.settings.update({ render: { concurrency: 1 } });
  const input = { projectId: project.id, version, quality: "preview" } as const;
  let finish!: () => void;
  const ready = new Promise<void>(resolve => { finish = resolve; });
  const full = vi.spyOn(ctx.render, "renderFullCached").mockImplementation(async (_p, _t, _c, file, opts) => {
    opts.onAssembling!();
    await ready;
    writeFileSync(file, "preview");
  });
  const draw = vi.spyOn(ctx.render, "renderPlaybackSegment").mockImplementation(async (_p, _t, _r, _c, file) => {
    await ready;
    writeFileSync(file, "fragment");
  });
  ctx.renders.request({ ...input, kind: "full", range: null }, "cache");
  const play = (start: number, playbackPriority: "ahead" | "playback") =>
    ctx.renders.request({ ...input, kind: "playback", range: { start, end: start + 4 }, playbackPriority }, "view");
  try {
    play(0, "ahead");
    expect(draw).not.toHaveBeenCalled();
    play(4, "playback");
    play(8, "playback");
    expect(draw.mock.calls.map(call => call[2].start)).toEqual([4]);
    expect(full.mock.calls[0]![4].signal!.aborted).toBe(false);
  } finally { finish(); await settle(); }
  expect(full).toHaveBeenCalledTimes(1);
  expect(draw).toHaveBeenCalledTimes(3);
});

it("lets the playhead pass a pending neighbor, keeps the neighbor when another slot is freeing and resumes it at normal priority", async () => {
  const { ctx } = workspace;
  ctx.repos.settings.update({ render: { concurrency: 2, concurrencyChosen: true } });
  const input = (start: number) => ({ projectId: project.id, version, kind: "playback" as const,
    quality: "preview" as const, range: { start, end: start + 4 } });
  let releaseAhead!: () => void, releasePlay!: () => void, releaseStandby!: () => void;
  let background!: () => boolean;
  const draw = vi.spyOn(ctx.render, "renderPlaybackSegment").mockImplementation(async (_p, _t, range, _c, file, opts) => {
    if (range.start === 0) {
      background = editorFirst.current()!;
      await new Promise<void>(resolve => { releaseAhead = resolve; });
    } else if (range.start === 4) {
      await new Promise<void>(resolve => { releaseStandby = resolve; });
    } else await new Promise<void>(resolve => { releasePlay = resolve; });
    if (!opts.signal!.aborted) writeFileSync(file, "fragment");
  });
  const neighbor = ctx.renders.request({ ...input(0), playbackPriority: "ahead" }, "next");
  const standby = ctx.renders.request({ ...input(4), playbackPriority: "standby" }, "parked");
  expect(background()).toBe(false);
  ctx.renders.request(input(8), "play");
  expect(draw.mock.calls[1]![5].signal!.aborted).toBe(true);
  expect(background()).toBe(true);
  // Releasing the parked owner pumps again while that encoder is closing its file.
  ctx.renders.release(standby.id, "parked");
  expect(draw.mock.calls[0]![5].signal!.aborted).toBe(false);
  releaseStandby();
  await vi.waitFor(() => expect(draw).toHaveBeenCalledTimes(3));
  // A still on screen can spare time for its neighbor. An explicit Play that
  // still needs the current video gives that video the processor back first.
  ctx.renders.setPlaybackPriority(neighbor.id, "next", "next");
  expect(background()).toBe(false);
  ctx.renders.setPlaybackPriority(neighbor.id, "next", "ahead");
  expect(background()).toBe(true);
  releasePlay();
  await vi.waitFor(() => expect(background()).toBe(false));
  releaseAhead();
  await settle();
  expect(draw.mock.calls.map(call => call[2].start)).toEqual([0, 4, 8]);
});

it("keeps lookahead when the next play request arrives in the completion notification", async () => {
  const { ctx } = workspace;
  ctx.repos.settings.update({ render: { concurrency: 2, concurrencyChosen: true } });
  const input = (start: number) => ({ projectId: project.id, version, kind: "playback" as const,
    quality: "preview" as const, range: { start, end: start + 4 } });
  let finish!: () => void;
  const untilReady = new Promise<void>(resolve => { finish = resolve; });
  const draw = vi.spyOn(ctx.render, "renderPlaybackSegment").mockImplementation(async (_p, _t, range, _c, file, opts) => {
    if (range.start === 4) await untilReady;
    if (!opts.signal!.aborted) writeFileSync(file, "fragment");
  });
  ctx.bus.once("render.finished", () => ctx.renders.request(input(8), "play"));
  ctx.renders.request(input(0), "play");
  ctx.renders.request({ ...input(4), playbackPriority: "ahead" }, "next");
  try {
    await vi.waitFor(() => expect(draw).toHaveBeenCalledTimes(3));
    expect(draw.mock.calls[1]![5].signal!.aborted).toBe(false);
  } finally { finish(); await settle(); }
  expect(draw).toHaveBeenCalledTimes(3);
});

it.each(["finish", "leave"] as const)("shares an in-flight fragment across revisions until the last interested reader can %s", async action => {
  const { ctx } = workspace;
  ctx.repos.settings.update({ render: { concurrency: 1 } });
  const other = storeVersion(ctx, project.id, { ...ctx.repos.versions.get(project.id, version)!.timeline, name: "Revised" },
    { parent: version, changeId: "new-edit" }).version;
  const input = { projectId: project.id, version, kind: "playback", quality: "preview", range: { start: 0, end: 4 } } as const;
  let finish!: () => void, background!: () => boolean;
  const draw = vi.spyOn(ctx.render, "renderPlaybackSegment").mockImplementationOnce(async (_p, _t, _r, _c, out, opts) => {
    background = editorFirst.current()!;
    await new Promise<void>(resolve => { finish = resolve; opts.signal!.addEventListener("abort", () => resolve(), { once: true }); });
    if (!opts.signal!.aborted) writeFileSync(out, "shared fragment");
  });
  const warm = ctx.renders.request({ ...input, speculative: true }, "warm");
  const play = ctx.renders.request({ ...input, version: other }, "view");
  try {
    expect(play.id).not.toBe(warm.id);
    expect(play.previewContentKey).toBe(warm.previewContentKey);
    expect(background()).toBe(false);
    ctx.renders.release(warm.id, "warm");
    expect(draw.mock.calls[0]![5].signal!.aborted).toBe(false);
    if (action === "leave") {
      ctx.renders.release(play.id, "view");
      expect(draw.mock.calls[0]![5].signal!.aborted).toBe(true);
    }
  } finally { finish(); await settle(); }
  expect(draw).toHaveBeenCalledTimes(1);
  const served = ctx.repos.renders.get(play.id)!;
  expect(served.state).toBe(action === "finish" ? "done" : "cancelled");
  expect(served.path).toBe(ctx.repos.renders.get(warm.id)!.path);
});

it("promotes a parked HTTP read in place, scopes tickets to the project, and retires them on release", async () => {
  const { ctx, app } = workspace;
  // Keep standby work alive until the request promotes it.
  ctx.repos.settings.update({ render: { concurrency: 2, concurrencyChosen: true } });
  const other = ctx.repos.projects.insert(createProject("Other"));
  const ticket = crypto.randomUUID();
  const headers = { Authorization: `Bearer ${accessToken(ctx)}`, "Content-Type": "application/json" };
  const reprioritize = (priority: string, revision: number, id = project.id, auth: Record<string, string> = headers) =>
    app.request(`/api/projects/${id}/renders/priority`, { method: "POST", headers: auth, body: JSON.stringify({ ticket, priority, revision }) });
  const post = (signal?: AbortSignal) => app.request(`/api/projects/${project.id}/renders?wait=1&priority=standby&ticket=${ticket}`, {
    method: "POST", headers, signal, body: JSON.stringify({ kind: "playback", quality: "preview", version, range: { start: 0, end: 4 } }),
  });
  let finish!: () => void, background!: () => boolean;
  const draw = vi.spyOn(ctx.render, "renderPlaybackSegment").mockImplementation(async (_p, _t, _r, _c, file, opts) => {
    background = editorFirst.current()!;
    await new Promise<void>(resolve => { finish = resolve; opts.signal!.addEventListener("abort", () => resolve(), { once: true }); });
    if (!opts.signal!.aborted) writeFileSync(file, "promoted");
  });
  const active = post();
  await vi.waitFor(() => expect(draw).toHaveBeenCalledTimes(1));
  try {
    expect(background()).toBe(true);
    expect((await reprioritize("playback", 8, other.id)).status).toBe(204);
    expect((await reprioritize("playback", 8, project.id, {})).ok).toBe(false);
    expect((await reprioritize("playback", 8, project.id, { ...headers, "X-Scarlet-Task": "unknown" })).ok).toBe(false);
    expect((await reprioritize("standby", 0)).status).toBe(400);
    expect((await post()).status).toBe(409);
    expect(background()).toBe(true);
    // The selected picture is visible. Its immediate neighbor keeps its spare
    // queue slot, but the running encoder can now use normal process priority.
    expect((await reprioritize("next", 1)).status).toBe(204);
    expect(background()).toBe(false);
    expect((await reprioritize("standby", 2)).status).toBe(204);
    expect(background()).toBe(true);
    expect((await reprioritize("ahead", 3)).status).toBe(204);
    expect(background()).toBe(false);
    expect((await reprioritize("playback", 4)).status).toBe(204);
    const shared = ctx.renders.request({ projectId: project.id, version, kind: "playback", quality: "preview",
      range: { start: 0, end: 4 } }, "other viewer");
    expect((await reprioritize("standby", 6)).status).toBe(204);
    expect((await reprioritize("playback", 5)).status).toBe(204);
    expect(background()).toBe(false);
    ctx.renders.release(shared.id, "other viewer");
    expect(background()).toBe(true);
    expect(draw.mock.calls[0]![5].signal!.aborted).toBe(false);
  } finally { finish(); }
  expect(await (await active).text()).toBe("promoted");
  expect(await (await post()).text()).toBe("promoted");
  expect(draw).toHaveBeenCalledTimes(1);
});

it("honors the latest early priority without starting work on the hint alone, and drops it when the request leaves", async () => {
  const { ctx, app } = workspace;
  const ticket = crypto.randomUUID();
  const headers = { Authorization: `Bearer ${accessToken(ctx)}`, "Content-Type": "application/json" };
  const url = `/api/projects/${project.id}/renders`;
  const stop = new AbortController();
  const input = { projectId: project.id, kind: "playback", quality: "preview", version, range: { start: 0, end: 4 } } as const;
  let background!: () => boolean;
  const draw = vi.spyOn(ctx.render, "renderPlaybackSegment").mockImplementation(async (_p, _t, _r, _c, _file, opts) => {
    background = editorFirst.current()!;
    await new Promise<void>(resolve => opts.signal!.addEventListener("abort", () => resolve(), { once: true }));
  });
  for (const [priority, revision] of [["playback", 2], ["standby", 1]]) {
    const response = await app.request(url + "/priority", { method: "POST", headers, body: JSON.stringify({ ticket, priority, revision }) });
    expect(response.status).toBe(204);
  }
  expect(draw).not.toHaveBeenCalled();
  const active = app.request(url + "?wait=1&priority=standby&ticket=" + ticket,
    { method: "POST", headers, signal: stop.signal, body: JSON.stringify(input) });
  await vi.waitFor(() => expect(draw).toHaveBeenCalledTimes(1));
  // A second playhead would interrupt a merely ahead request on a single worker.
  ctx.repos.settings.update({ render: { concurrency: 1 } });
  const other = ctx.renders.request({ ...input, range: { start: 4, end: 8 } }, "viewer");
  try {
    expect(background()).toBe(false);
    expect(draw.mock.calls[0]![5].signal!.aborted).toBe(false);
  } finally {
    ctx.renders.release(other.id, "viewer");
    stop.abort();
  }
  expect((await active).status).toBe(499);
  await settle();
  expect(draw.mock.calls[0]![5].signal!.aborted).toBe(true);
});

it.each(["joined", "released"])("keeps the latest export destination when a running render's save is %s", async state => {
  const { ctx } = workspace;
  let finish!: () => void;
  const encoding = new Promise<void>(resolve => { finish = resolve; });
  vi.spyOn(ctx.render, "renderFullCached").mockImplementation(async (_p, _t, _c, file) => {
    await encoding;
    writeFileSync(file, "finished");
  });
  const input = { projectId: project.id, version, kind: "full", quality: "delivery", range: null } as const;
  const save = { ticket: 12, name: "Interview.mp4" };
  const owner = crypto.randomUUID();
  try {
    const render = state === "joined" ? ctx.renders.request(input) : ctx.renders.request(input, owner, save);
    expect(ctx.repos.renders.get(render.id)?.state).toBe("running");
    if (state === "joined") {
      expect(ctx.renders.request(input, owner, save).id).toBe(render.id);
    } else {
      // The encoder still has a second reader after the editor cancels the save.
      expect(ctx.renders.request(input, "reader").id).toBe(render.id);
      ctx.renders.release(render.id, owner);
    }
    finish();
    await settle();
    expect(ctx.repos.renders.get(render.id)?.state).toBe("done");
    expect(ctx.renders.exports().map(r => r.export)).toEqual(state === "joined" ? [{ owner, ...save }] : []);
  } finally { finish(); }
});

it.each(["playback", "segment"] as const)("loads only the overlapping sources for a %s render", async kind => {
  const { ctx } = workspace;
  const timeline = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 30 }]);
  const clips = timeline.tracks[0]!.clips;
  for (const id of ["later", "overlay", "unused"]) {
    ctx.repos.projects.putMedia(project.id, { id, kind: "video", name: id, path: id + ".mp4", duration: 30 }, "ready");
  }
  clips.push(makeMediaClip("later", 0, 5, 5), makeMediaClip("overlay", 0, 2, 1));
  const v = storeVersion(ctx, project.id, timeline, { parent: version }).version;
  const render = vi.spyOn(ctx.render, kind === "playback" ? "renderPlaybackSegment" : "renderRange");
  const allMedia = vi.spyOn(ctx.repos.projects, "listMedia");
  ctx.renders.request({ ...section(), version: v, kind, quality: "preview", range: { start: 1, end: 5 } });
  await settle();
  expect(allMedia).not.toHaveBeenCalled();
  const [inputs, part] = render.mock.calls[0]!;
  expect(inputs.media.map(m => m.id).sort()).toEqual(["camera", "overlay"]);
  if (kind === "playback") expect(part.tracks[0]!.clips.map(c => c.id)).toEqual([clips[0]!.id, clips[2]!.id]);
});

it("checks the entire parent section for a playback window, but publishes only the requested time", async () => {
  const { ctx } = workspace;
  const timeline = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 30 }]);
  const file = (id: string) => join(directory, id + ".mp4");
  for (const id of ["sibling", "distant"]) {
    writeFileSync(file(id), id);
    ctx.repos.projects.putMedia(project.id, { id, name: id, kind: "video", path: file(id), storage: "linked", duration: 8 }, "ready");
  }
  timeline.tracks[0]!.clips.push(makeMediaClip("sibling", 0, 1, 2), makeMediaClip("distant", 0, 1, 8));
  const v = storeVersion(ctx, project.id, timeline, { parent: version }).version;
  const draw = vi.spyOn(ctx.render, "renderPlaybackSegment");
  const range = { start: 0, end: 1 }, playbackSection = { start: 0, end: 4 };
  const input = { ...section(), version: v, kind: "playback", quality: "preview", range, playbackSection } as const;
  const current = ctx.repos.projects.get(project.id)!;
  const first = ctx.renders.request(input);
  await settle();
  const [sources, part, actual, , , opts] = draw.mock.calls[0]!;
  expect(sources.media.map(m => m.id).sort()).toEqual(["camera", "sibling"]);
  expect(part.tracks[0]!.clips.map(c => c.kind === "media" && c.mediaId)).toEqual(["camera", "sibling"]);
  expect(actual).toEqual(range);
  expect(opts.playbackSection).toEqual(playbackSection);
  const find = () => ctx.renders.coveringPreview(current, v, range, 1);
  expect(await find()).toMatchObject({ id: first.id, range, playbackSection, durationSeconds: 1 });
  expect(await ctx.renders.coveringPreview(current, v, playbackSection, 1)).toBeUndefined();
  expect(ctx.renders.keyFor(current, { ...input, playbackSection: undefined })).not.toBe(first.key);
  expect(computeRenderContentKey(ctx, new Map(), current, { ...input, playbackSection: undefined })).not.toBe(first.previewContentKey);
  writeFileSync(file("distant"), "this file is outside the section");
  expect(ctx.renders.request(input).id).toBe(first.id);
  writeFileSync(file("sibling"), "changed since the window was cached");
  expect(await find()).toBeUndefined();
  const fresh = ctx.renders.request(input);
  expect(fresh.id).not.toBe(first.id);
  expect(fresh.previewContentKey).not.toBe(first.previewContentKey);
  await settle();
  expect(await find()).toMatchObject({ id: fresh.id, playbackSection });
});

it("hands a playback section the whole timeline and all its sources when the whole mix has sound effects", async () => {
  const { ctx } = workspace;
  const timeline = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 30 }]);
  for (const id of ["later", "unused"]) ctx.repos.projects.putMedia(project.id, { id, kind: "video", name: id, path: id + ".mp4", duration: 30 }, "ready");
  timeline.tracks[0]!.clips.push(makeMediaClip("later", 0, 5, 30));
  // A compressor still hears the sound before the section, and a loudness the whole video's.
  const v = storeVersion(ctx, project.id, { ...timeline, audioEffects: [{ type: "loudnorm", params: { i: -16 }, enabled: true }] }, { parent: version }).version;
  const render = vi.spyOn(ctx.render, "renderPlaybackSegment");
  ctx.renders.request({ ...section(), version: v, kind: "playback", quality: "preview", range: { start: 10, end: 12 } });
  await settle();
  const [inputs, whole] = render.mock.calls[0]!;
  expect(inputs.media.map(m => m.id).sort()).toEqual(["camera", "later"]);
  expect(whole.tracks[0]!.clips.map(c => c.kind === "media" && c.mediaId)).toEqual(["camera", "later"]);
});

it("names a playback window by the sound elsewhere only when the whole mix has sound effects", () => {
  const { ctx } = workspace;
  const saved = (level: number, audioEffects?: Effect[]) => {
    const timeline = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 10 }, { start: 10, end: 20 }, { start: 20, end: 30 }]);
    const last = timeline.tracks[0]!.clips[2]!;
    if (last.kind === "media") last.volume = level;
    return storeVersion(ctx, project.id, { ...timeline, ...(audioEffects && { audioEffects }) }, { parent: version }).version;
  };
  const key = (v: string, range = { start: 2, end: 4 }) =>
    computeRenderContentKey(ctx, new Map(), ctx.repos.projects.get(project.id)!, { projectId: project.id, version: v, kind: "playback", quality: "preview", range });
  // Without effects on the whole mix a section is its own sound: a clip later on changing its level leaves it as it was.
  expect(key(saved(0.5))).toBe(key(saved(1)));
  // With a loudness on the whole mix, its gain is measured over the whole video, which that clip is in.
  const loudness: Effect[] = [{ type: "loudnorm", params: { i: -16 }, enabled: true }];
  expect(key(saved(0.5, loudness))).not.toBe(key(saved(1, loudness)));
  // A limiter looks only a little ahead: a section far from that clip stays as it was, and one just before it doesn't.
  const limiter: Effect[] = [{ type: "limiter", params: { limitDb: -1 }, enabled: true }];
  expect(key(saved(0.5, limiter))).toBe(key(saved(1, limiter)));
  expect(key(saved(0.5, limiter), { start: 18, end: 20 })).not.toBe(key(saved(1, limiter), { start: 18, end: 20 }));
});

it.each(["master", "track"])("reuses %s loudness fingerprints across seeks while checking source files and track selection", async scope => {
  const { ctx } = workspace;
  const timeline = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 30 }]);
  const loudness = [{ type: "loudnorm", params: { i: -16 }, enabled: true }];
  if (scope === "master") timeline.audioEffects = loudness;
  else timeline.tracks[0]!.effects = loudness;
  const v = storeVersion(ctx, project.id, timeline, { parent: version }).version;
  const current = ctx.repos.projects.get(project.id)!;
  const versions = new Map<string, renderKeys.RenderVersion>();
  const digest = vi.spyOn(await import("@scarlet/render"), "segmentKey");
  const key = (start = 0, cache = versions) => computeRenderContentKey(ctx, cache, current, {
    projectId: project.id, version: v, kind: "playback", quality: "preview", range: { start, end: start + 2 },
  });
  const first = key();
  for (let i = 1; i <= 8; i++) key(i * 2);
  digest.mockClear();
  expect(key()).toBe(first);
  expect(digest).not.toHaveBeenCalled();

  // A file arriving or being replaced changes the outer fingerprint even on a digest hit.
  mkdirSync(ctx.paths.media(project.id), { recursive: true });
  writeFileSync(join(ctx.paths.media(project.id), "camera.mp4"), "replacement");
  const replaced = key();
  expect(replaced).not.toBe(first);
  expect(replaced).toBe(key(0, new Map()));

  // Track selection lives in the mutable catalog, outside the immutable version.
  current.media[0]!.audioTrack = 1;
  const switched = key();
  expect(switched).not.toBe(replaced);
  expect(switched).toBe(key(0, new Map()));
});

it("checks only the recordings needed for stream loudness, including later tracks and clips", async () => {
  const { ctx } = workspace;
  const audio = await import("@scarlet/render");
  const ready = vi.spyOn(audio, "loudnessReady").mockResolvedValue(true);
  const loudness = { type: "loudnorm", params: { i: -14 }, enabled: true };
  const timeline = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 10 }]);
  for (const id of ["later", "normalized", "other", "silent"]) {
    ctx.repos.projects.putMedia(project.id, { id, kind: "video", name: id, path: id + ".mp4", duration: 30, hasAudio: id !== "silent" }, "ready");
  }
  timeline.tracks[0]!.effects = [loudness];
  timeline.tracks[0]!.clips.push(makeMediaClip("later", 0, 2, 20), makeMediaClip("silent", 0, 2, 22));
  timeline.tracks[1]!.clips.push(makeMediaClip("normalized", 0, 2, 30, { effects: [loudness] }), makeMediaClip("other", 0, 2, 32));
  const checked = async () => {
    const v = storeVersion(ctx, project.id, timeline, { parent: version }).version;
    expect(await ctx.renders.playbackLevels(project, v)).toBeUndefined();
    // These fixtures have no stored hashes. Only files checked for measurement receive a stamp-based hash.
    const media = ready.mock.lastCall![0].media;
    expect(media.find(asset => asset.id === "silent")?.hasAudio).toBe(false);
    return media.filter(asset => asset.hash).map(asset => asset.id).sort();
  };
  expect(await checked()).toEqual(["camera", "later", "normalized"]);
  timeline.audioEffects = [loudness];
  expect(await checked()).toEqual(["camera", "later", "normalized", "other"]);
});

it("reads the whole normalized track without pulling in distant clips from other tracks", async () => {
  const { ctx } = workspace;
  for (const id of ["later", "other"]) ctx.repos.projects.putMedia(project.id, { id, kind: "video", name: id, path: id + ".mp4", duration: 30 }, "ready");
  const base = (opts: { laterIn?: number; laterVolume?: number; otherVolume?: number; trackLoudnorm?: boolean }) => {
    const timeline = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 10 }]);
    timeline.tracks[0]!.clips.push(makeMediaClip("later", opts.laterIn ?? 0, (opts.laterIn ?? 0) + 5, 20, { volume: opts.laterVolume ?? 1 }));
    if (opts.trackLoudnorm !== false) timeline.tracks[0]!.effects = [{ type: "loudnorm", params: { i: -14 }, enabled: true }];
    timeline.tracks[1]!.clips.push(makeMediaClip("other", 0, 5, 20, { volume: opts.otherVolume ?? 1 }));
    return storeVersion(ctx, project.id, timeline, { parent: version }).version;
  };

  // Playback receives both clips needed to measure this track.
  const v = base({});
  const render = vi.spyOn(ctx.render, "renderPlaybackSegment");
  ctx.renders.request({ ...section(), version: v, kind: "playback", quality: "preview", range: { start: 2, end: 4 } });
  await settle();
  const [inputs, whole] = render.mock.calls[0]!;
  expect(inputs.media.map(m => m.id).sort()).toEqual(["camera", "later"]);
  expect(whole.tracks[0]!.clips.map(c => c.kind === "media" && c.mediaId)).toEqual(["camera", "later"]);

  // Keying: editing a distant clip on the loudnorm track changes [2, 4]'s key; editing a clip on another track or
  // changing post-fader volume (>0) on a distant clip does not; muting a distant clip on the track (volume 0) does.
  const key = (ver: string, range = { start: 2, end: 4 }) =>
    computeRenderContentKey(ctx, new Map(), ctx.repos.projects.get(project.id)!, { projectId: project.id, version: ver, kind: "playback", quality: "preview", range });
  expect(key(v)).not.toBe(key(base({ laterIn: 5 })));
  expect(key(v)).toBe(key(base({ otherVolume: 0.25 })));
  expect(key(v)).toBe(key(base({ laterVolume: 0.5 })));
  expect(key(v)).not.toBe(key(base({ laterVolume: 0 })));
});

it.skipIf(!seekableGraphicsSupported())("keeps playback, exports and preview copies valid through a verified graphic round trip", async () => {
  const { ctx } = workspace;
  ctx.paths.ensureProject(project.id);
  const root = ctx.paths.media(project.id), file = join(root, "med_title.mov");
  writeFileSync(file, "a repeated title".repeat(1024));
  const original = statSync(file);
  const { size, mtimeMs, ctimeMs } = original;
  const packed = (await packSeekableGraphic(file, file + ".zst"))!;
  const asset = { id: "med_title", kind: "graphic" as const, path: "med_title.mov", name: "Title", hash: packed.hash,
    width: 160, height: 96, duration: 2, fps: 24, hasAlpha: true, hasAudio: false,
    fingerprintStamp: { size, mtimeMs, ctimeMs }, previewClock: { frameRate: "24/1", startPts: 0, videoStart: 0 },
    graphic: { source: "graphics/gfx_title/index.html" }, provenance: { by: "agent" as const } };
  ctx.repos.projects.putMedia(project.id, asset, "ready");
  const timeline = timelineFromKeepRanges(project.id, asset.id, [{ start: 0, end: 2 }]);
  const { version } = storeVersion(ctx, project.id, timeline, { parent: null });
  const saved = ctx.repos.projects.get(project.id)!;
  const keys = () => (["full", "export", "playback"] as const).map(kind => computeRenderContentKey(ctx, new Map(), saved, {
    projectId: project.id, version, kind, quality: kind === "export" ? "delivery" : "preview",
    range: kind === "playback" ? { start: 0, end: 1 } : null,
  }));
  const before = keys();
  for (const key of before) expect(key).toBeTruthy();
  const identity = await previewIdentity(root, asset);
  expect(identity.shared).toBeTruthy();
  const proxy = join(ctx.paths.proxies(project.id), "cached-" + identity.shared + ".mov");
  writeFileSync(proxy, "preview");
  const picture = () => previewPictures(root)(asset, 0, 1, 96);
  expect((await picture())?.file).toBe(proxy);
  rememberGraphicStamp(file, packed.hash, original, statSync(file + ".zst"), true);
  unlinkSync(file);
  expect(keys()).toEqual(before);
  expect((await picture())?.file).toBe(proxy);
  expect(existsSync(file)).toBe(false);
  expect(await restoreGraphicFile(root, asset)).toBe(file);
  expect(keys()).toEqual(before);
  expect((await picture())?.file).toBe(proxy);
  await identity.check();
  writeFileSync(file, "different bytes");
  for (const [i, key] of keys().entries()) expect(key).not.toBe(before[i]);
  expect(await picture()).toBeUndefined();
  await expect(identity.check()).rejects.toThrow("Source changed");
});

it.skipIf(!seekableGraphicsSupported()).each(["missing", "damaged"])(
  "finishes the first render with a %s graphic identity and keeps its stamp local", async cache => {
    const { ctx } = workspace;
    ctx.paths.ensureProject(project.id);
    ctx.repos.settings.update({ render: { hwaccel: "none" } });
    ctx.repos.projects.update(project.id, { settings: { ...project.settings, width: 160, height: 96, fps: 24 } });
    const root = ctx.paths.media(project.id), file = join(root, "med_title.mov");
    await runCapture("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=red@0.5:s=160x96:r=24,format=yuva444p10le",
      "-frames:v", "24", "-c:v", "prores_ks", "-profile:v", "4444", "-threads:v", "1", file]);
    const original = readFileSync(file);
    const { hash } = (await packSeekableGraphic(file, file + ".zst"))!;
    unlinkSync(file);
    if (cache === "damaged") writeFileSync(join(ctx.paths.proxies(project.id), "med_title.mov.identity"), "{");
    // Even an accidental exact match to the archive metadata cannot verify the original movie.
    const { size, mtimeMs, ctimeMs } = statSync(file + ".zst");
    const asset = { id: "med_title", kind: "graphic" as const, path: "med_title.mov", name: "Title", hash,
      width: 160, height: 96, duration: 1, fps: 24, hasAlpha: true, hasAudio: false,
      fingerprintStamp: cache === "missing" ? { size, mtimeMs, ctimeMs } : undefined,
      graphic: { source: "graphics/gfx_title/index.html" }, provenance: { by: "agent" as const } };
    ctx.repos.projects.putMedia(project.id, asset, "ready");
    const timeline = timelineFromKeepRanges(project.id, asset.id, [{ start: 0, end: 1 }]);
    const { version } = storeVersion(ctx, project.id, timeline, { parent: null });
    const before = await previewIdentity(root, asset);
    expect(before.shared).toBeUndefined();
    const input = { projectId: project.id, version, kind: "full" as const, quality: "delivery" as const, range: null };
    const render = ctx.renders.request(input);
    expect(render.previewContentKey).toMatch(/^local-v1-/);
    await settle();
    expect(ctx.repos.renders.get(render.id)).toMatchObject({ state: "done" });
    expect(readFileSync(file).equals(original)).toBe(true);
    await before.check();
    expect((await previewIdentity(root, asset)).shared).toBeUndefined();
    expect(ctx.renders.request(input).id).toBe(render.id);
  },
);

it("refreshes playback, previews and exports after a track’s color look is replaced", () => {
  const { ctx } = workspace;
  mkdirSync(ctx.paths.luts, { recursive: true });
  const file = join(ctx.paths.luts, "look.cube");
  writeFileSync(file, "original look");
  const timeline = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 2 }]);
  timeline.tracks[0]!.effects = [{ type: "lut", enabled: true, params: { file: "look.cube" } }];
  const { version } = storeVersion(ctx, project.id, timeline, { parent: null });
  const saved = ctx.repos.projects.get(project.id)!;
  const versions = new Map();
  const keys = () => (["full", "export", "playback"] as const).map(kind => computeRenderContentKey(ctx, versions, saved, {
    projectId: project.id, version, kind, quality: kind === "export" ? "delivery" : "preview",
    range: kind === "playback" ? { start: 0, end: 1 } : null,
  }));
  const before = keys();
  writeFileSync(file, "replacement look");
  for (const [i, key] of keys().entries()) expect(key).not.toBe(before[i]);
});

it("names a whole preview, an export and a playback window by who draws the captions and the font files they're in", () => {
  const { ctx } = workspace;
  const plain = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 30 }]);
  const captioned = storeVersion(ctx, project.id, { ...plain, captionStyle: { fontFamily: "Brand Sans" }, tracks: [...plain.tracks, {
    id: "captions", kind: "caption", name: "Captions", muted: false, hidden: false,
    clips: [{ id: "cap_1", kind: "caption", timelineIn: 1, timelineOut: 3, text: "Hello", enabled: true }],
  }] } as typeof plain, { parent: version }).version;
  const keys = (v: string) => {
    const saved = ctx.repos.projects.get(project.id)!;
    const key = (input: Omit<Parameters<typeof computeRenderContentKey>[3], "projectId" | "version">) =>
      computeRenderContentKey(ctx, new Map(), saved, { projectId: project.id, version: v, ...input });
    return [key({ kind: "full", quality: "preview", range: null }), key({ kind: "export", quality: "delivery", range: null }),
      key({ kind: "playback", quality: "preview", range: { start: 0, end: 4 } })];
  };
  // Chrome draws them, where it's found.
  const chrome = join(directory, "chrome");
  writeFileSync(chrome, "");
  ctx.options.env!.SCARLET_CHROME = chrome;
  const before = keys(captioned), plainBefore = keys(version);

  // The style guide's font arrives after the previews were named, then changes.
  mkdirSync(ctx.paths.styleGuidesLibrary, { recursive: true });
  const font = join(ctx.paths.styleGuidesLibrary, "brand-sans.ttf");
  writeFileSync(font, "font");
  const withFont = keys(captioned);
  for (const [i, key] of withFont.entries()) expect(key).not.toBe(before[i]);
  writeFileSync(font, "font, redrawn");
  const byChrome = keys(captioned);
  for (const [i, key] of byChrome.entries()) expect(key).not.toBe(withFont[i]);

  // FFmpeg's text draws them instead.
  vi.stubEnv("SCARLET_CAPTION_RENDERER", "drawtext");
  try {
    for (const [i, key] of keys(captioned).entries()) expect(key).not.toBe(byChrome[i]);
    // A video without captions keeps its names whoever would draw them and whatever fonts arrive.
    expect(keys(version)).toEqual(plainBefore);
  } finally { vi.unstubAllEnvs(); }
  expect(keys(captioned)).toEqual(byChrome);
});

it("hands a playback section every clip it renders when its saved endpoints aren't on a frame", async () => {
  const { ctx } = workspace;
  const timeline = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 5 }]);
  ctx.repos.projects.putMedia(project.id, { id: "overlay", kind: "video", name: "overlay", path: "overlay.mp4", duration: 30 }, "ready");
  // It starts after the last frame the section snaps to, and before the section's own end.
  timeline.tracks[0]!.clips.push(makeMediaClip("overlay", 0, 1, 5.005));
  const v = storeVersion(ctx, project.id, timeline, { parent: version }).version;
  const render = vi.spyOn(ctx.render, "renderPlaybackSegment");
  const range = { start: 4, end: 5.012 };
  ctx.renders.request({ ...section(), version: v, kind: "playback", quality: "preview", range });
  await settle();
  const [inputs, part, rendered] = render.mock.calls[0]!;
  expect(rendered).toEqual(range);
  expect(part.tracks[0]!.clips.map(c => c.kind === "media" && c.mediaId)).toEqual(["camera", "overlay"]);
  expect(inputs.media.map(m => m.id)).toContain("overlay");
});

it("checks linked files at a dissolve through publication without touching a distant drive", async () => {
  const { ctx } = workspace;
  const file = (id: string) => join(directory, id + ".mp4");
  for (const id of ["left", "right", "distant"]) {
    writeFileSync(file(id), id);
    ctx.repos.projects.putMedia(project.id, { id, name: id, kind: "video", path: file(id), storage: "linked", duration: 8 }, "ready");
  }
  const timeline = timelineFromKeepRanges(project.id, "left", [{ start: 1, end: 3 }]);
  timeline.tracks[0]!.clips.push(
    makeMediaClip("right", 1, 3, 2, { transitionIn: { type: "dissolve", duration: 1, direction: "left" } }),
    makeMediaClip("distant", 0, 2, 4),
  );
  const v = storeVersion(ctx, project.id, timeline, { parent: version }).version;
  const stats = vi.spyOn(renderKeys, "statSourceFiles");
  vi.spyOn(ctx.render, "renderPlaybackSegment").mockImplementationOnce(async (_p, _t, _r, _cache, out) => {
    writeFileSync(out, "preview");
    writeFileSync(file("left"), "changed during playback");
  });
  const range = { start: 2, end: 3 };
  const render = await ctx.renders.withSources(project.id, v, () => ctx.renders.request({
    projectId: project.id, version: v, kind: "playback", quality: "preview", range,
  }), { ranges: [range] });
  await settle();
  expect(stats.mock.calls.map(([files]) => [...files].sort())).toEqual(
    Array.from({ length: 3 }, () => [file("left"), file("right")]));
  expect(ctx.repos.renders.get(render.id)).toMatchObject({ state: "failed", error: expect.stringContaining("source changed") });
});

it("delivers a caption fallback once, then retries the requested style and reuses the successful file", async () => {
  const { ctx } = workspace;
  const draw = vi.spyOn(ctx.render, "renderPlaybackSegment").mockImplementationOnce(async (_p, _t, _r, _cache, out) => {
    writeFileSync(out, "fallback");
    return { warnings: [], captionFallback: true };
  });
  const input = { ...section(), kind: "playback", quality: "preview" } as const;
  const first = ctx.renders.request(input);
  await settle();
  const done = ctx.repos.renders.get(first.id)!;
  expect(done.state).toBe("done");
  expect(readFileSync(join(ctx.paths.renders(project.id), done.path!), "utf8")).toBe("fallback");
  const retry = ctx.renders.request(input);
  expect(retry.id).not.toBe(first.id);
  await settle();
  expect(ctx.renders.request(input).id).toBe(retry.id);
  expect(draw).toHaveBeenCalledTimes(2);
});

it("plans a version's transitions once for all its playback sections", async () => {
  const { ctx } = workspace;
  const timeline = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 4 }, { start: 6, end: 10 }, { start: 12, end: 16 }]);
  const clips = timeline.tracks[0]!.clips;
  for (const clip of clips.slice(1)) if (clip.kind === "media") clip.transitionIn = { type: "dip", duration: 1, direction: "left" };
  const v = storeVersion(ctx, project.id, timeline, { parent: version }).version;
  const render = vi.spyOn(ctx.render, "renderPlaybackSegment");
  vi.mocked(planTransitions).mockClear();
  for (const start of [0, 3, 7]) ctx.renders.request({ ...section(), version: v, kind: "playback", quality: "preview", range: { start, end: start + 2 } });
  await settle();
  // The whole timeline is planned once. Each section's own key plans just its window.
  expect(vi.mocked(planTransitions).mock.calls.filter(([planned]) => planned.tracks[0]!.clips.length === clips.length)).toHaveLength(1);
  // The section across the first dip still has both clips of its join.
  const across = render.mock.calls.find(([, , range]) => range.start === 3)!;
  expect(across[1].tracks[0]!.clips.map(c => c.id)).toEqual([clips[0]!.id, clips[1]!.id]);
});

it("renders a dissolve in a playback window whose outgoing clip has already ended", async () => {
  const { ctx } = workspace;
  const root = ctx.paths.media(project.id);
  mkdirSync(root, { recursive: true });
  ctx.repos.settings.update({ render: { hwaccel: "none" } });
  ctx.repos.projects.update(project.id, { settings: { ...project.settings, width: 64, height: 64, fps: 30 } });
  await Promise.all(["red", "blue"].map(async color => {
    await runCapture("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", `color=${color}:s=64x64:r=30:d=4`, "-c:v", "libx264", join(root, `${color}.mp4`)]);
    ctx.repos.projects.putMedia(project.id, { id: color, kind: "video", name: color, path: `${color}.mp4`, duration: 4,
      hasAudio: false, hasAlpha: false, width: 64, height: 64, fps: 30 }, "ready");
  }));
  const timeline = timelineFromKeepRanges(project.id, "red", [{ start: 1, end: 3 }]);
  timeline.tracks[0]!.clips.push(makeMediaClip("blue", 1, 3, 2, { transitionIn: { type: "dissolve", duration: 1, direction: "left" } }));
  const v = storeVersion(ctx, project.id, timeline, { parent: version }).version;
  vi.spyOn(ctx.render, "renderPlaybackSegment").mockImplementation(scarletRenderAdapter.renderPlaybackSegment);
  const render = ctx.renders.request({ ...section(), version: v, kind: "playback", quality: "preview", range: { start: 2, end: 4 } });
  await settle();
  const done = ctx.repos.renders.get(render.id)!;
  expect(done.state).toBe("done");
  const output = join(ctx.paths.renders(project.id), done.path!);
  const { stdout } = await runCapture("ffmpeg", ["-v", "error", "-i", output, "-frames:v", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "-"]);
  expect([stdout[0], stdout[2]]).toEqual([expect.closeTo(125, -1), expect.closeTo(125, -1)]);
});

it.each(["queued", "done", "done with changed sources"] as const)("keeps the saved destination for a %s export with an older transition fingerprint", async state => {
  const { ctx } = workspace;
  ctx.repos.settings.update({ render: { hwaccel: "none" } });
  const timeline = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 30 }]);
  const clip = timeline.tracks[0]!.clips[0]!;
  if (clip.kind !== "media") throw new Error("Expected camera footage");
  clip.transitionIn = { type: "dip", duration: 1, direction: "left" };
  const saved = storeVersion(ctx, project.id, timeline, { parent: version });
  const stored = ctx.repos.projects.get(project.id)!;
  const originals = { ...stored, media: stored.media.map(asset => ({ ...asset, hash: asset.id })) };
  const format = { quality: "delivery", height: stored.settings.height, encoder: "none" } as const;
  const savedTimeline = ctx.repos.versions.get(project.id, saved.version)!.timeline;
  const content = segmentKey(originals, savedTimeline, { start: 0, end: 30 }, format, undefined, true);
  const asset = stored.media[0]!;
  const oldFingerprint = "local-v1-" + sha256(stableStringify([
    "full-program-v1", project.id, format.quality, content, [[asset.id, asset.path, undefined, undefined, undefined]],
    savedTimeline.tracks, [[asset.width, asset.height, asset.fps, asset.hasAlpha, asset.previewClock, asset.originalPlaybackType]], saved.version, [],
  ])) + `-mix${DELIVERY_AUDIO_REVISION}`;
  const encode = vi.spyOn(ctx.render, "renderFullCached").mockImplementation(async (_p, _t, _c, file) => { writeFileSync(file, "fresh"); });
  const input = { ...section(), version: saved.version, kind: "full" as const, quality: "delivery" as const, range: null };
  const owner = crypto.randomUUID();
  const save = { ticket: 38, name: "Saved.mp4" };
  const render = ctx.renders.request(input, owner, save);
  await settle();
  expect(render.previewContentKey).not.toBe(oldFingerprint);
  const done = ctx.repos.renders.get(render.id)!;
  expect(ctx.renders.exports()).toMatchObject([{ id: render.id, state: "done", export: { owner, ...save } }]);
  ctx.repos.renders.put({ ...done, ...(state === "queued" && { state: "queued", path: null }), previewContentKey: oldFingerprint });
  if (state === "done with changed sources") {
    ctx.paths.ensureProject(project.id);
    writeFileSync(join(ctx.paths.media(project.id), "camera.mp4"), "new footage");
  }
  if (state !== "queued") {
    const file = join(ctx.paths.renders(project.id), done.path!);
    writeFileSync(file, "previous render");
    expect(ctx.renders.exports()).toMatchObject([{ ...done, previewContentKey: oldFingerprint }]);
    expect(readFileSync(file, "utf8")).toBe("previous render");
    expect(encode).toHaveBeenCalledTimes(1);
    const requested = ctx.renders.request(input);
    expect(requested.id).not.toBe(done.id);
    await settle();
    expect(ctx.repos.renders.get(requested.id)).toMatchObject({ state: "done" });
    expect(readFileSync(file, "utf8")).toBe("previous render");
    expect(encode).toHaveBeenCalledTimes(2);
    return;
  }
  ctx.renders.recover();
  await settle();
  expect(ctx.repos.renders.get(render.id)).toMatchObject({ state: "done", previewContentKey: render.previewContentKey, export: { owner, ...save } });
  expect(encode).toHaveBeenCalledTimes(2);
});

it.each([
  ["full", "preview", "unstamped"], ["full", "preview", "stamped"], ["full", "preview", "pts1"], ["full", "preview", "changed"],
  ["segment", "preview", "stamped"], ["full", "delivery", "mix4"],
  ["full", "delivery", "stamped"], ["export", "preview", "stamped"], ["export", "delivery", "mix3"],
  ["full", "preview", "mix6"], ["full", "delivery", "mix6"], ["segment", "preview", "mix6"], ["export", "delivery", "mix6"],
] as const)("retires an old %s %s assembly and validates its %s recovery", async (kind, quality, legacy) => {
  const revision = `-mix${DELIVERY_AUDIO_REVISION}`;
  const { ctx } = workspace;
  const encode = vi.spyOn(ctx.render, "renderFullCached").mockImplementation(async (_p, _t, _c, file) => { writeFileSync(file, "full"); });
  const input = { ...section(), kind, quality, range: kind === "segment" ? { start: 0, end: 8 } : null };
  const initial = ctx.renders.request(input);
  await settle();
  const current = ctx.repos.renders.get(initial.id)!;
  expect(current).toMatchObject({ state: "done", key: expect.stringContaining(revision), previewContentKey: expect.stringContaining(revision) });
  const oldRevision = legacy === "stamped" || legacy === "changed" || legacy === "unstamped" ? "" : "-" + legacy;
  const old = ctx.repos.renders.put({ ...current, key: current.key.replace(revision, oldRevision),
    previewContentKey: legacy === "unstamped" ? undefined : current.previewContentKey!.replace(revision, oldRevision) });
  expect(ctx.renders.isCurrent(old, ctx.repos.projects.get(project.id)!)).toBe(false);
  expect(await ctx.renders.coveringPreview(project, version, { start: 0, end: 2 }, 0)).toBeUndefined();
  const replacement = ctx.renders.request(input);
  await settle();
  expect(replacement.id).not.toBe(old.id);
  expect(encode).toHaveBeenCalledTimes(2);

  // An interrupted job must validate and rekey even when another worker has since
  // finished the corrected assembly and can supply its bytes.
  ctx.repos.renders.put({ ...old, state: "queued", path: null });
  if (legacy === "changed") {
    ctx.paths.ensureProject(project.id);
    writeFileSync(join(ctx.paths.media(project.id), "camera.mp4"), "different source bytes");
  }
  ctx.renders.recover();
  await settle();
  const retried = ctx.repos.renders.get(old.id)!;
  if (legacy === "changed") {
    expect(retried).toMatchObject({ state: "failed", error: expect.stringContaining("source changed") });
  } else {
    expect(retried).toMatchObject({ state: "done", key: current.key, previewContentKey: current.previewContentKey,
      path: ctx.repos.renders.get(replacement.id)!.path });
  }
  expect(encode).toHaveBeenCalledTimes(2);
});

it("keeps a preview-quality export when caching pauses, including one restored after quitting", async () => {
  const { ctx } = workspace;
  const hold = Promise.withResolvers<void>();
  vi.spyOn(ctx.render, "renderFullCached").mockImplementation(async (_p, _t, _cache, out) => {
    await hold.promise;
    writeFileSync(out, "exported preview");
  });
  const input = { ...section(), kind: "full", quality: "preview", range: null } as const;
  const save = { ticket: 17, name: "Review.mp4" };
  const owner = crypto.randomUUID();
  try {
    const cache = ctx.renders.request(input, "cache");
    const exported = ctx.renders.request(input, owner, save);
    expect(exported.id).toBe(cache.id);
    ctx.repos.projects.update(project.id, { mediaPaused: true });
    ctx.renders.stopProject(project.id, true);
    expect(ctx.repos.renders.get(exported.id)?.state).toBe("running");
    expect(() => ctx.renders.request(input, "another-cache")).toThrow("Resume caching");
    expect(ctx.renders.request(input, owner, save).id).toBe(exported.id);
    hold.resolve();
    await settle();
    const done = ctx.repos.renders.get(exported.id)!;
    expect(done.state).toBe("done");

    rmSync(join(ctx.paths.renders(project.id), done.path!));
    ctx.repos.renders.put({ ...done, state: "queued", path: null, progress: 0, finishedAt: undefined });
    ctx.renders.recover();
    await settle();
    expect(ctx.repos.renders.get(exported.id)).toMatchObject({ state: "done", export: { owner, ...save } });
  } finally { hold.resolve(); }
});

it("encodes exports and previews as the hardware setting says: software for none, hardware for auto or a named device", async () => {
  const { ctx } = workspace;
  const encode = vi.spyOn(ctx.render, "renderFullCached").mockImplementation(async (_project, _timeline, _cache, file) => {
    writeFileSync(file, "video");
  });
  const base = { ...section(), range: null };
  for (const input of [
    { ...base, kind: "export" as const, quality: "preview" as const, exportOptions: { height: 720 } },
    { ...base, kind: "full" as const },
  ]) {
    ctx.repos.settings.update({ render: { hwaccel: "auto" } });
    const hardware = ctx.renders.request(input);
    expect(hardware.hwaccel).toBe("auto");
    await settle();
    expect(encode.mock.lastCall?.[4].hwaccel).toBe("auto");
    // An editor who turned hardware acceleration off gets a software encode, exports included.
    ctx.repos.settings.update({ render: { hwaccel: "none" } });
    const software = ctx.renders.request(input);
    expect(software.hwaccel).toBe("none");
    expect(software.key).not.toBe(hardware.key);
    await settle();
    expect(encode.mock.lastCall?.[4].hwaccel).toBe("none");
  }
  ctx.repos.settings.update({ render: { hwaccel: "qsv" } });
  expect(ctx.renders.request({ ...base, kind: "export" }).hwaccel).toBe("qsv");
  await settle();
  expect(encode.mock.lastCall?.[4].hwaccel).toBe("qsv");
});

it.each([
  [{ encoder: "h264_videotoolbox", rendered: 1 }, "hardware encoder h264_videotoolbox"],
  [{ encoder: "libx264", rendered: 1 }, "software encoder libx264"],
  [{ encoder: "copy", rendered: 0 }, "copied original video"],
  [{ encoder: "h264_nvenc", rendered: 0 }, "assembled cached video"],
] as const)("logs how the completed export produced its picture", async (result, message) => {
  const { ctx } = workspace;
  vi.spyOn(ctx.render, "renderFullCached").mockImplementation(async (_project, _timeline, _cache, file) => {
    writeFileSync(file, "video");
    return result;
  });
  const render = ctx.renders.request({ ...section(), kind: "export" });
  await settle();
  expect(lines.filter(line => line.includes("export video:"))).toEqual([`[render] ${render.id} export video: ${message}`]);
});

it("adopts interrupted software exports with their original settings and verifies completed software files before reuse", async () => {
  const { ctx } = workspace;
  const encode = vi.spyOn(ctx.render, "renderFullCached").mockImplementation(async (_project, _timeline, _cache, file) => {
    writeFileSync(file, "export");
  });
  ctx.repos.settings.update({ render: { hwaccel: "none" } });
  const base = { ...section(), range: null, quality: "preview" as const };
  const preview = ctx.renders.request({ ...base, kind: "full" });
  await settle();
  // The editor has since turned hardware encoding on. An export interrupted under the old setting goes on with it.
  ctx.repos.settings.update({ render: { hwaccel: "auto" } });
  // An explicit preview-quality export previously wrapped the same local source fingerprint
  // as the software preview at the identical height, plus its own range and output options.
  const input = { ...base, kind: "export" as const, exportOptions: { height: preview.height! } };
  const legacyKey = ctx.renders.keyFor(project, input, { height: preview.height!, hwaccel: "none" });
  const sourceFingerprint = preview.previewContentKey!.replace(new RegExp(`-mix${DELIVERY_AUDIO_REVISION}$`), "");
  const legacyContent = "export-v1-" + sha256(stableStringify([sourceFingerprint, version, null, input.exportOptions])) + `-mix${DELIVERY_AUDIO_REVISION}`;
  const legacy = { ...preview, ...input, id: "rnd_saved", key: legacyKey, previewContentKey: legacyContent,
    state: "running" as const, queuePid: undefined, demandPid: undefined, progress: 0.4 };
  // This export was interrupted before the delivery mix and encoder policy both changed.
  const oldAssembly = `-mix${DELIVERY_AUDIO_REVISION}`;
  const interrupted = { ...legacy, key: legacy.key.replace(oldAssembly, "-mix3"),
    previewContentKey: legacy.previewContentKey.replace(oldAssembly, "-mix3") };
  ctx.repos.renders.put(interrupted);
  ctx.renders.recover();
  await settle();
  const resumed = ctx.repos.renders.get(legacy.id)!;
  expect(resumed).toMatchObject({ id: legacy.id, state: "done", key: ctx.renders.keyFor(project, input), hwaccel: "auto" });
  expect(encode.mock.lastCall?.[4].hwaccel).toBe("auto");
  expect(ctx.renders.request(input).id).toBe(legacy.id);
  expect(ctx.renders.request(input).previewContentKey).not.toBe(legacyContent);

  // A finished old export can satisfy the same request without consuming an encoder.
  const old = ctx.repos.renders.put({ ...legacy, state: "done", path: resumed.path, progress: 1 });
  expect(ctx.renders.isCurrent(old, ctx.repos.projects.get(project.id)!)).toBe(true);
  encode.mockClear();
  const reused = ctx.renders.request(input);
  expect(reused).toMatchObject({ state: "done", hwaccel: "auto", path: old.path, key: resumed.key, previewContentKey: resumed.previewContentKey });
  expect(encode).not.toHaveBeenCalled();

  // A changed source must not acquire a new matching fingerprint during migration.
  ctx.repos.renders.put({ ...interrupted, id: "rnd_changed" });
  mkdirSync(ctx.paths.media(project.id), { recursive: true });
  writeFileSync(join(ctx.paths.media(project.id), "camera.mp4"), "new camera bytes");
  ctx.renders.recover();
  await settle();
  expect(ctx.repos.renders.get("rnd_changed")).toMatchObject({ state: "failed", error: expect.stringContaining("A source changed") });
  expect(encode).not.toHaveBeenCalled();
  const fresh = ctx.renders.request(input);
  expect(fresh.state).toBe("queued");
  await settle();
  expect(encode).toHaveBeenCalledTimes(1);
});

it("keeps a finished render finished when updating the edits that waited on it throws", async () => {
  const { ctx } = workspace;
  // The listener that moves an edit from rendering to ready reads the edits first. A locked database throws there.
  vi.spyOn(ctx.repos.changes, "select").mockImplementation(() => { throw new Error("database is locked"); });
  const render = ctx.renders.request(section());
  await settle();
  const saved = ctx.repos.renders.get(render.id)!;
  expect(saved).toMatchObject({ state: "done", progress: 1 });
  expect(saved.error).toBeUndefined();
  expect(existsSync(join(ctx.paths.renders(project.id), saved.path!))).toBe(true);
  expect(lines.filter(line => line.startsWith("[review]"))).toEqual([
    `[review] couldn’t update the edits waiting on render ${render.id} (done): database is locked`,
  ]);
  expect(lines.filter(line => line.includes("failed"))).toEqual([]);
});

/** A viewer's render that the engine working on it never finished: the engine was killed. `pid`: the process id it ran under. */
function abandoned(id: string, pid = spawnSync(process.execPath, ["-e", ""]).pid) {
  const { ctx } = workspace;
  const template = ctx.renders.request({ ...section(), kind: "playback", quality: "preview" }, "viewer");
  return ctx.repos.renders.put({ ...template, id, state: "running", progress: 0.4, queuePid: pid, demandPid: pid });
}

/**
 * A process that is running now: another engine at work, or whatever program was since given a killed engine's process id.
 * `began`: when it began, as an engine running in it notes.
 */
async function running(): Promise<{ pid: number; began: number }> {
  const program = spawn(process.execPath, ["-e", "console.log(performance.timeOrigin); setTimeout(() => {}, 60_000)"], { stdio: ["ignore", "pipe", "ignore"] });
  programs.push(program);
  const [began] = await once(program.stdout!, "data");
  return { pid: program.pid!, began: Number(began) };
}

/** What an engine notes as it starts: when it began, beside its process id. */
const noteStart = (pid: number, began: number) =>
  workspace.ctx.db.prepare("INSERT OR REPLACE INTO engines (pid, started_at) VALUES (?, ?)").run(pid, began);

/** A round of recovery, the time it takes to learn when a process began, and the round after. */
async function recovered(id: string) {
  const { ctx } = workspace;
  ctx.renders.recover();
  await settle();
  ctx.renders.recover();
  return ctx.repos.renders.get(id)?.state;
}

it("removes the file a killed engine was writing when it gives up that viewer's render", async () => {
  const { ctx } = workspace;
  const render = abandoned("rnd_killed");
  await settle();
  const file = join(ctx.paths.renders(project.id), `${render.id}.mp4`);
  writeFileSync(file, "half an encode");
  ctx.renders.recover();
  expect(ctx.repos.renders.get(render.id)?.state).toBe("cancelled");
  expect(existsSync(file)).toBe(false);
});

it("still gives up a killed engine's render when its unfinished file can't be removed", async () => {
  const { ctx } = workspace;
  const render = abandoned("rnd_held");
  await settle();
  // Windows refuses to remove a file another program holds open. A folder in its place is refused everywhere.
  const file = join(ctx.paths.renders(project.id), `${render.id}.mp4`);
  mkdirSync(file);
  lines.length = 0;
  expect(() => ctx.renders.recover()).not.toThrow();
  expect(ctx.repos.renders.get(render.id)?.state).toBe("cancelled");
  expect(lines.filter(line => line.includes("couldn’t remove"))).toEqual([
    expect.stringMatching(/^\[render\] rnd_held couldn’t remove the file its engine left unfinished: .+/),
  ]);
  // Given up for good: the next round has nothing to do, and says nothing.
  lines.length = 0;
  ctx.renders.recover();
  expect(lines).toEqual([]);
});

// Only macOS is asked when a process began: elsewhere a render stays with whatever process has its engine's id.
it.runIf(process.platform === "darwin")("gives up a killed engine's render once another program has its process id", async () => {
  // The computer has been up for days: the engine's note is from since it started, so only `ps` can say it is gone.
  const up = vi.spyOn(os, "uptime").mockReturnValue(30 * 86_400);
  onTestFinished(() => up.mockRestore());
  const { ctx } = workspace;
  const { pid: program } = await running();
  // The engine noted that it began an hour before the program that has its id now did.
  noteStart(program, Date.now() - 3_600_000);
  const render = abandoned("rnd_reused", program), stopped = abandoned("rnd_stopped", program);
  await settle();
  const file = join(ctx.paths.renders(project.id), `${render.id}.mp4`);
  writeFileSync(file, "half an encode");
  // The first rounds only ask when that process began, once between them. Until that is known the renders are still its engine's.
  ctx.renders.recover();
  ctx.renders.recover();
  expect(ctx.pending.size).toBe(1);
  expect(ctx.renders.cancel(stopped.id)?.state).toBe("running");
  expect(ctx.repos.renders.get(render.id)?.state).toBe("running");
  await settle();
  expect(lines.filter(line => line.startsWith("[engine]"))).toEqual([expect.stringMatching(new RegExp(
    `^\\[engine\\] process ${program} began at least \\d+m( \\d+s)? after the engine that noted that id, so it is another program: what that engine left claimed is free$`))]);
  // Stopping one works now, and the next round gives up the other.
  expect(ctx.renders.cancel(stopped.id)?.state).toBe("cancelled");
  ctx.renders.recover();
  expect(ctx.repos.renders.get(render.id)?.state).toBe("cancelled");
  expect(existsSync(file)).toBe(false);
});

it("leaves a render with the engine that claimed it for as long as that engine runs", async () => {
  const engine = await running();
  const render = abandoned("rnd_claimed", engine.pid);
  await settle();
  // An engine from before engines noted when they began: there is nothing to hold its process id against.
  expect(await recovered(render.id)).toBe("running");
  // What an engine notes of itself and what is then learned of its process agree.
  noteStart(engine.pid, engine.began);
  expect(await recovered(render.id)).toBe("running");
});

it("logs each warning the renderer gives with the render it belongs to", async () => {
  const { ctx } = workspace;
  vi.spyOn(ctx.render, "renderRange").mockImplementation(async (_project, _timeline, _range, file, opts) => {
    opts.onWarning?.("clip clp_1: media med_gone not in project; skipped");
    opts.onWarning?.("no font file found for \"Inter\";\n relying on fontconfig");
    writeFileSync(file, "section");
  });
  const render = ctx.renders.request(section());
  await settle();
  expect(ctx.repos.renders.get(render.id)?.state).toBe("done");
  expect(lines.filter(line => line.includes("warning"))).toEqual([
    `[render] ${render.id} warning: clip clp_1: media med_gone not in project; skipped`,
    `[render] ${render.id} warning: no font file found for "Inter"; relying on fontconfig`,
  ]);
});

it("tells the editor what to install when the FFmpeg in use can't draw the captions, before any encoding", async () => {
  const { ctx } = workspace;
  const said = missingTextFilterMessage("draw the video’s captions");
  vi.spyOn(ctx.render, "renderRange").mockRejectedValue(new MissingFilterError("drawtext", said));
  const render = ctx.renders.request(section());
  await settle();
  const failed = ctx.repos.renders.get(render.id);
  expect(failed).toMatchObject({ state: "failed", error: said });
  expect(failed).not.toHaveProperty("errorDetail");
  expect(said).toMatch(/^This copy of FFmpeg can’t draw text, so Scarlet can’t draw the video’s captions\. .+ Then restart Scarlet and try again\.$/);
});

it.each([
  ["a source file is gone", (media: string) => [`${media}/camera.mp4: No such file or directory\nError opening input file ${media}/camera.mp4.`, false],
    "Scarlet can’t find “Camera” in this project’s files."],
  ["a source file can't be decoded", (media: string) => [`[mov,mp4,m4a,3gp,3g2,mj2 @ 0x7f8] moov atom not found\n${media}/camera.mp4: Invalid data found when processing input`, true],
    "Scarlet can’t read “Camera” in this project’s files."],
  // The source is gone too, but ffmpeg named another file: that one is what it couldn't open.
  ["ffmpeg can't open a file that isn't a source", (media: string) => [`${media}/../luts/grade.cube: No such file or directory`, false], "Scarlet couldn’t render this part of the video. Try once more."],
  ["the disk is full", () => ["[out#0/mp4 @ 0x600] Error writing trailer: No space left on device", true],
    "There isn’t enough free disk space to render this: free some space, then try again."],
  ["ffmpeg fails for its own reasons", () => ["[fc#0 @ 0x600] Error reinitializing filters!\nFailed to inject frame into filter network: Invalid argument", true], "Scarlet couldn’t render this part of the video. Try once more."],
  // The renderer checks before it draws captions; this is for anything that asks for drawtext without that check.
  ["ffmpeg was built without drawtext", () => ["[AVFilterGraph @ 0x600] No such filter: 'drawtext'\nError : Filter not found", true], missingTextFilterMessage("draw the video’s captions")],
] as const)("says why a render failed in plain words when %s, and keeps ffmpeg's own output in the log and for an agent", async (_why, wrote, said) => {
  const { ctx } = workspace;
  const media = ctx.paths.media(project.id);
  const [stderr, present] = wrote(media);
  if (present) { mkdirSync(media, { recursive: true }); writeFileSync(join(media, "camera.mp4"), "footage"); }
  vi.spyOn(ctx.render, "renderRange").mockImplementation(async () => {
    throw new FfmpegError(`ffmpeg exited with code 1:\n${stderr}\n--- filter graph ---\n[0:v]trim=start=1:end=3[v0]`, "ffmpeg", [], 1, stderr);
  });
  const render = ctx.renders.request(section());
  await settle();
  const raw = `ffmpeg exited with code 1:\n${stderr}\n--- filter graph ---\n[0:v]trim=start=1:end=3[v0]`;
  expect(ctx.repos.renders.get(render.id)).toMatchObject({ state: "failed", error: said, errorDetail: raw });
  expect(lines.filter(line => line.startsWith(`[render] ${render.id} failed:`))).toEqual([`[render] ${render.id} failed: ${raw}`]);
});

it.each(["another linked computer", "the project computer"])("keeps a linked editor's local save recoverable when %s exports the same edit", async other => {
  const { ctx } = workspace;
  vi.spyOn(ctx.render, "renderFullCached").mockImplementation(async (_p, _t, _cache, out) => {
    writeFileSync(out, "shared video");
  });
  const input = { ...section(), kind: "full", range: null } as const;
  const first = { owner: crypto.randomUUID(), deviceId: crypto.randomUUID(), ticket: 7, name: "First.mp4" };
  const second = { owner: crypto.randomUUID(), ticket: 8, name: "Second.mp4",
    ...(other === "another linked computer" && { deviceId: crypto.randomUUID() }) };
  const a = ctx.renders.request(input, first.owner, first);
  const b = ctx.renders.request(input, second.owner, second);
  await settle();
  expect(ctx.renders.exports()).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: a.id, state: "done", export: first }),
    expect.objectContaining({ id: b.id, state: "done", export: second }),
  ]));
  ctx.renders.release(b.id, second.owner);
  expect(ctx.renders.exports()).toMatchObject([{ id: a.id, export: first }]);
});

it("keeps both host saves when two owners export the same edit before either save finishes", async () => {
  const { ctx } = workspace;
  ctx.options.env!.SCARLET_EXPORTS_DIR = directory;
  vi.spyOn(ctx.render, "renderFullCached").mockImplementation(async (_p, _t, _cache, out) => {
    writeFileSync(out, "shared video");
  });
  const input = { ...section(), kind: "full", range: null } as const;
  const deviceId = crypto.randomUUID();
  const requests = ["First.mp4", "Second.mp4"].map(name => {
    const owner = crypto.randomUUID();
    const { id } = ctx.renders.request(input, owner, { name, ticket: 0, deviceId, onHost: true });
    return { name, owner, id };
  });
  await settle();
  for (const { name, owner, id } of requests) {
    const savedPath = join(directory, "Scarlet Exports", name);
    expect(ctx.repos.renders.get(id)?.export).toMatchObject({ owner, savedPath });
    expect(readFileSync(savedPath, "utf8")).toBe("shared video");
    ctx.renders.release(id, owner);
  }
  await ctx.close();
  workspace = createApp({ dataDir: directory, env: { SCARLET_EXPORTS_DIR: directory }, log: () => {} });
  for (const { owner } of requests) {
    const response = await downloadHostExport(workspace.ctx, deviceId, owner, new Request("http://localhost/"));
    expect(await response.text()).toBe("shared video");
  }
});

it.each(["same version", "identical edit"] as const)("saves a cached export on the host without a second request from the linked computer (%s)", async reuse => {
  const { ctx } = workspace;
  ctx.options.env!.SCARLET_EXPORTS_DIR = directory;
  ctx.paths.ensureProject(project.id);
  writeFileSync(join(ctx.paths.media(project.id), "camera.mp4"), "camera");
  const camera = ctx.repos.projects.get(project.id)!.media[0]!;
  ctx.repos.projects.putMedia(project.id, { ...camera, hash: sha256("camera") }, "ready");
  const encode = vi.spyOn(ctx.render, "renderFullCached").mockImplementation(async (_p, _t, _cache, out) => {
    writeFileSync(out, "cached video");
  });
  const input = { ...section(), kind: "full", range: null } as const;
  const first = ctx.renders.request(input);
  await settle();
  const timeline = ctx.repos.versions.get(project.id, version)!.timeline;
  const next = reuse === "same version" ? version : storeVersion(ctx, project.id, timeline, { parent: version, changeId: "another_edit" }).version;
  const save = { name: "Interview.mp4", ticket: 0, deviceId: crypto.randomUUID(), onHost: true };
  const owner = crypto.randomUUID();
  const request = () => ctx.renders.request({ ...input, version: next }, owner, save);
  const path = join(directory, "Scarlet Exports", save.name);
  expect(ctx.db.transaction(() => { request(); throw new Error("rollback"); })).toThrow("rollback");
  await settle();
  expect(existsSync(path)).toBe(false);
  const exported = request();
  expect(exported.state).toBe("done");
  expect(exported.id === first.id).toBe(reuse === "same version");
  // The requesting computer has disconnected. Only work already scheduled on the host can save the file.
  await settle();
  expect(ctx.repos.renders.get(exported.id)?.export?.savedPath).toBe(path);
  expect(readFileSync(path, "utf8")).toBe("cached video");
  // Reconnecting and retrying the same request must preserve its saved destination.
  expect(request().export?.savedPath).toBe(path);
  await settle();
  expect(existsSync(join(directory, "Scarlet Exports", "Interview (2).mp4"))).toBe(false);
  expect(encode).toHaveBeenCalledOnce();
});

it("records render.finished and export.finished telemetry for default video exports on failure, cancel, done, and cached reuse", async () => {
  const { ctx } = workspace;
  const events: Array<[string, Record<string, unknown>]> = [];
  const exports: Array<[string, boolean]> = [];
  vi.spyOn(ctx.telemetry, "record").mockImplementation((event, props) => { events.push([event, props as Record<string, unknown>]); });
  vi.spyOn(ctx.telemetry, "recordExport").mockImplementation((route, before) => { exports.push([route, before]); });
  const base = { projectId: project.id, version, kind: "full" as const, quality: "delivery" as const, range: null };

  // 1. Default video export that fails records render.finished with failureReason.
  const renderSpy = vi.spyOn(ctx.render, "renderFullCached")
    .mockRejectedValueOnce(new Error("No space left on device"))
    .mockImplementationOnce(async (_p, _t, _c, _out, opts) => {
      await new Promise<void>((_, reject) => opts.signal!.addEventListener("abort", () => reject(opts.signal!.reason), { once: true }));
    })
    .mockImplementation(async (_p, _t, _c, out) => {
      mkdirSync(join(out, ".."), { recursive: true });
      writeFileSync(out, "mp4bytes");
    });
  const failed = ctx.renders.request(base, "11111111-1111-4111-8111-111111111111", { name: "Cut.mp4", ticket: 1 });
  await settle();
  expect(ctx.repos.renders.get(failed.id)?.state).toBe("failed");
  expect(events).toContainEqual(["render.finished", { kind: "full", state: "failed", quality: "delivery", failureReason: "out_of_disk" }]);
  expect(exports).toHaveLength(0);

  // 2. Cancelled default video export still records render.finished even though `export` is cleared on cancel.
  const cancelledOwner = "44444444-4444-4444-8444-444444444444";
  const cancelled = ctx.renders.request(base, cancelledOwner, { name: "Cut.mp4", ticket: 2 });
  ctx.renders.release(cancelled.id, cancelledOwner);
  await settle();
  expect(ctx.repos.renders.get(cancelled.id)?.state).toBe("cancelled");
  expect(events).toContainEqual(["render.finished", { kind: "full", state: "cancelled", quality: "delivery" }]);
  expect(exports).toHaveLength(0);

  // 3. Default video export that succeeds records render.finished + export.finished, and reusing it records again.
  const done = ctx.renders.request(base, "22222222-2222-4222-8222-222222222222", { name: "Cut.mp4", ticket: 3 });
  await settle();
  expect(ctx.repos.renders.get(done.id)?.state).toBe("done");
  expect(events).toContainEqual(["render.finished", { kind: "full", state: "done", quality: "delivery" }]);
  expect(exports).toEqual([["render", false]]);

  // Re-exporting the same already-finished render records the reuse too.
  const reused = ctx.renders.request(base, "33333333-3333-4333-8333-333333333333", { name: "Cut 2.mp4", ticket: 4 });
  expect(reused.id).toBe(done.id);
  expect(events.filter(([e, p]) => e === "render.finished" && p.state === "done")).toHaveLength(2);
  expect(exports).toHaveLength(2);
  expect(renderSpy).toHaveBeenCalledTimes(3);
});

it.each(["edit", "source"])("holds both caches if the %s finds the disk still full after cleanup, then resumes them", async first => {
  const { ctx, app } = workspace;
  ctx.paths.ensureProject(project.id);
  writeFileSync(join(ctx.paths.media(project.id), "camera.mp4"), "camera");
  let critical = true;
  vi.mocked(isLibraryDiskCritical).mockImplementation(() => critical);
  vi.mocked(libraryDisk).mockImplementation(async () => ({
    freeBytes: critical ? 128 * 1024 ** 2 : 8 * 1024 ** 3, totalBytes: 32 * 1024 ** 3, low: true,
  }));
  const clean = vi.mocked(relieveDiskSpaceIfLow).mockResolvedValue({ removed: 0, reclaimedBytes: 0 });
  const edit = vi.spyOn(ctx.render, "renderFullCached").mockImplementation(async (_p, _t, _c, file) => { writeFileSync(file, "full"); });
  const source = vi.spyOn(ctx.render, "makeProxy").mockImplementation(async (_input, file) => { writeFileSync(file, "source"); });
  const copy = () => app.request("/api/media/camera/playback-cache", { method: "POST", headers: { Authorization: "Bearer " + accessToken(ctx) } });
  if (first === "source") await copy();
  const job = ctx.renders.request({ ...section(), kind: "full", quality: "preview", range: null }, "viewer");
  if (first === "edit") await copy();
  await settle();
  for (let i = 0; i < 3; i++) ctx.renders.onMemoryChange();
  const live = ctx.renders.request({ ...section(), kind: "playback", quality: "preview" }, "playhead");
  await settle();
  expect(ctx.repos.renders.get(live.id)?.state).toBe("done");
  expect(clean).toHaveBeenCalledTimes(1);
  expect(edit).not.toHaveBeenCalled();
  expect(source).not.toHaveBeenCalled();
  expect(ctx.repos.renders.get(job.id)?.state).toBe("queued");
  expect(ctx.db.prepare("SELECT media_id FROM source_cache_requests").all()).toEqual([{ media_id: "camera" }]);
  critical = false;
  ctx.renders.onMemoryChange();
  await settle();
  expect(ctx.repos.renders.get(job.id)?.state).toBe("done");
  expect(edit).toHaveBeenCalledOnce();
  expect(source).toHaveBeenCalledOnce();
  expect(ctx.db.prepare("SELECT media_id FROM source_cache_requests").all()).toEqual([]);
});

it.each(["memory", "disk"])("reserves the last slot for playback under critical %s pressure, with cancellable exports and inspections", async resource => {
  const { ctx, app } = workspace;
  const owner = crypto.randomUUID();
  const headers = { Authorization: "Bearer " + accessToken(ctx) };
  let critical = true;
  vi.spyOn(machine, "effectiveRenderLimits").mockImplementation(settings => renderLimitsForHost(settings, {
    system: "darwin", memory: 16 * 1024 ** 3, available: (critical && resource === "memory" ? 0.8 : 8) * 1024 ** 3, compressorRatio: 0,
  }));
  vi.mocked(isLibraryDiskCritical).mockImplementation(() => critical && resource === "disk");
  vi.mocked(libraryDisk).mockImplementation(async () => ({
    freeBytes: (critical && resource === "disk" ? 0.8 : 8) * 1024 ** 3, totalBytes: 32 * 1024 ** 3, low: true,
  }));
  const clean = vi.mocked(relieveDiskSpaceIfLow).mockResolvedValue({ removed: 0, reclaimedBytes: 0 });
  const encode = vi.spyOn(ctx.render, "renderFullCached").mockImplementation(async (_p, _t, _c, file) => { writeFileSync(file, "export"); });
  const inspect = vi.spyOn(ctx.render, "renderRange");
  const exported = ctx.renders.request({ ...section(), kind: "export", range: null }, owner);
  const inspection = ctx.renders.request({ ...section(), quality: "preview" });
  const ahead = ctx.renders.request({ ...section(), range: { start: 5, end: 7 }, kind: "playback", quality: "preview", playbackPriority: "ahead" }, "next");
  await settle();
  expect([exported, inspection, ahead].map(job => ctx.repos.renders.get(job.id)?.state)).toEqual(["queued", "queued", "queued"]);
  expect(ctx.renders.activeCount()).toBe(0);
  expect(encode).not.toHaveBeenCalled();
  expect(inspect).not.toHaveBeenCalled();
  expect((await app.request("/health")).status).toBe(200);
  expect((await app.request(`/api/renders/${exported.id}/owners/${owner}`, { headers, method: "DELETE" })).status).toBe(204);
  ctx.renders.setPlaybackPriority(ahead.id, "next", "playback");
  await settle();
  expect(ctx.repos.renders.get(ahead.id)?.state).toBe("done");
  expect(ctx.repos.renders.get(inspection.id)?.state).toBe("queued");
  critical = false;
  ctx.renders.onMemoryChange();
  await settle();
  expect(clean).toHaveBeenCalledTimes(resource === "disk" ? 1 : 0);
  expect(ctx.repos.renders.get(exported.id)?.state).toBe("cancelled");
  expect(encode).not.toHaveBeenCalled();
  expect(ctx.repos.renders.get(inspection.id)?.state).toBe("done");
  expect(inspect).toHaveBeenCalledOnce();
});

it.each(["inspection", "card"])("lets an opened cut share a paused inspection when the %s asked first", async first => {
  const { ctx } = workspace;
  vi.spyOn(machine, "effectiveRenderLimits").mockReturnValue({ concurrency: 1, burst: 0, lowMemory: true, criticalMemory: true });
  const input = { ...section(), quality: "preview" as const };
  const inspect = vi.spyOn(ctx.render, "renderRange");
  // Occupy the only slot so both requests join before the encoder gets a turn.
  const playing = ctx.renders.request({ ...input, kind: "playback", range: { start: 4, end: 6 } }, "playhead");
  const job = ctx.renders.request(input, first === "card" ? "open" : undefined);
  expect(ctx.renders.request(input, first === "card" ? undefined : "open").id).toBe(job.id);
  ctx.renders.release(job.id, "open");
  await settle();
  expect(ctx.repos.renders.get(playing.id)?.state).toBe("done");
  expect(ctx.repos.renders.get(job.id)?.state).toBe("queued");
  expect(inspect).not.toHaveBeenCalled();
  expect(ctx.renders.request(input, "reopened").id).toBe(job.id);
  await settle();
  expect(ctx.repos.renders.get(job.id)?.state).toBe("done");
  expect(inspect).toHaveBeenCalledOnce();
});

it.each(["running", "queued"] as const)("keeps a lost engine's %s export queued through a small memory rebound", async state => {
  const { ctx } = workspace;
  const limits = vi.spyOn(machine, "effectiveRenderLimits").mockReturnValue({ concurrency: 1, burst: 0, lowMemory: true, criticalMemory: true });
  const encode = vi.spyOn(ctx.render, "renderFullCached").mockImplementation(async (_p, _t, _c, file) => { writeFileSync(file, "export"); });
  const render = ctx.renders.request({ ...section(), kind: "export", range: null }, crypto.randomUUID(), { ticket: 1, name: "Export.mp4" });
  // Restore the row as a killed engine left it, with the process id this engine inherited.
  ctx.renders.cancel(render.id);
  ctx.repos.renders.put({ ...render, state });
  ctx.renders.recover(true);
  limits.mockReturnValue({ concurrency: 2, burst: 0, lowMemory: true });
  ctx.renders.onMemoryChange();
  ctx.renders.recover();
  await settle();
  expect(encode).not.toHaveBeenCalled();
  expect(ctx.repos.renders.get(render.id)?.state).toBe("queued");
  if (state === "queued") ctx.renders.cancel(render.id);
  limits.mockReturnValue({ concurrency: 4, burst: 1, lowMemory: false });
  ctx.renders.onMemoryChange();
  await settle();
  expect(encode).toHaveBeenCalledTimes(state === "queued" ? 0 : 1);
  expect(ctx.repos.renders.get(render.id)?.state).toBe(state === "queued" ? "cancelled" : "done");
});

it.each(["memory", "disk"])("requeues an active export once when %s runs out, then finishes it under its original ID", async resource => {
  const { ctx } = workspace;
  let critical = false;
  let available = 8;
  vi.spyOn(machine, "effectiveRenderLimits").mockImplementation(settings => renderLimitsForHost(settings, {
    system: "darwin", memory: 16 * 1024 ** 3, available: available * 1024 ** 3, compressorRatio: 0,
  }));
  vi.mocked(libraryDisk).mockImplementation(async () => ({
    freeBytes: (critical && resource === "disk" ? 0.8 : 8) * 1024 ** 3, totalBytes: 32 * 1024 ** 3, low: true,
  }));
  const clean = vi.mocked(relieveDiskSpaceIfLow).mockResolvedValue({ removed: 0, reclaimedBytes: 0 });
  const encode = vi.spyOn(ctx.render, "renderFullCached")
    .mockImplementationOnce(async (_p, _t, _c, file, { signal }) => {
      writeFileSync(file, "unfinished");
      await new Promise<void>(resolve => signal!.addEventListener("abort", () => resolve(), { once: true }));
    })
    .mockImplementation(async (_p, _t, _c, file) => { writeFileSync(file, "complete"); });
  const job = ctx.renders.request({ ...section(), kind: "export", range: null });
  await vi.waitFor(() => expect(encode).toHaveBeenCalledOnce());
  critical = true;
  if (resource === "memory") available = 0.8;
  ctx.renders.onMemoryChange();
  await vi.waitFor(() => expect(ctx.repos.renders.get(job.id)?.state).toBe("queued"));
  expect(existsSync(encode.mock.calls[0]![3])).toBe(false);
  for (let i = 0; i < 3; i++) ctx.renders.onMemoryChange();
  await settle();
  expect(encode).toHaveBeenCalledOnce();
  expect(ctx.renders.activeCount()).toBe(0);
  expect(clean).toHaveBeenCalledTimes(resource === "disk" ? 1 : 0);
  critical = false;
  if (resource === "memory") {
    // Stopping the encoder itself can free a little memory. Don't immediately consume it again.
    available = 1.8;
    ctx.renders.onMemoryChange();
    await settle();
    expect(encode).toHaveBeenCalledOnce();
    available = 8;
  }
  ctx.renders.onMemoryChange();
  await settle();
  expect(encode).toHaveBeenCalledTimes(2);
  expect(ctx.repos.renders.get(job.id)?.state).toBe("done");
});

it("waits for the interrupted export to close before spending the one low-disk cleanup attempt", async () => {
  const { ctx } = workspace;
  const close = Promise.withResolvers<void>();
  const encode = vi.spyOn(ctx.render, "renderFullCached")
    .mockImplementationOnce(async () => { await close.promise; })
    .mockImplementation(async (_p, _t, _c, file) => { writeFileSync(file, "complete"); });
  const job = ctx.renders.request({ ...section(), kind: "export", range: null });
  await vi.waitFor(() => expect(encode).toHaveBeenCalledOnce());
  vi.mocked(libraryDisk).mockResolvedValue({ freeBytes: 0, totalBytes: 32 * 1024 ** 3, low: true });
  const clean = vi.mocked(relieveDiskSpaceIfLow).mockImplementation(async () => {
    if (ctx.repos.renders.get(job.id)?.state === "queued")
      vi.mocked(libraryDisk).mockResolvedValue({ freeBytes: 8 * 1024 ** 3, totalBytes: 32 * 1024 ** 3, low: false });
    return undefined;
  });
  try {
    ctx.renders.onMemoryChange();
    await vi.waitFor(() => expect(encode.mock.calls[0]![4].signal!.aborted).toBe(true));
    expect(clean).not.toHaveBeenCalled();
  } finally { close.resolve(); await settle(); }
  expect(clean).toHaveBeenCalledOnce();
  expect(ctx.repos.renders.get(job.id)?.state).toBe("done");
});

it("reports measured memory and disk pressure independently without pruning an idle library", async () => {
  const { ctx } = workspace;
  await settle();
  const gb = 1024 ** 3;
  const report = vi.fn();
  const available = vi.spyOn(machine, "availableMemory").mockReturnValue(undefined);
  const limits = vi.mocked(machine.effectiveRenderLimits).mockReturnValue({ concurrency: 1, burst: 0, lowMemory: true, criticalMemory: true });
  const read = vi.mocked(libraryDisk).mockResolvedValue({ freeBytes: 8 * gb, totalBytes: 32 * gb, low: true });
  const tick = async () => { ctx.renders.onMemoryChange(); await settle(); };
  ctx.bus.on("resources.changed", report);
  await tick();
  const disk = { level: "low", freeBytes: 8 * gb, criticalBytes: 4 * gb };
  expect(report.mock.calls).toEqual([[{ disk }]]);
  // The Mac's first sample can be pending. Only a measured shortage should warn the editor.
  available.mockReturnValue(gb / 2);
  await tick();
  expect(report).toHaveBeenLastCalledWith({ memory: "critical", disk });
  available.mockReturnValue(undefined);
  read.mockResolvedValue(undefined);
  await tick();
  expect(report).toHaveBeenCalledTimes(2);
  available.mockReturnValue(1.5 * gb);
  limits.mockReturnValue({ concurrency: 2, burst: 0, lowMemory: true });
  read.mockResolvedValue({ freeBytes: 8 * gb + 1000, totalBytes: 32 * gb, low: true });
  await tick();
  expect(report).toHaveBeenLastCalledWith({ memory: "low", disk });
  await tick();
  expect(report).toHaveBeenCalledTimes(3);
  read.mockResolvedValue({ freeBytes: 3 * gb, totalBytes: 32 * gb, low: true });
  await tick();
  expect(report).toHaveBeenLastCalledWith({ memory: "low", disk: { ...disk, freeBytes: 3 * gb, level: "critical" } });
  // Even one block can raise how much space the editor needs to free past a displayed quarter-gigabyte step.
  read.mockResolvedValue({ freeBytes: 3 * gb - 4096, totalBytes: 32 * gb, low: true });
  await tick();
  expect(report).toHaveBeenLastCalledWith({ memory: "low", disk: { ...disk, freeBytes: 3 * gb - 4096, level: "critical" } });
  expect(relieveDiskSpaceIfLow).not.toHaveBeenCalled();
  expect(ctx.renders.waitingForCacheSpace).toBe(false);
  limits.mockReturnValue({ concurrency: 2, burst: 0, lowMemory: false });
  read.mockResolvedValue({ freeBytes: 12 * gb, totalBytes: 32 * gb, low: false });
  await tick();
  expect(report).toHaveBeenLastCalledWith({});
  ctx.bus.off("resources.changed", report);
});

it("keeps imports, inspection and playback controllable while an export waits for both memory and disk", async () => {
  const { ctx, app } = workspace;
  ctx.env.openaiKey = "fixture";
  ctx.repos.settings.update({ transcription: { provider: "openai" }, mediaStorage: "link" });
  const post = (path: string, body: object, signal?: AbortSignal) => app.request("/api" + path, {
    method: "POST", headers: { Authorization: "Bearer " + accessToken(ctx), "Content-Type": "application/json" },
    body: JSON.stringify(body), signal,
  });
  const { host } = await (await post("/hosts/register", { name: "Mac", platform: "darwin", agents: [] })).json();
  const limits = vi.spyOn(machine, "effectiveRenderLimits").mockReturnValue({ concurrency: 1, burst: 0, lowMemory: true, criticalMemory: true });
  const disk = vi.mocked(libraryDisk).mockResolvedValue({ freeBytes: 128 * 1024 ** 2, totalBytes: 32 * 1024 ** 3, low: true });
  const full = vi.mocked(isLibraryDiskCritical).mockReturnValue(true);
  vi.mocked(relieveDiskSpaceIfLow).mockResolvedValue(undefined);
  const encode = vi.spyOn(ctx.render, "renderFullCached").mockImplementation(async (_p, _t, _c, file) => { writeFileSync(file, "export"); });
  const listen = vi.spyOn(OpenAIProvider.prototype, "transcribe").mockResolvedValue({ segments: [] });
  const speakers = vi.spyOn(ctx.speakers, "begin").mockImplementation(() => {});
  vi.spyOn(ctx.speakers, "ensure").mockResolvedValue();
  vi.spyOn(ctx.render, "probeMedia").mockResolvedValue({ kind: "video", duration: 2, hasAudio: true });
  vi.spyOn(ctx.render, "hashFile").mockResolvedValue("fixture");
  const exported = ctx.renders.request({ ...section(), kind: "export", range: null });
  ctx.renders.onMemoryChange();
  const root = `/projects/${project.id}`;
  const add = async (name: string) => {
    const path = join(directory, name);
    writeFileSync(path, name);
    const response = await post(root + "/media/import", { path });
    expect(response.status).toBe(201);
    return (await response.json()).media.id as string;
  };
  const [kept, stopped] = await Promise.all([add("one.mp4"), add("two.mp4")]);
  const tasks = () => ctx.repos.tasks.select("kind = 'transcribe'");
  await vi.waitFor(() => expect(tasks()).toHaveLength(2));
  for (const task of tasks()) {
    expect(task.startedAt).toBeUndefined();
    expect(task.progress).toMatchObject({ stage: "queued", fraction: 0, blockedBy: "memory" });
  }
  const waits: Array<string | undefined> = [];
  ctx.bus.on("ws", event => {
    if (event.type === "task.updated" && event.task.context.mediaId === kept && !event.task.startedAt && event.task.progress?.stage === "queued")
      waits.push(event.task.progress.blockedBy);
  });
  expect(listen).not.toHaveBeenCalled();
  expect(speakers).not.toHaveBeenCalled();
  const watch = await post(root + "/watch-clip?wait=0", { mediaId: kept, from: 0, to: 1 });
  expect(await watch.json()).toEqual({ state: "preparing", renderIds: [] });
  const prepare = post(root + "/versions/" + version + "/prepare-playback", { times: [0, 5], urgent: true }, AbortSignal.timeout(1500));
  const live = ctx.renders.request({ ...section(), kind: "playback", quality: "preview" }, "playhead");
  const cancel = tasks().find(task => task.context.mediaId === stopped)!;
  expect((await app.request("/health")).status).toBe(200);
  expect((await post(`/hosts/${host.id}/claim`, {})).status).toBe(200);
  expect((await post(`/tasks/${cancel.id}/cancel`, {})).status).toBe(200);
  expect((await prepare).status).toBe(204);
  await vi.waitFor(() => expect(ctx.repos.renders.get(live.id)?.state).toBe("done"));
  limits.mockReturnValue({ concurrency: 2, burst: 0, lowMemory: false });
  ctx.renders.onMemoryChange();
  await turns();
  expect(listen).not.toHaveBeenCalled();
  expect(encode).not.toHaveBeenCalled();
  ctx.renders.onMemoryChange(); // Another sample of the same hold must not send another update.
  expect(waits).toEqual(["disk"]);
  full.mockReturnValue(false);
  disk.mockResolvedValue({ freeBytes: 8 * 1024 ** 3, totalBytes: 32 * 1024 ** 3, low: false });
  ctx.renders.onMemoryChange();
  await settle();
  expect(waits).toEqual(["disk", undefined]);
  expect(encode).toHaveBeenCalledOnce();
  expect(listen).toHaveBeenCalledOnce();
  expect(ctx.repos.projects.getMedia(kept)?.transcriptId).toBeDefined();
  expect(ctx.repos.tasks.get(cancel.id)?.state).toBe("cancelled");
  expect(ctx.repos.renders.get(exported.id)?.state).toBe("done");
});

it("takes up a waiting preview as soon as cleanup frees space, unless its reader has left", async () => {
  const { ctx } = workspace;
  const prune = Promise.withResolvers<undefined>();
  vi.mocked(isLibraryDiskCritical).mockReturnValueOnce(true);
  vi.mocked(relieveDiskSpaceIfLow).mockReturnValueOnce(prune.promise);
  const edit = vi.spyOn(ctx.render, "renderFullCached").mockImplementation(async (_p, _t, _c, file) => { writeFileSync(file, "full"); });
  const input = { ...section(), kind: "full", quality: "preview", range: null } as const;
  const first = ctx.renders.request(input, "first");
  ctx.renders.release(first.id, "first");
  const next = ctx.renders.request(input, "next");
  const active = ctx.renders.activeCount();
  prune.resolve(undefined);
  expect(active).toBe(0);
  await settle();
  expect(ctx.repos.renders.get(first.id)?.state).toBe("cancelled");
  expect(ctx.repos.renders.get(next.id)?.state).toBe("done");
  expect(edit).toHaveBeenCalledOnce();
});

it("does not launch the encoder after low-disk cleanup if the render was cancelled while pruning", async () => {
  const { ctx } = workspace;
  let releasePrune: (() => void) | undefined;
  onTestFinished(() => { releasePrune?.(); });
  vi.mocked(isLibraryDiskCritical).mockReturnValueOnce(true);
  vi.mocked(relieveDiskSpaceIfLow).mockImplementationOnce(() => new Promise(resolve => { releasePrune = () => resolve(undefined); }));
  const encode = vi.spyOn(ctx.render, "renderFullCached").mockImplementation(async (_p, _t, _c, out) => {
    writeFileSync(out, "full");
  });
  const owner = "55555555-5555-4555-8555-555555555555";
  const job = ctx.renders.request({ projectId: project.id, version, kind: "full", quality: "delivery", range: null }, owner);
  expect(relieveDiskSpaceIfLow).toHaveBeenCalledTimes(1);
  // Cancel while low-disk pruning is still in flight; the queue must free the slot immediately without launching the encoder.
  ctx.renders.release(job.id, owner);
  expect(ctx.repos.renders.get(job.id)?.state).toBe("cancelled");
  expect(ctx.renders.activeCount()).toBe(0);
  releasePrune!();
  await settle();
  expect(encode).not.toHaveBeenCalled();
});

it("publishes remainingSeconds from renderFullCached and clears it immediately on reset and completion", async () => {
  const { ctx } = workspace;
  const seen: Array<{ state: string; progress: number; remainingSeconds?: number }> = [];
  const onWs = (ev: { type: string; render?: { id: string; state: string; progress: number; remainingSeconds?: number } }) => {
    if (ev.type === "render.updated" && ev.render) {
      seen.push({ state: ev.render.state, progress: ev.render.progress, remainingSeconds: ev.render.remainingSeconds });
    }
  };
  ctx.bus.on("ws", onWs);
  onTestFinished(() => ctx.bus.off("ws", onWs));

  vi.spyOn(ctx.render, "renderFullCached").mockImplementation(async (_p, _t, _c, out, opts) => {
    opts.onRemainingSeconds?.(185);
    opts.onProgress?.(0.42);
    // Clearing remainingSeconds (e.g. on encoder fallback or picture completion) must publish immediately even within the throttle window.
    opts.onProgress?.(0.97);
    opts.onRemainingSeconds?.(undefined);
    mkdirSync(join(out, ".."), { recursive: true });
    writeFileSync(out, "mp4bytes");
  });

  const job = ctx.renders.request(
    { projectId: project.id, version, kind: "full", quality: "delivery", range: null },
    "66666666-6666-4666-8666-666666666666",
  );
  await settle();

  expect(seen).toContainEqual({ state: "running", progress: 0.42, remainingSeconds: 185 });
  expect(seen).toContainEqual({ state: "running", progress: 0.97, remainingSeconds: undefined });
  expect(ctx.repos.renders.get(job.id)).toMatchObject({ state: "done", progress: 1 });
  expect(ctx.repos.renders.get(job.id)?.remainingSeconds).toBeUndefined();
});

function animatedCameraVersion() {
  const { ctx } = workspace;
  ctx.repos.projects.putMedia(project.id, { id: "camera", kind: "video", name: "Camera", path: "camera.mp4",
    duration: 30, fps: project.settings.fps, hasAudio: true }, "ready");
  const timeline = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 1.75 }, { start: 4, end: 8 }]);
  const clip = timeline.tracks.find(track => track.kind === "video")!.clips[1]!;
  if (clip.kind !== "media") throw new Error("expected camera");
  clip.keyframes = [{ time: 0, transform: { scale: 1 }, ease: "linear" }, { time: 1, transform: { scale: 1.2 }, ease: "linear" }];
  return storeVersion(ctx, project.id, timeline, { parent: version }).version;
}

it.each([
  { from: "native", changed: false }, { from: "FFmpeg", changed: false },
  { from: "native", changed: true }, { from: "FFmpeg", changed: true },
])("rechecks an interrupted export after switching from $from (source changed: $changed)", async ({ from, changed }) => {
  const { ctx } = workspace;
  onTestFinished(() => { vi.unstubAllEnvs(); });
  ctx.repos.settings.update({ render: { hwaccel: "auto" } });
  vi.stubEnv("SCARLET_NATIVE_FRAMES", from === "native" ? process.execPath : "off");
  const input = { ...section(), version: animatedCameraVersion(), kind: "export" as const, range: null };
  const media = ctx.paths.media(project.id);
  mkdirSync(media, { recursive: true });
  const file = join(media, "camera.mp4");
  writeFileSync(file, "original picture");
  const encode = vi.spyOn(ctx.render, "renderFullCached").mockImplementation(async (_p, _t, _cache, output) => {
    writeFileSync(output, "movie");
  });
  const job = ctx.renders.request(input);
  await settle();
  const original = ctx.repos.renders.get(job.id)!;
  expect(original.state).toBe("done");

  vi.stubEnv("SCARLET_NATIVE_FRAMES", from === "native" ? "off" : process.execPath);
  const saved = ctx.repos.projects.get(project.id)!;
  const currentKey = computeRenderContentKey(ctx, new Map(), saved, input, original);
  expect(currentKey).toBeTruthy();
  expect(currentKey).not.toBe(original.previewContentKey);
  expect(ctx.renders.isCurrent(original, saved)).toBe(false);
  ctx.repos.renders.put({ ...original, state: "queued", queuePid: undefined });
  if (changed) writeFileSync(file, "different picture, different file size");
  ctx.renders.recover();
  await settle();
  expect(ctx.repos.renders.get(job.id)).toMatchObject(changed
    ? { state: "failed", error: expect.stringContaining("source changed") }
    : { state: "done", previewContentKey: currentKey });
  expect(encode).toHaveBeenCalledTimes(changed ? 1 : 2);
});

it.each(["playback", "full", "export"] as const)("rebuilds %s with the updated animated picture clock without losing a queued job", async kind => {
  const { ctx } = workspace;
  const v = animatedCameraVersion();
  const draw = vi.spyOn(ctx.render, "renderPlaybackSegment");
  const encode = vi.spyOn(ctx.render, "renderFullCached").mockImplementation(async (_p, _t, _cache, file) => { writeFileSync(file, "movie"); });
  const input = { ...section(), version: v, kind, quality: kind === "export" ? "delivery" as const : "preview" as const,
    range: kind === "playback" ? { start: 2, end: 4 } : null };
  const job = ctx.renders.request(input);
  await settle();
  const current = ctx.repos.renders.get(job.id)!;
  const saved = ctx.repos.projects.get(project.id)!;
  const previous = computeRenderContentKey(ctx, new Map(), saved, input, current, undefined, false, undefined, "before-native-pictures");
  expect(previous).toBeTruthy();
  expect(previous).not.toBe(current.previewContentKey);
  const old = { ...current, previewContentKey: previous };
  expect(ctx.renders.isCurrent(old, saved)).toBe(false);
  ctx.repos.renders.put({ ...old, state: "queued", queuePid: undefined });
  ctx.renders.recover();
  await settle();
  expect(ctx.repos.renders.get(job.id)).toMatchObject({ state: "done", previewContentKey: current.previewContentKey });
  expect(kind === "playback" ? draw : encode).toHaveBeenCalledTimes(2);
});

it.each((["playback", "full", "export"] as const).flatMap(kind =>
  (["before-frame-placement", "before-trim-tail"] as const).map(revision => ({ kind, revision }))),
)("rebuilds $kind after a fractional cut without losing a queued job ($revision)", async ({ kind, revision }) => {
  const { ctx } = workspace;
  ctx.repos.projects.putMedia(project.id, { id: "camera", kind: "video", name: "Camera", path: "camera.mp4",
    duration: 30, fps: project.settings.fps - 0.00001, hasAudio: true }, "ready");
  const timeline = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 1.75 }, { start: 4, end: 8 }]);
  if (revision === "before-trim-tail") {
    const camera = timeline.tracks[0]!.clips[0]!;
    if (camera.kind === "media") camera.transform = Transform.parse({ scale: 0.3, x: 0.3, y: 0.3 });
  }
  const v = storeVersion(ctx, project.id, timeline, { parent: version }).version;
  const draw = vi.spyOn(ctx.render, "renderPlaybackSegment");
  const encode = vi.spyOn(ctx.render, "renderFullCached").mockImplementation(async (_p, _t, _cache, file) => { writeFileSync(file, "movie"); });
  const input = { ...section(), version: v, kind, quality: kind === "export" ? "delivery" as const : "preview" as const,
    range: kind === "playback" ? { start: 0, end: 4 } : null };
  const job = ctx.renders.request(input);
  await settle();
  const current = ctx.repos.renders.get(job.id)!;
  const saved = ctx.repos.projects.get(project.id)!;
  const previous = computeRenderContentKey(ctx, new Map(), saved, input, current, undefined, false, undefined, revision);
  expect(previous).toBeTruthy();
  expect(previous).not.toBe(current.previewContentKey);
  const old = { ...current, previewContentKey: previous };
  expect(ctx.renders.isCurrent(old, saved)).toBe(false);
  ctx.repos.renders.put({ ...old, state: "queued", queuePid: undefined });
  ctx.renders.recover();
  await settle();
  expect(ctx.repos.renders.get(job.id)).toMatchObject({ state: "done", previewContentKey: current.previewContentKey });
  expect(kind === "playback" ? draw : encode).toHaveBeenCalledTimes(2);
});

it.each(["playback", "full", "export"] as const)("rebuilds %s after an overlay-end cut within FRAME_SLACK without losing a queued job", async kind => {
  const { ctx } = workspace;
  ctx.repos.projects.putMedia(project.id, { id: "camera", kind: "video", name: "Camera", path: "camera.mp4",
    duration: 30, fps: project.settings.fps, hasAudio: true }, "ready");
  const cut = Math.round(1.5 * project.settings.fps) / project.settings.fps + 0.00025;
  const timeline = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: cut }, { start: 4, end: 8 }]);
  const v = storeVersion(ctx, project.id, timeline, { parent: version }).version;
  const draw = vi.spyOn(ctx.render, "renderPlaybackSegment");
  const encode = vi.spyOn(ctx.render, "renderFullCached").mockImplementation(async (_p, _t, _cache, file) => { writeFileSync(file, "movie"); });
  const input = { ...section(), version: v, kind, quality: kind === "export" ? "delivery" as const : "preview" as const,
    range: kind === "playback" ? { start: 0, end: 4 } : null };
  const job = ctx.renders.request(input);
  await settle();
  const current = ctx.repos.renders.get(job.id)!;
  const saved = ctx.repos.projects.get(project.id)!;
  const previous = computeRenderContentKey(ctx, new Map(), saved, input, current, undefined, false, undefined, "before-overlay-end");
  expect(previous).toBeTruthy();
  expect(previous).not.toBe(current.previewContentKey);
  const old = { ...current, previewContentKey: previous };
  expect(ctx.renders.isCurrent(old, saved)).toBe(false);
  ctx.repos.renders.put({ ...old, state: "queued", queuePid: undefined });
  ctx.renders.recover();
  await settle();
  expect(ctx.repos.renders.get(job.id)).toMatchObject({ state: "done", previewContentKey: current.previewContentKey });
  expect(kind === "playback" ? draw : encode).toHaveBeenCalledTimes(2);
});

it.each([
  { before: "native", now: "native" }, { before: "native", now: "FFmpeg" }, { before: "FFmpeg", now: "native" },
])("rebuilds a queued export that used the old speed ramp timing ($before to $now)", async ({ before, now }) => {
  const { ctx } = workspace;
  onTestFinished(() => { vi.unstubAllEnvs(); });
  ctx.repos.settings.update({ render: { hwaccel: "auto" } });
  const renderer = (name: string) => vi.stubEnv("SCARLET_NATIVE_FRAMES", name === "native" ? process.execPath : "off");
  renderer(now);
  ctx.repos.projects.putMedia(project.id, { id: "camera", kind: "video", name: "Camera", path: "camera.mp4",
    duration: 30, fps: project.settings.fps, hasAudio: true }, "ready");
  const timeline = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 3 }]);
  timeline.tracks[0]!.clips = [makeMediaClip("camera", 0, 3, 0, {
    speedKeyframes: [{ time: 0, speed: 1, ease: "linear" }, { time: 2, speed: 2, ease: "linear" }],
  })];
  const savedVersion = storeVersion(ctx, project.id, timeline, { parent: version }).version;
  const encode = vi.spyOn(ctx.render, "renderFullCached").mockImplementation(async (_p, _t, _cache, file) => { writeFileSync(file, "movie"); });
  const input = { ...section(), version: savedVersion, kind: "export" as const, quality: "delivery" as const, range: null };
  const job = ctx.renders.request(input);
  await settle();
  const current = ctx.repos.renders.get(job.id)!;
  const saved = ctx.repos.projects.get(project.id)!;
  renderer(before);
  const previous = computeRenderContentKey(ctx, new Map(), saved, input, current, undefined, false, undefined, "before-ramp-audio");
  renderer(now);
  const priorOnCurrentRenderer = computeRenderContentKey(ctx, new Map(), saved, input, current, undefined, false, undefined, "before-ramp-audio");
  expect(previous === priorOnCurrentRenderer).toBe(before === now);
  expect(previous).toBeTruthy();
  expect(previous).not.toBe(current.previewContentKey);
  const old = { ...current, previewContentKey: previous };
  expect(ctx.renders.isCurrent(old, saved)).toBe(false);
  ctx.repos.renders.put({ ...old, state: "queued", queuePid: undefined });
  ctx.renders.recover();
  await settle();
  expect(ctx.repos.renders.get(job.id)).toMatchObject({ state: "done", previewContentKey: current.previewContentKey });
  expect(encode).toHaveBeenCalledTimes(2);
});

it("reconstructs the actual previous engine fingerprint for a partial preview with sound outside the picture", () => {
  // Recorded on ad9065879. Fix the project id and use missing files so the stamps are independent of the machine.
  const { ctx } = workspace;
  const saved = { ...project, id: "previous", media: ["camera", "later"].map(id => ({
    id, kind: "video" as const, name: id, path: id + ".mp4", duration: 30, hasAudio: true,
  })) };
  const timeline = timelineFromKeepRanges(saved.id, "camera", [{ start: 0, end: 10 }]);
  const clip = timeline.tracks[0]!.clips[0]!;
  if (clip.kind !== "media") throw new Error("expected a recording");
  clip.effects = [{ type: "compressor", enabled: true, params: {} }];
  clip.speedKeyframes = [{ time: 0, speed: 1, ease: "linear" }, { time: 5, speed: 2, ease: "linear" }];
  timeline.tracks[0]!.clips.push(makeMediaClip("later", 0, 5, 20));
  timeline.tracks[0]!.effects = [{ type: "loudnorm", enabled: true, params: {} }];
  const versions = new Map([[JSON.stringify([saved.id, "v"]), {
    timeline, duration: 25, sourceIds: new Set(["camera", "later"]), hasLut: false, hasTransitions: false, fullKeys: new Map(), windows: new Map(),
  }]]);
  const input = { ...section(), projectId: saved.id, version: "v", quality: "preview" as const };
  const output = { height: 540, hwaccel: "none" as const };
  const old = computeRenderContentKey(ctx, versions, saved, input, output, undefined, false, undefined, 4);
  expect(old?.replace(`-mix${DELIVERY_AUDIO_REVISION}`, "-mix4")).toBe("range-v2-cd5c24d3352f165194397db8ad6d130181a029f8ae24f21069308eefe4be225a-mix4");
  expect(computeRenderContentKey(ctx, versions, saved, input, output)).not.toBe(old);
});

it.each([false, true])("rechecks the older, wider set of sources before upgrading a queued preview (changed: %s)", async changed => {
  const { ctx } = workspace;
  ctx.repos.projects.putMedia(project.id, { id: "later", kind: "video", name: "Later", path: "later.mp4", duration: 30 }, "ready");
  const timeline = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 10 }]);
  timeline.audioEffects = [{ type: "compressor", params: {}, enabled: true }];
  timeline.tracks[0]!.clips.push(makeMediaClip("later", 0, 5, 20));
  const v = storeVersion(ctx, project.id, timeline, { parent: version }).version;
  const input = { ...section(), version: v, quality: "preview" as const };
  const current = ctx.renders.request(input);
  await settle();
  const previous = computeRenderContentKey(ctx, new Map(), ctx.repos.projects.get(project.id)!, input, current, undefined, false, undefined, 4)!;
  expect(previous).not.toBe(current.previewContentKey);
  const earlier = (key: string) => key.replace(`-mix${DELIVERY_AUDIO_REVISION}`, "-mix4");
  ctx.repos.renders.put({ ...current, state: "queued", queuePid: undefined, key: earlier(current.key), previewContentKey: earlier(previous) });
  if (changed) {
    ctx.paths.ensureProject(project.id);
    writeFileSync(join(ctx.paths.media(project.id), "later.mp4"), "different bytes");
  }
  ctx.renders.recover();
  await settle();
  expect(ctx.repos.renders.get(current.id)).toMatchObject(changed
    ? { state: "failed", error: expect.stringContaining("source changed") }
    : { state: "done", key: current.key, previewContentKey: current.previewContentKey });
});

it("retires unversioned delivery sections after a sound change", async () => {
  const { ctx } = workspace;
  const first = ctx.renders.request(section());
  await settle();
  expect(first.key).toMatch(new RegExp(`-mix${DELIVERY_AUDIO_REVISION}$`));
  const old = ctx.repos.renders.get(first.id)!;
  ctx.repos.renders.put({ ...old, key: old.key.replace(/-mix\d+$/, "") });
  expect(ctx.renders.request(section()).id).not.toBe(first.id);
  await settle();
});

it.each(["same", "changed", "missing stamp"] as const)("rechecks a mix6 playback fragment before rebuilding its sound (%s)", async state => {
  const { ctx } = workspace;
  const timeline = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 30 }]);
  timeline.audioEffects = [{ type: "loudnorm", enabled: true, params: {} }];
  const v = storeVersion(ctx, project.id, timeline, { parent: version }).version;
  const input = { ...section(), version: v, kind: "playback", quality: "preview" } as const;
  const draw = vi.spyOn(ctx.render, "renderPlaybackSegment");
  const job = ctx.renders.request(input);
  await settle();
  const current = ctx.repos.renders.get(job.id)!;
  const earlier = (key: string) => key.replace(`-mix${DELIVERY_AUDIO_REVISION}`, "-mix6");
  const old = ctx.repos.renders.put({ ...current, key: earlier(current.key),
    previewContentKey: state === "missing stamp" ? undefined : earlier(current.previewContentKey!) });
  expect(await ctx.renders.coveringPreview(ctx.repos.projects.get(project.id)!, v, input.range, 0)).toBeUndefined();
  ctx.repos.renders.put({ ...old, state: "queued", path: null, queuePid: undefined });
  if (state === "changed") {
    ctx.paths.ensureProject(project.id);
    writeFileSync(join(ctx.paths.media(project.id), "camera.mp4"), "different recording");
  }
  ctx.renders.recover();
  await settle();
  expect(ctx.repos.renders.get(job.id)).toMatchObject(state === "same"
    ? { state: "done", key: current.key, previewContentKey: current.previewContentKey }
    : { state: "failed", error: expect.stringMatching(/source changed|couldn’t be verified/) });
  expect(draw).toHaveBeenCalledTimes(state === "same" ? 2 : 1);
});

it("reconstructs both mix5 fingerprints for fractional sound entering a playback section", () => {
  // Recorded before and after the delayed sound clock fix, on 5c2e2c617 and 1a45b8f22.
  const { ctx } = workspace;
  const saved = { ...createProject("Renders", { fps: 30000 / 1001 }), id: "previous", media: ["camera", "later"].map(id => ({
    id, kind: "video" as const, name: id, path: id + ".mp4", duration: 30, hasAudio: true,
  })) };
  const timeline = timelineFromKeepRanges(saved.id, "camera", [{ start: 0, end: 10 }]);
  timeline.audioEffects = [{ type: "limiter", enabled: true, params: {} }];
  timeline.tracks[0]!.effects = [{ type: "loudnorm", enabled: true, params: {} }];
  timeline.tracks[1]!.clips.push(makeMediaClip("camera", 0.142857, 1.333337, 1.111119), makeMediaClip("later", 0, 5, 20));
  const versions = new Map([[JSON.stringify([saved.id, "v"]), {
    timeline, duration: 25, sourceIds: new Set(["camera", "later"]), hasLut: false, hasTransitions: false, fullKeys: new Map(), windows: new Map(),
  }]]);
  const range = { start: 31 / saved.settings.fps, end: 91 / saved.settings.fps };
  const input = { projectId: saved.id, version: "v", kind: "playback", quality: "preview", range } as const;
  const output = { height: 540, hwaccel: "none" as const };
  const prior = (mix: 5 | "5-before-clock") => computeRenderContentKey(ctx, versions, saved, input, output, undefined, false, undefined, mix)
    ?.replace(`-mix${DELIVERY_AUDIO_REVISION}`, "-mix5");
  expect(prior("5-before-clock")).toBe("range-v2-5e4309221d69b5df0b6fac286ce1984284ba982a7226b68e88448a1a0592eee8-mix5");
  expect(prior(5)).toBe("range-v2-6247104aa46726546ff5dd6bc3c660c0215c3236572f01cb74805fcbe9458276-mix5");
});

it.each([
  ["playback", 5, "same"], ["playback", "5-before-clock", "same"], ["playback", 5, "changed"],
  ["playback", 5, "missing stamp"], ["export", "5-before-clock", "same"], ["export", 5, "changed"],
] as const)("verifies the original mix5 sources before rebuilding %s (%s, %s)", async (kind, mix, state) => {
  const { ctx } = workspace;
  const timeline = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 10 }]);
  timeline.audioEffects = [{ type: "limiter", enabled: true, params: {} }];
  timeline.tracks[1]!.clips.push(makeMediaClip("camera", 0.142857, 1.333337, 1.111119));
  const v = storeVersion(ctx, project.id, timeline, { parent: version }).version;
  const draw = vi.spyOn(ctx.render, "renderPlaybackSegment");
  const encode = vi.spyOn(ctx.render, "renderFullCached").mockImplementation(async (_p, _t, _cache, file) => { writeFileSync(file, "movie"); });
  const input = { ...section(), version: v, kind, quality: kind === "playback" ? "preview" as const : "delivery" as const };
  const job = ctx.renders.request(input);
  await settle();
  const current = ctx.repos.renders.get(job.id)!;
  const saved = ctx.repos.projects.get(project.id)!;
  const previous = computeRenderContentKey(ctx, new Map(), saved, input, current, undefined, false, undefined, mix)!;
  expect(previous).not.toBe(current.previewContentKey);
  const earlier = (key: string) => key.replace(`-mix${DELIVERY_AUDIO_REVISION}`, "-mix5");
  const old = { ...current, key: earlier(current.key), previewContentKey: state === "missing stamp" ? undefined : earlier(previous) };
  expect(ctx.renders.isCurrent(old, saved)).toBe(false);
  ctx.repos.renders.put({ ...old, state: "queued", queuePid: undefined });
  if (state === "changed") {
    ctx.paths.ensureProject(project.id);
    writeFileSync(join(ctx.paths.media(project.id), "camera.mp4"), "new source bytes");
  }
  ctx.renders.recover();
  await settle();
  expect(ctx.repos.renders.get(job.id)).toMatchObject(state === "same"
    ? { state: "done", key: current.key, previewContentKey: current.previewContentKey }
    : { state: "failed", error: expect.stringMatching(/source changed|couldn’t be verified/) });
  expect(kind === "playback" ? draw : encode).toHaveBeenCalledTimes(state === "same" ? 2 : 1);
});

it("does not stack new full-video caches while an abandoned one is winding down", async () => {
  const { ctx } = workspace;
  const v2 = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 25 }]), { parent: version }).version;
  const v3 = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 20 }]), { parent: v2 }).version;
  let finishFirst!: () => void;
  const startedVersions: string[] = [];
  vi.spyOn(ctx.render, "renderFullCached").mockImplementation(async (_p, timeline, _c, file, opts) => {
    startedVersions.push(timeline.version);
    if (timeline.version === version) {
      await new Promise<void>(resolve => { finishFirst = resolve; });
      opts.stopBeforeBatch?.throwIfAborted();
    }
    writeFileSync(file, "preview");
  });
  const first = ctx.renders.request({ projectId: project.id, version, kind: "full", quality: "preview", range: null }, "v1");
  await vi.waitFor(() => expect(startedVersions).toEqual([version]));
  ctx.renders.release(first.id, "v1");
  expect(ctx.repos.renders.get(first.id)?.state).toBe("cancelled");

  // Rapid subsequent versions stay queued while the first cache winds down; releasing v2 drops it without ever running.
  const second = ctx.renders.request({ projectId: project.id, version: v2, kind: "full", quality: "preview", range: null }, "v2");
  const third = ctx.renders.request({ projectId: project.id, version: v3, kind: "full", quality: "preview", range: null }, "v3");
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(startedVersions).toEqual([version]);
  ctx.renders.release(second.id, "v2");
  expect(ctx.repos.renders.get(second.id)?.state).toBe("cancelled");

  finishFirst();
  await settle();
  expect(startedVersions).toEqual([version, v3]);
  expect(ctx.repos.renders.get(third.id)?.state).toBe("done");
});

it("shares the concurrency budget between multi-worker full caches and other renders, and preempts draining caches first", async () => {
  const { ctx } = workspace;
  ctx.repos.settings.update({ render: { concurrency: 2, concurrencyChosen: true } });
  const batchResolvers: Array<() => void> = [];
  let fullSignal: AbortSignal | undefined;
  let activeFullBatches = 0;
  let peakTotalEncoders = 0;
  let activePlayback = 0;
  vi.spyOn(ctx.render, "renderFullCached").mockImplementation(async (_p, _t, _c, file, opts) => {
    fullSignal = opts.signal;
    await Promise.all([0, 1].map(async () => {
      const release = await opts.beforePictureBatch!(opts.signal!);
      try {
        opts.signal!.throwIfAborted();
        opts.stopBeforeBatch?.throwIfAborted();
        activeFullBatches++;
        peakTotalEncoders = Math.max(peakTotalEncoders, activeFullBatches + activePlayback);
        await new Promise<void>(resolve => {
          batchResolvers.push(resolve);
          opts.signal!.addEventListener("abort", () => resolve(), { once: true });
        });
      } finally {
        if (activeFullBatches > 0) activeFullBatches--;
        release?.();
      }
    }));
    opts.stopBeforeBatch?.throwIfAborted();
    writeFileSync(file, "preview");
  });
  vi.spyOn(ctx.render, "renderPlaybackSegment").mockImplementation(async (_p, _t, _r, _c, file) => {
    activePlayback++;
    peakTotalEncoders = Math.max(peakTotalEncoders, activeFullBatches + activePlayback);
    await new Promise<void>(resolve => setImmediate(resolve));
    activePlayback--;
    writeFileSync(file, "fragment");
  });

  const full = ctx.renders.request({ projectId: project.id, version, kind: "full", quality: "preview", range: null }, "cache");
  await vi.waitFor(() => expect(batchResolvers).toHaveLength(2));

  // A standby playback segment cannot exceed the shared 2-slot budget while the full cache holds both slots.
  const standby = ctx.renders.request({ projectId: project.id, version, kind: "playback", quality: "preview", range: { start: 0, end: 4 }, playbackPriority: "standby" }, "standby");
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(ctx.repos.renders.get(standby.id)?.state).toBe("queued");

  // Releasing the full cache puts it into draining (still occupying its 2 slots); urgent playback aborts the draining cache to reclaim room.
  ctx.renders.release(full.id, "cache");
  expect(fullSignal!.aborted).toBe(false);
  const play = ctx.renders.request({ projectId: project.id, version, kind: "playback", quality: "preview", range: { start: 8, end: 12 } }, "viewer");
  await vi.waitFor(() => expect(fullSignal!.aborted).toBe(true));
  await settle();
  expect(ctx.repos.renders.get(play.id)?.state).toBe("done");
  expect(ctx.repos.renders.get(standby.id)?.state).toBe("done");
  expect(peakTotalEncoders).toBeLessThanOrEqual(2);
});

it("aborts draining caches and throttles background work when memory pressure rises", async () => {
  const { ctx } = workspace;
  let limits: machine.RenderLimits = { concurrency: 4, burst: 2, lowMemory: false };
  vi.spyOn(machine, "effectiveRenderLimits").mockImplementation(() => limits);
  let fullSignal: AbortSignal | undefined;
  let finishFull!: () => void;
  vi.spyOn(ctx.render, "renderFullCached").mockImplementation(async (_p, _t, _c, file, opts) => {
    fullSignal = opts.signal;
    await new Promise<void>(resolve => {
      finishFull = resolve;
      opts.signal!.addEventListener("abort", () => resolve(), { once: true });
    });
    opts.stopBeforeBatch?.throwIfAborted();
    if (!opts.signal!.aborted) writeFileSync(file, "preview");
  });
  let specSignal: AbortSignal | undefined;
  vi.spyOn(ctx.render, "renderPlaybackSegment").mockImplementation(async (_p, _t, _r, _c, file, opts) => {
    specSignal = opts.signal;
    await new Promise<void>(resolve => opts.signal!.addEventListener("abort", () => resolve(), { once: true }));
    if (!opts.signal!.aborted) writeFileSync(file, "fragment");
  });

  const full = ctx.renders.request({ projectId: project.id, version, kind: "full", quality: "preview", range: null }, "cache");
  await vi.waitFor(() => expect(fullSignal).toBeDefined());
  ctx.renders.release(full.id, "cache");
  expect(fullSignal!.aborted).toBe(false);

  const spec = ctx.renders.request({ projectId: project.id, version, kind: "playback", quality: "preview", range: { start: 0, end: 4 }, speculative: true }, "guess");
  await vi.waitFor(() => expect(specSignal).toBeDefined());

  // Low memory aborts draining caches. Critical pressure also suspends guesses without losing their readers.
  limits = { concurrency: 1, burst: 0, lowMemory: true, criticalMemory: true };
  ctx.renders.onMemoryChange();
  expect(fullSignal!.aborted).toBe(true);
  expect(specSignal!.aborted).toBe(true);
  expect(lines.some(line => line.includes("reason=low_memory"))).toBe(true);
  finishFull();
  await settle();
  expect(ctx.repos.renders.get(spec.id)?.state).toBe("queued");
  ctx.renders.release(spec.id, "guess");
  expect(ctx.repos.renders.get(spec.id)?.state).toBe("cancelled");
});

it("keeps playback responsive through a flood of background requests, then resumes the original readers", async () => {
  const { ctx } = workspace;
  ctx.repos.settings.update({ render: { concurrency: 6, concurrencyChosen: true } });
  const settings = ctx.settings();
  let available = 8;
  vi.spyOn(machine, "effectiveRenderLimits").mockImplementation(() => renderLimitsForHost(settings, {
    system: "darwin", memory: 16 * 1024 ** 3, available: available * 1024 ** 3, compressorRatio: 0,
  }));
  const draw = vi.spyOn(ctx.render, "renderPlaybackSegment");
  const unfinished = new Set<AbortSignal>();
  draw.mockImplementation(async (_p, _t, _r, _cache, file, { signal }) => {
    if (unfinished.size < 4 && draw.mock.calls.length <= 4) {
      unfinished.add(signal!);
      await new Promise<void>(resolve => signal!.addEventListener("abort", () => resolve(), { once: true }));
      return;
    }
    writeFileSync(file, "fragment");
  });
  const input = (i: number) => ({
    ...section(), kind: "playback" as const, quality: "preview" as const, range: { start: i, end: i + 0.5 },
    playbackPriority: i % 2 ? "standby" as const : "next" as const,
  });
  const readers = Array.from({ length: 4 }, (_, i) => ctx.renders.request(input(i), "reader-" + i));
  await vi.waitFor(() => expect(unfinished.size).toBe(4));
  available = 0.8;
  ctx.renders.onMemoryChange();
  await settle();
  expect([...unfinished].every(signal => signal.aborted)).toBe(true);
  for (let i = 4; i < 30; i++) readers.push(ctx.renders.request(input(i), "reader-" + i));
  for (let i = 0; i < 10; i++) ctx.renders.onMemoryChange();
  expect(draw).toHaveBeenCalledTimes(4);
  expect(readers.every(r => ctx.repos.renders.get(r.id)?.state === "queued")).toBe(true);
  ctx.renders.setPlaybackPriority(readers[2]!.id, "reader-2", "playback");
  await settle();
  expect(ctx.repos.renders.get(readers[2]!.id)?.state).toBe("done");
  expect(draw).toHaveBeenCalledTimes(5);
  available = 1.8;
  ctx.renders.onMemoryChange();
  await settle();
  expect(draw).toHaveBeenCalledTimes(5);
  available = 8;
  ctx.renders.onMemoryChange();
  await settle();
  expect(readers.every(r => ctx.repos.renders.get(r.id)?.state === "done")).toBe(true);
  expect(draw).toHaveBeenCalledTimes(34);
});

/**
 * A whole-video render as the renderer runs it: as many encoders as the queue gives it, each asking the queue before
 * its next batch and telling it when that batch has ended. `encoding` holds a finish for every batch under way, and
 * `started` counts the batches each render (by its output file) has begun.
 */
function wholeVideoRenders(ctx: ScarletApp["ctx"], batches = 6) {
  const encoding = new Set<() => void>();
  const started = new Map<string, number>();
  vi.spyOn(ctx.render, "renderFullCached").mockImplementation(async (_p, _t, _c, file, opts) => {
    let left = batches;
    const encoder = async () => {
      while (left > 0 && !opts.signal!.aborted && !opts.stopBeforeBatch?.aborted) {
        left--;
        const done = await opts.beforePictureBatch?.(opts.signal!);
        try {
          if (opts.signal!.aborted || opts.stopBeforeBatch?.aborted) return;
          started.set(file, (started.get(file) ?? 0) + 1);
          await new Promise<void>(resolve => {
            const finish = () => { encoding.delete(finish); resolve(); };
            encoding.add(finish);
            opts.signal!.addEventListener("abort", finish, { once: true });
          });
        } finally {
          done?.();
        }
      }
    };
    await Promise.all(Array.from({ length: opts.concurrency ?? 1 }, encoder));
    opts.stopBeforeBatch?.throwIfAborted();
    if (!opts.signal!.aborted) writeFileSync(file, "movie");
  });
  const finishOne = () => { [...encoding][0]!(); };
  const finishAll = async () => {
    while (ctx.pending.size) {
      for (const finish of [...encoding]) finish();
      await new Promise<void>(resolve => setImmediate(resolve));
    }
  };
  return { encoding, started, finishOne, finishAll };
}
const turns = async (count = 5) => { for (let i = 0; i < count; i++) await new Promise<void>(resolve => setImmediate(resolve)); };

it.each([1, 2])("lets Play borrow the next export encoder without exceeding the chosen limit of %i", async concurrency => {
  const { ctx } = workspace;
  ctx.repos.settings.update({ render: { concurrency, concurrencyChosen: true } });
  const { encoding, finishOne, finishAll } = wholeVideoRenders(ctx, 12);
  const gate = Promise.withResolvers<void>();
  const draw = vi.spyOn(ctx.render, "renderPlaybackSegment").mockImplementation(async (_p, _t, _r, _c, file) => {
    await gate.promise;
    writeFileSync(file, "fragment");
  });
  const exported = ctx.renders.request({ ...section(), kind: "export", range: null });
  await vi.waitFor(() => expect(encoding.size).toBe(concurrency));
  const play = ctx.renders.request({ ...section(), kind: "playback", quality: "preview" }, "viewer");
  try {
    expect(draw).not.toHaveBeenCalled();
    finishOne();
    await vi.waitFor(() => expect(draw).toHaveBeenCalledOnce());
    await turns();
    expect(encoding.size).toBe(concurrency - 1);
    expect(ctx.repos.renders.get(exported.id)?.state).toBe("running");
    gate.resolve();
    await vi.waitFor(() => expect(encoding.size).toBe(concurrency));
    expect(ctx.repos.renders.get(play.id)?.state).toBe("done");
  } finally { gate.resolve(); await finishAll(); }
  expect(ctx.repos.renders.get(exported.id)?.state).toBe("done");
  expect(lines.some(line => line.includes("preempted"))).toBe(false);
});

it("uses an available automatic burst slot for Play when every encoder is exporting", async () => {
  const { ctx } = workspace;
  vi.spyOn(machine, "effectiveRenderLimits").mockReturnValue({ concurrency: 2, burst: 1, lowMemory: false });
  const { encoding, finishAll } = wholeVideoRenders(ctx, 12);
  const exported = ctx.renders.request({ ...section(), kind: "export", range: null });
  await vi.waitFor(() => expect(encoding.size).toBe(2));
  const play = ctx.renders.request({ ...section(), kind: "playback", quality: "preview" }, "viewer");
  try {
    await vi.waitFor(() => expect(ctx.repos.renders.get(play.id)?.state).toBe("done"));
    expect(encoding.size).toBe(2);
    expect(ctx.repos.renders.get(exported.id)?.state).toBe("running");
  } finally { await finishAll(); }
});

it("records memory pressure and recovery without repeating every sample", () => {
  const { renders } = workspace.ctx;
  const limits = vi.spyOn(machine, "effectiveRenderLimits").mockReturnValue({ concurrency: 1, burst: 0, lowMemory: true, criticalMemory: true });
  for (let i = 0; i < 5; i++) renders.onMemoryChange();
  limits.mockReturnValue({ concurrency: 3, burst: 1, lowMemory: false });
  renders.onMemoryChange();
  const readings = lines.filter(line => line.startsWith("[lifecycle] engine_memory "));
  expect(readings).toHaveLength(2);
  expect(readings[0]).toMatch(/phase=(critical|unknown) used_gb=\d+\.\d .*running=0 waiting=0 render_concurrency=1$/);
  expect(readings[1]).toMatch(/phase=(normal|unknown) .*render_concurrency=3$/);
});

it("protects the playhead and requeues the other live previews only once when memory becomes critical", async () => {
  const { ctx } = workspace;
  const limits = vi.spyOn(machine, "effectiveRenderLimits").mockReturnValue({ concurrency: 4, burst: 0, lowMemory: false });
  const gate = Promise.withResolvers<void>();
  const draw = vi.spyOn(ctx.render, "renderPlaybackSegment").mockImplementation(async (_p, _t, _r, _c, file) => {
    await gate.promise;
    writeFileSync(file, "play");
  });
  const preview = vi.spyOn(ctx.render, "renderRange").mockImplementation(async (_p, _t, _r, file, { signal }) => {
    if (preview.mock.calls.length <= 2) await new Promise<void>(resolve => signal!.addEventListener("abort", () => resolve(), { once: true }));
    else writeFileSync(file, "card");
  });
  const cards = [1, 5].map(start => ctx.renders.request({ ...section(), quality: "preview", range: { start, end: start + 2 } }, "open"));
  const play = ctx.renders.request({ ...section(), kind: "playback", quality: "preview" }, "viewer");
  try {
    await vi.waitFor(() => expect(preview).toHaveBeenCalledTimes(2));
    expect(draw).toHaveBeenCalledOnce();
    limits.mockReturnValue({ concurrency: 1, burst: 0, lowMemory: true, criticalMemory: true });
    for (let i = 0; i < 4; i++) { ctx.renders.onMemoryChange(); await turns(); }
    expect(ctx.renders.activeCount()).toBe(1);
    expect(draw.mock.calls[0]![5].signal!.aborted).toBe(false);
    expect(cards.map(card => ctx.repos.renders.get(card.id)?.state)).toEqual(["queued", "queued"]);
    expect(preview).toHaveBeenCalledTimes(2);
    ctx.renders.release(cards[1]!.id, "open");
  } finally { gate.resolve(); await settle(); }
  expect(ctx.repos.renders.get(play.id)?.state).toBe("done");
  expect(cards.map(card => ctx.repos.renders.get(card.id)?.state)).toEqual(["done", "cancelled"]);
  expect(preview).toHaveBeenCalledTimes(3);
});

it("lets an export start its next batch before a guess takes the encoder that came free", async () => {
  const { ctx } = workspace;
  ctx.repos.settings.update({ render: { concurrency: 2, concurrencyChosen: true } });
  const { encoding, finishOne, finishAll } = wholeVideoRenders(ctx);
  const draw = vi.spyOn(ctx.render, "renderPlaybackSegment");
  const exported = ctx.renders.request({ projectId: project.id, version, kind: "export", quality: "delivery", range: null });
  await vi.waitFor(() => expect(encoding.size).toBe(2));
  const guess = ctx.renders.request({ projectId: project.id, version, kind: "playback", quality: "preview", range: { start: 4, end: 8 }, speculative: true }, "guess");
  for (let batch = 0; batch < 4; batch++) {
    finishOne();
    await turns();
    // The editor is waiting on the export: it keeps both encoders for as long as it has batches to start.
    expect(encoding.size).toBe(2);
    expect(draw).not.toHaveBeenCalled();
  }
  await finishAll();
  expect(ctx.repos.renders.get(exported.id)?.state).toBe("done");
  expect(ctx.repos.renders.get(guess.id)?.state).toBe("done");
  expect(lines.some(line => line.includes("preempted"))).toBe(false);
});

it("stops a preview that was also being saved at the batches it has under way once nobody wants it", async () => {
  const { ctx } = workspace;
  ctx.repos.settings.update({ render: { concurrency: 2, concurrencyChosen: true } });
  const { encoding, started, finishOne, finishAll } = wholeVideoRenders(ctx, 12);
  const cache = { projectId: project.id, version, kind: "full", quality: "preview", range: null } as const;
  // Asked for as a file to keep, then watched too; the keeper lets go, and then the viewer does.
  const keeper = crypto.randomUUID();
  const first = ctx.renders.request(cache, keeper, { ticket: 3, name: "Interview.mp4" });
  await vi.waitFor(() => expect(encoding.size).toBe(2));
  expect(ctx.renders.request(cache, "player").id).toBe(first.id);
  ctx.renders.release(first.id, keeper);
  ctx.renders.release(first.id, "player");
  expect(ctx.repos.renders.get(first.id)?.state).toBe("cancelled");
  expect(lines.some(line => line.includes("winding down"))).toBe(true);
  for (let batch = 0; batch < 4; batch++) {
    if (encoding.size) finishOne();
    await turns();
  }
  // The two batches under way finished into the section cache, and it started no more.
  expect([...started.values()]).toEqual([2]);
  expect(encoding.size).toBe(0);
  await finishAll();
});

it("gives a whole-video render started while memory was short its encoders back once memory recovers", async () => {
  const { ctx } = workspace;
  ctx.repos.settings.update({ render: { concurrency: 4, concurrencyChosen: true } });
  let limits = { concurrency: 2, burst: 0, lowMemory: true };
  vi.spyOn(machine, "effectiveRenderLimits").mockImplementation(() => limits);
  const { encoding, finishAll } = wholeVideoRenders(ctx, 12);
  const exported = ctx.renders.request({ projectId: project.id, version, kind: "export", quality: "delivery", range: null });
  await vi.waitFor(() => expect(encoding.size).toBe(2));
  await turns();
  expect(encoding.size).toBe(2);
  limits = { concurrency: 4, burst: 2, lowMemory: false };
  ctx.renders.onMemoryChange();
  await vi.waitFor(() => expect(encoding.size).toBe(4));
  await finishAll();
  expect(ctx.repos.renders.get(exported.id)?.state).toBe("done");
});
