import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { resolveFfmpeg, runCapture } from "@scarlet/render";
import { ATTEMPT_HEADER, SHOW_EDGE_VERSION, TASK_HEADER, type Task } from "@scarlet/shared";
import { createProject } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken } from "../auth.js";
import { taskFailureReason } from "../telemetry/failureReason.js";
import { askAreas, editShowAreas, showArea } from "./showArea.js";
import { completeTask, createTask } from "./tasks.js";
import { claimTask } from "./taskQueue.js";
import * as machine from "./machine.js";
import type { VideoMedia } from "./pictureReading.js";
import * as pictureReading from "./pictureReading.js";
import * as pictureCuts from "./pictureCuts.js";

let directory: string, workspace: ScarletApp, projectId: string;
const recordings: Record<string, VideoMedia> = {};
beforeEach(() => {
  vi.spyOn(machine, "effectiveRenderLimits").mockReturnValue({ concurrency: 2, burst: 0, lowMemory: false });
});
afterEach(() => { vi.restoreAllMocks(); });
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "scarlet-show-area-"));
  workspace = createApp({ dataDir: directory, env: {}, log: () => {} });
  const { ctx } = workspace;
  projectId = ctx.repos.projects.insert(createProject("Areas", { width: 320, height: 180, fps: 25 })).id;
  ctx.paths.ensureProject(projectId);
  // A camera has no window in it. The screen holds a white window on gray that moves halfway through.
  const window = (x: number, when: string) => `drawbox=x=${x}:y=30:w=160:h=110:c=white:t=fill:enable='${when}'`;
  for (const [id, filter] of [["camera", "null"], ["screen", `${window(40, "lt(t,600)")},${window(120, "gte(t,600)")}`]] as const) {
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=c=gray:s=320x180:r=1:d=1200", "-vf", filter,
      "-c:v", "libx264", "-threads", "1", "-g", "5", join(ctx.paths.media(projectId), `${id}.mp4`)]);
    recordings[id] = { ...ctx.repos.projects.putMedia(projectId, { id, kind: "video", name: id, path: `${id}.mp4`, hasAudio: false, duration: 1200, fps: 1, width: 320, height: 180 }, "ready"), projectId };
  }
}, 120_000);
afterAll(async () => { await workspace?.ctx.close(); if (directory) await rm(directory, { recursive: true, force: true }); });

async function saveAnswer(media: VideoMedia, task: Task, area: number[]) {
  const { ctx } = workspace;
  const startedAt = task.startedAt ?? new Date().toISOString();
  const running = ctx.repos.tasks.put({ ...task, state: "running", startedAt });
  const response = await workspace.app.request(`/api/projects/${projectId}/media/${media.id}/show-area?wait=0`, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken(ctx)}`, "Content-Type": "application/json", [TASK_HEADER]: task.id, [ATTEMPT_HEADER]: startedAt },
    body: JSON.stringify({ set: [{ at: task.context.areaCheck!.at, area }] }),
  });
  expect(response.status).toBe(200);
  expect(completeTask(ctx, running, { state: "done" }).state).toBe("done");
}

/** Answers each look as it starts, as its run would, and counts how many were open at once. */
function answering(media: VideoMedia, area: (at: number) => number[]) {
  const { ctx } = workspace;
  const seen = new Set<string>();
  let most = 0, stopped = false;
  const looked: number[] = [];
  const loop = (async () => {
    while (!stopped) {
      const open = ctx.repos.tasks.select("project_id = ? AND kind = 'area_check' AND state = 'queued'", [projectId]).filter(t => t.context.areaCheck?.mediaId === media.id);
      most = Math.max(most, open.length);
      for (const task of open) {
        if (seen.has(task.id)) continue;
        seen.add(task.id);
        const at = task.context.areaCheck!.at;
        looked.push(at);
        await saveAnswer(media, task, area(at));
      }
      await new Promise(done => setTimeout(done, 20));
    }
  })();
  return { looked, most: () => most, stop: async () => { stopped = true; await loop; } };
}

function asker(): Task {
  return createTask(workspace.ctx, { projectId, kind: "edit", agent: "codex", instruction: "Frame the demo", createdBy: { type: "human", name: "Editor" } });
}

it("holds frame checks while decoding is paused and lets the parent continue without losing the waiting check", async () => {
  const { ctx } = workspace, media = { ...recordings.camera!, id: "check-memory" };
  ctx.repos.projects.putMedia(projectId, media, "ready");
  const host = ctx.repos.hosts.put({ id: "host_area", name: "Mac", userId: "user", platform: "darwin", online: true,
    agents: [{ id: "codex", installed: true }], lastSeenAt: new Date().toISOString() });
  const taskId = claimTask(ctx, host, asker().id)!.id;
  const memory = vi.mocked(machine.effectiveRenderLimits);
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    const ask = () => askAreas(ctx, media, { seconds: [10, 400], taskId, waitMs: 60_000 });
    const result = ask(), started = Date.now();
    await vi.advanceTimersByTimeAsync(1);
    const [check] = ctx.repos.tasks.select("kind = 'area_check' AND json_extract(json, '$.context.checksTaskId') = ?", [taskId]);
    memory.mockReturnValue({ concurrency: 1, burst: 0, lowMemory: true });
    expect(claimTask(ctx, host, check!.id)).toBeNull();
    const elapsed = result.then(() => Date.now() - started);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await elapsed).toBeLessThan(5_000);
    expect(await result).toEqual({ asked: 1, answered: 0, waiting: 1 });

    // A new ask can join the held check. A brief dip shouldn't make that ask return empty.
    const waiting = ask();
    await vi.advanceTimersByTimeAsync(500);
    memory.mockReturnValue({ concurrency: 2, burst: 0, lowMemory: false });
    const resumed = claimTask(ctx, host, check!.id)!;
    expect(resumed.context.areaCheck).toEqual({ mediaId: media.id, at: 10 });
    await saveAnswer(media, resumed, [0, 0, 1, 1]);
    await vi.advanceTimersByTimeAsync(500);
    expect(await waiting).toEqual({ asked: 0, answered: 1, waiting: 0 });
  } finally { vi.useRealTimers(); }
});

it("answers an unset or single whole picture without scanning, then measures a cropped window", async () => {
  const { ctx } = workspace;
  const media = { ...recordings.screen!, id: "changing", duration: 1199.73 };
  ctx.repos.projects.putMedia(projectId, media, "ready");
  const edges = join(ctx.paths.waveforms(projectId), `${media.id}.show-edges.v${SHOW_EDGE_VERSION}.bin`);
  const read = (waitMs = 0) => showArea(ctx, media, { waitMs });
  expect(await read()).toMatchObject({ done: true, areas: [], unset: [[0, media.duration]] });
  await editShowAreas(ctx, media, { set: [{ at: 100, area: [0, 0, 1, 1] }] });
  expect(await read()).toMatchObject({ done: true, areas: [{ noLine: [], holds: [[0, media.duration]] }], unset: [] });
  expect(existsSync(edges)).toBe(false);

  await editShowAreas(ctx, media, { set: [{ at: 800, area: [0.375, 30 / 180, 0.875, 140 / 180] }] });
  const mixed = await read(60_000);
  expect(mixed.done).toBe(true);
  expect(existsSync(edges)).toBe(true);
  expect(mixed.areas[0]!.holds[0]![0]).toBe(0);
  expect(mixed.areas[1]!.holds.at(-1)![1]).toBe(media.duration);
  await editShowAreas(ctx, media, { remove: [100, 800] });
  expect(await read()).toMatchObject({ done: true, areas: [], unset: [[0, media.duration]] });
}, 90_000);

it("looks at one frame of a recording with no area before the rest, and stops once the whole picture may show", async () => {
  const { ctx } = workspace, camera = recordings.camera!;
  const seconds = [100, 400, 700, 1000];
  expect(await showArea(ctx, camera, { waitMs: 60_000 })).toMatchObject({ done: true, areas: [], unset: [[0, 1200]] });
  const answers = answering(camera, () => [0, 0, 1, 1]);
  try {
    const task = asker();
    expect(await askAreas(ctx, camera, { seconds, taskId: task.id, waitMs: 20_000 })).toEqual({ asked: 1, answered: 1, waiting: 0 });
    expect(answers.looked).toEqual([100]);
    const state = await showArea(ctx, camera, { waitMs: 5000 });
    expect(state.unset).toEqual([]);
    expect(state.areas[0]).not.toHaveProperty("checkedBy");
    // The whole picture holds whatever the picture does, so its changes are never read for it.
    expect(existsSync(join(ctx.paths.waveforms(projectId), "camera.picture-cuts.json"))).toBe(false);
    // Asked again, a second look is taken; after two that agree, no more are.
    expect((await askAreas(ctx, camera, { seconds: [700], taskId: task.id, waitMs: 20_000, again: true })).asked).toBe(1);
    expect((await askAreas(ctx, camera, { seconds: [1000], taskId: task.id, waitMs: 20_000, again: true })).asked).toBe(0);
    expect(answers.looked).toEqual([100, 700]);
  } finally { await answers.stop(); }
}, 60_000);

it.each(["empty", "cancelled", "failed", "old area", "other writer", "wrong frame"])("does not count a check with no matching save (%s)", async reason => {
  const { ctx } = workspace;
  const media = { ...recordings.camera!, id: `check-${reason.replace(" ", "-")}` };
  ctx.repos.projects.putMedia(projectId, media, "ready");
  const existing = { set: [{ at: 10, area: [0, 0, 1, 1] }] };
  if (reason === "old area") await editShowAreas(ctx, media, existing);
  const taskId = asker().id;
  const checks = () => ctx.repos.tasks.select("project_id = ? AND kind = 'area_check'", [projectId])
    .filter(t => t.context.checksTaskId === taskId);
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    const result = askAreas(ctx, media, { seconds: reason === "old area" ? [10] : [10, 500], taskId, waitMs: 2000, again: reason === "old area" });
    await vi.advanceTimersByTimeAsync(1);
    const startedAt = new Date().toISOString();
    const check = ctx.repos.tasks.put({ ...checks()[0]!, state: "running", startedAt });
    if (reason === "other writer") await editShowAreas(ctx, media, existing);
    if (reason === "wrong frame") {
      await expect(editShowAreas(ctx, media, { set: [{ ...existing.set[0]!, at: 30 }] }, { taskId: check.id, startedAt })).rejects.toThrow(/10 s/);
      expect((await showArea(ctx, media, { waitMs: 0 })).areas).toEqual([]);
    }
    if (reason === "cancelled" || reason === "failed") ctx.repos.tasks.put({ ...check, state: reason });
    else {
      const missing = completeTask(ctx, check, { state: "done" });
      expect(missing).toMatchObject({ state: "failed", error: expect.stringContaining("without saving") });
      expect(taskFailureReason(missing)).toBe("check_incomplete");
    }
    await vi.advanceTimersByTimeAsync(2100);
    expect(await result).toEqual({ asked: 1, answered: 0, waiting: 0 });
    expect(checks()).toHaveLength(1);
  } finally { vi.useRealTimers(); }
});

it("lets a check correct a wrong save while keeping every other frame intact", async () => {
  const { ctx } = workspace;
  const media = { ...recordings.camera!, id: "check-correct" };
  ctx.repos.projects.putMedia(projectId, media, "ready");
  const at = 12.34, startedAt = new Date().toISOString();
  const check = createTask(ctx, { projectId, kind: "area_check", agent: "codex", instruction: "Check a frame",
    context: { areaCheck: { mediaId: media.id, at } }, createdBy: asker().createdBy });
  const running = ctx.repos.tasks.put({ ...check, state: "running", startedAt });
  const attempt = { taskId: check.id, startedAt }, box = { at, area: [0, 0, 1, 1] };
  await editShowAreas(ctx, media, { set: [{ ...box, at: 50 }] });
  await expect(editShowAreas(ctx, recordings.screen!, { set: [box] }, attempt)).rejects.toThrow(/12.34 s/);
  await expect(editShowAreas(ctx, media, { set: [box], remove: [50] }, attempt)).rejects.toThrow(/12.34 s/);
  await expect(editShowAreas(ctx, media, { set: [box, { ...box, at: 11 }] }, attempt)).rejects.toThrow(/12.34 s/);
  expect((await showArea(ctx, media, { waitMs: 0 })).areas.map(a => a.at)).toEqual([50]);
  await saveAnswer(media, running, box.area);
  expect((await showArea(ctx, media, { waitMs: 0 })).areas.map(a => a.at)).toEqual([at, 50]);
});

it("keeps a check near the end of a recording inside the last playable fraction of a second", async () => {
  const { ctx } = workspace;
  const media = { ...recordings.camera!, id: "check-last", duration: 2.999 };
  ctx.repos.projects.putMedia(projectId, media, "ready");
  const answers = answering(media, () => [0, 0, 1, 1]);
  try {
    expect(await askAreas(ctx, media, { seconds: [2.998], taskId: asker().id, waitMs: 3000 })).toEqual({ asked: 1, answered: 1, waiting: 0 });
    expect(answers.looked).toEqual([2.99]);
  } finally { await answers.stop(); }
});

it.each(["missing", "crash", "twice", "stopped", "superseded", "saved", "quota", "expired"])("recovers the first unanswered picture check at most once (%s)", async reason => {
  const { ctx } = workspace, media = { ...recordings.camera!, id: `recover-${reason}` };
  ctx.repos.projects.putMedia(projectId, media, "ready");
  const task = ctx.repos.tasks.put({ ...asker(), state: "running", startedAt: new Date().toISOString() });
  const checks = () => ctx.repos.tasks.select("kind = 'area_check' AND json_extract(json, '$.context.checksTaskId') = ?", [task.id], "rowid");
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    const result = askAreas(ctx, media, { seconds: [10, 400], taskId: task.id, waitMs: 60_000 });
    await vi.advanceTimersByTimeAsync(100);
    const first = ctx.repos.tasks.put({ ...checks()[0]!, state: "running", startedAt: new Date().toISOString() });
    if (reason === "stopped") ctx.repos.tasks.put({ ...task, state: "cancelled" });
    if (reason === "superseded") ctx.repos.tasks.put({ ...task, startedAt: new Date().toISOString() });
    if (reason === "saved") await editShowAreas(ctx, media, { set: [{ at: 10, area: [0, 0, 1, 1] }] });
    if (reason === "expired") await vi.advanceTimersByTimeAsync(60_000);
    completeTask(ctx, first, reason === "quota" ? { state: "failed", error: "rate limited" }
      : reason === "crash" ? { state: "failed", error: "worker exited with code 1" } : { state: "done" });
    await vi.advanceTimersByTimeAsync(600);
    if (["missing", "crash", "twice"].includes(reason)) {
      expect(checks()).toHaveLength(2);
      const second = checks()[1]!;
      expect(second.context.areaCheck).toEqual(first.context.areaCheck);
      if (reason === "twice") completeTask(ctx, second, { state: "done" });
      else await saveAnswer(media, second, [0, 0, 1, 1]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await result).toEqual({ asked: 2, answered: reason === "twice" ? 0 : 1, waiting: 0 });
      expect(checks()).toHaveLength(2);
    } else {
      expect((await result).asked).toBe(1);
      expect(checks()).toHaveLength(1);
    }
  } finally { vi.useRealTimers(); }
});

it("goes on to the other stretches of a recording whose first look found a window", async () => {
  const { ctx } = workspace, screen = recordings.screen!;
  const answers = answering(screen, at => at < 600 ? [0.125, 30 / 180, 0.625, 140 / 180] : [0.375, 30 / 180, 0.875, 140 / 180]);
  try {
    const result = await askAreas(ctx, screen, { seconds: [100, 400, 700, 1000], taskId: asker().id, waitMs: 20_000 });
    expect(result.waiting).toBe(0);
    // The first window's area holds until it moves, so 400 needs no look; the stretch after the move does.
    expect(answers.looked[0]).toBe(100);
    expect(answers.looked).not.toContain(400);
    expect(answers.looked).toContain(700);
    const state = await showArea(ctx, screen, { waitMs: 5000 });
    expect(state.unset).toEqual([]);
    expect(state.areas.map(a => a.holds.length)).toEqual(state.areas.map(() => 1));
  } finally { await answers.stop(); }
}, 60_000);

it.each([[20_000, 2], [8_000, 1]])("uses the time left in a %i ms ask for the first crop's edges", async (waitMs, asked) => {
  const { ctx } = workspace;
  const media = { ...recordings.screen!, id: `slow-${waitMs}` };
  ctx.repos.projects.putMedia(projectId, media, "ready");
  const scanning = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const frames = vi.spyOn(pictureReading, "withFrames").mockImplementation(async (_ctx, _media, _file, name, size, keep) => {
    if (name === "show-edges") { scanning.resolve(); await resume.promise; }
    // No lines hold the first crop on the next frame. That stretch needs another look.
    const blank = Buffer.alloc(size.width * size.height * 3);
    keep(0, blank);
    keep(5, blank);
    return [];
  });
  const changes = vi.spyOn(pictureCuts, "pictureChanges").mockResolvedValue({ read: [], at: [] });
  const queued = () => ctx.repos.tasks.select("project_id = ? AND kind = 'area_check' AND state = 'queued'", [projectId])
    .filter(t => t.context.areaCheck?.mediaId === media.id);
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    const result = askAreas(ctx, media, { seconds: [0, 700], taskId: asker().id, waitMs });
    await vi.advanceTimersByTimeAsync(4000);
    const first = queued()[0]!;
    // Save directly to control when the first edge scan begins.
    const startedAt = new Date().toISOString();
    const running = ctx.repos.tasks.put({ ...first, state: "running", startedAt });
    await editShowAreas(ctx, media, { set: [{ at: 0, area: [0.1, 0.1, 0.9, 0.9] }] }, { taskId: first.id, startedAt });
    completeTask(ctx, running, { state: "done" });
    await vi.advanceTimersByTimeAsync(500);
    await scanning.promise;
    await vi.advanceTimersByTimeAsync(6000);
    resume.resolve();
    await showArea(ctx, media, { waitMs: 20_000 });
    await vi.advanceTimersByTimeAsync(waitMs);
    expect(await result).toEqual({ asked, answered: 1, waiting: asked - 1 });
    // Only the required edge scan gets the longer wait. Optional picture changes stay bounded.
    expect(changes.mock.calls[0]![3]).toBeLessThanOrEqual(Math.min(5000, waitMs - 4000));
  } finally {
    resume.resolve();
    vi.useRealTimers();
    frames.mockRestore();
    changes.mockRestore();
    for (const task of queued()) ctx.repos.tasks.put({ ...task, state: "cancelled", finishedAt: new Date().toISOString() });
  }
});

it("starts no look when the asking model can't see images, says so, and still asks for one that can", async () => {
  const { ctx } = workspace, screen = recordings.screen!;
  const queued = () => ctx.repos.tasks.select("project_id = ? AND kind = 'area_check' AND state = 'queued'", [projectId])
    .filter(t => t.context.areaCheck?.mediaId === screen.id);
  await showArea(ctx, screen, { waitMs: 60_000 });
  try {
    for (const { agent, model } of [{ agent: "ollama", model: "qwen3:30b" }, { agent: "openrouter", model: "x-ai/grok-4" }] as const) {
      const task = createTask(ctx, { projectId, kind: "edit", agent, model, instruction: "Frame the demo", createdBy: { type: "human", name: "Editor" } });
      expect(await askAreas(ctx, screen, { seconds: [200], taskId: task.id, waitMs: 500, again: true })).toEqual({ asked: 0, answered: 0, waiting: 0, cannotLook: true });
      expect(queued()).toEqual([]);
    }
    const vision = createTask(ctx, { projectId, kind: "edit", agent: "openrouter", model: "anthropic/claude-sonnet-4", instruction: "Frame the demo", createdBy: { type: "human", name: "Editor" } });
    const result = await askAreas(ctx, screen, { seconds: [200], taskId: vision.id, waitMs: 500, again: true });
    expect(result.asked).toBeGreaterThanOrEqual(1);
    expect(queued()).toEqual([expect.objectContaining({ agent: "openrouter", model: "anthropic/claude-sonnet-4" })]);
  } finally {
    for (const task of queued()) ctx.repos.tasks.put({ ...task, state: "cancelled", finishedAt: new Date().toISOString() });
  }
}, 60_000);
