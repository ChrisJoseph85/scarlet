import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { probeMedia, probeToAssetFields } from "@scarlet/render";
import type { EditAudioResult, WatchClipResult } from "@scarlet/shared";
import { createProject, emptyTimeline, makeMediaClip, timelineFromKeepRanges, type MediaAsset, type Project } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken, localUser } from "../auth.js";
import { ffmpeg } from "../render/ffmpeg.js";
import { approveChange, proposeChange } from "../services/changes.js";
import * as previews from "../services/previewPictures.js";
import * as machine from "../services/machine.js";
import { storeVersion } from "../services/timeline.js";
import { pictureLane } from "../services/pictureWork.js";
import { editorFirst } from "../services/editorFirst.js";

let directory: string;
let workspace: ScarletApp;
let project: Project;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "scarlet-watch-clip-test-"));
  workspace = createApp({ dataDir: directory, skillsSeedDir: join(directory, "empty-seed"), env: {}, log: () => {} });
  workspace.ctx.speakers.beside = false;
  workspace.ctx.repos.settings.update({ transcription: { provider: "none" } });
  project = workspace.ctx.repos.projects.insert(createProject("Watching"));
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (!workspace.ctx.shutdown.aborted) await workspace.ctx.close();
  rmSync(directory, { recursive: true, force: true });
});

function api(method: string, path: string, body?: unknown) {
  return workspace.app.request("/api" + path, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: { Authorization: "Bearer " + accessToken(workspace.ctx), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
  });
}

/** Asks for a clip until it is made, as the watch tool does. */
async function clipOf(body: object): Promise<Extract<WatchClipResult, { state: "ready" }>> {
  for (let i = 0; i < 120; i++) {
    const res = await api("POST", `/projects/${project.id}/watch-clip?wait=5`, body);
    expect(res.status, await res.clone().text()).toBe(200);
    const clip = await res.json() as WatchClipResult;
    if (clip.state === "ready") return clip;
    await new Promise(r => setTimeout(r, 250));
  }
  throw new Error("The clip was never made.");
}

async function twoPieces() {
  const src = join(directory, "camera.mp4");
  await ffmpeg(["-y", "-f", "lavfi", "-i", "testsrc2=s=640x360:r=24:d=8", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=8",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-g", "24", "-c:a", "aac", "-shortest", src]);
  const imported = await api("POST", `/projects/${project.id}/media/import`, { path: src });
  expect(imported.status).toBe(201);
  const { media } = await imported.json() as { media: MediaAsset };
  // The edit: the recording's 1–3 s, then its 5–7 s, picture and sound.
  const piece = (track: string, id: string, at: number, from: number) =>
    ({ op: "addClip", trackId: track, clip: { id, kind: "media", mediaId: media.id, timelineIn: at, sourceIn: from, sourceOut: from + 2 } }) as const;
  const { change } = proposeChange(workspace.ctx, localUser(workspace.ctx), project.id, { intent: "requested", description: "Two pieces",
    ops: [piece("v1", "v-a", 0, 1), piece("v1", "v-b", 2, 5), piece("a1", "a-a", 0, 1), piece("a1", "a-b", 2, 5)] });
  if (change.state !== "approved") approveChange(workspace.ctx, localUser(workspace.ctx), change, {});
  expect(workspace.ctx.repos.projects.get(project.id)!.head).toBeTruthy();

  return media;
}

it("returns the requested edited sound right to both edges, without rendering a picture", async () => {
  await twoPieces();
  const { ctx } = workspace;
  const request = async (from: number, to: number) => {
    const response = await api("POST", `/projects/${project.id}/edit-audio`, { from, to });
    expect(response.status).toBe(200);
    return await response.json() as EditAudioResult;
  };
  // The first range crosses the cut. Rounding either end to its nearest frame would lose sound.
  for (const [from, to] of [[1.029, 2.011], [0, 4]] as const) {
    const pending = await request(from, to);
    if (pending.state !== "preparing") throw new Error("Expected a new audition");
    while (ctx.pending.size) await Promise.allSettled([...ctx.pending]);
    const result = await request(from, to);
    if (result.state !== "ready") throw new Error("Expected the mixed sound");
    expect(result).toMatchObject({ from, to, version: ctx.repos.projects.get(project.id)!.head });
    const pcm = Buffer.from(result.wav, "base64").subarray(44);
    expect(pcm.length).toBe(2 * Math.round((to - from) * 16000));
    expect(pcm.subarray(0, 160).some(byte => byte !== 0)).toBe(true);
    expect(pcm.subarray(-160).some(byte => byte !== 0)).toBe(true);
    const render = ctx.repos.renders.get(pending.renderIds[0]!)!;
    expect(render.audioOnly).toBe(true);
    const file = join(ctx.paths.renders(project.id), render.path!);
    expect((await probeMedia(file)).hasVideo).toBe(false);
  }
});

it("watches a finished source checkpoint with the original sound and falls back outside its range", async () => {
  const { ctx } = workspace;
  ctx.paths.ensureProject(project.id);
  const root = ctx.paths.media(project.id), file = join(root, "camera.mp4");
  // The original is black with sound. Only the second video-only checkpoint is published, marked white.
  await ffmpeg(["-f", "lavfi", "-i", "color=black:s=640x360:r=30000/1001:d=40",
    "-f", "lavfi", "-i", "sine=duration=40", "-c:v", "libx264", "-c:a", "aac", file]);
  const probe = await probeMedia(file);
  const media: MediaAsset = { id: "camera", kind: "video", name: "Camera", path: "camera.mp4",
    ...probeToAssetFields(probe), previewClock: probe.previewClock };
  ctx.repos.projects.putMedia(project.id, media, "ready");
  const { local } = await previews.previewIdentity(root, media);
  const dir = join(previews.sourceCheckpointDir(ctx.paths.proxies(project.id), local, ""), "libx264-360");
  mkdirSync(dir, { recursive: true });
  await ffmpeg(["-f", "lavfi", "-i", "color=white:s=640x360:r=30000/1001:d=5", "-c:v", "libx264", join(dir, "1.mp4")]);
  const watch = async (from: number) => {
    const clip = await clipOf({ mediaId: media.id, from, to: from + 1 });
    const out = join(directory, `watch-${from}.mp4`);
    writeFileSync(out, Buffer.from(clip.mp4, "base64"));
    expect(await probeMedia(out)).toMatchObject({ hasAudio: true, videoFrameCount: 5 });
    const pixel = await ffmpeg(["-i", out, "-frames:v", "1", "-vf", "crop=16:16,scale=1:1", "-pix_fmt", "gray", "-f", "rawvideo", "-"]);
    return pixel[0]!;
  };
  expect(await watch(31)).toBeGreaterThan(240);
  expect(await watch(29.5)).toBeLessThan(10);
  // This checkpoint is shorter than it should be and cannot supply the last half second.
  expect(await watch(34.5)).toBeLessThan(10);
  // The final copy can finish and remove the checkpoints between lookup and decode.
  vi.spyOn(previews, "previewCopyByTime").mockResolvedValueOnce({ file: join(dir, "gone.mp4"), start: 30 });
  expect(await watch(32)).toBeLessThan(10);
});

it("makes a watch clip of the edit from its playback sections until the recordings have preview copies, then from the copies", async () => {
  const media = await twoPieces();
  // The copy may finish while the first request is polling. Both stretches share
  // one minute-long piece, so observe its priority from the very first request.
  const draw = workspace.ctx.render.renderRange;
  const priorities: boolean[] = [];
  vi.spyOn(workspace.ctx.render, "renderRange").mockImplementation((...args) => {
    if (args[4]?.pictureSource) priorities.push(editorFirst.current()?.() ?? false);
    return draw(...args);
  });
  const first = await clipOf({ from: 0, to: 4 });
  expect(first).toMatchObject({ clock: "edit", from: 0, to: 4, sound: true });
  const file = join(directory, "first.mp4");
  writeFileSync(file, Buffer.from(first.mp4, "base64"));
  expect(await probeMedia(file)).toMatchObject({ height: 360, hasAudio: true });

  // Once the recording's preview copy is made, a stretch is drawn from it in one pass, at no more than 360 high.
  await api("POST", `/media/${media.id}/playback-cache`, {});
  for (let i = 0; i < 120; i++) {
    const cache = await (await api("GET", `/media/${media.id}/playback-cache`)).json() as { state?: string; status?: { state: string } };
    if ((cache.status?.state ?? cache.state) === "ready") break;
    await new Promise(r => setTimeout(r, 250));
  }
  const renders = workspace.ctx.repos.renders.select("project_id = ?", [project.id]).length;
  const second = await clipOf({ from: 1, to: 3.5 });
  expect(priorities).toEqual([true]);
  // Drawn by the watch copy, not by another playback render.
  expect(workspace.ctx.repos.renders.select("project_id = ?", [project.id])).toHaveLength(renders);
  expect(second).toMatchObject({ clock: "edit", from: 1, to: 3.5 });
  writeFileSync(file, Buffer.from(second.mp4, "base64"));
  const meta = await probeMedia(file);
  expect(meta.height).toBeLessThanOrEqual(360);
  expect(meta.duration).toBeCloseTo(2.5, 0);
}, 60_000);

it("refreshes source and edited watch clips, including reusable pieces, after changing track or relinking", async () => {
  const { ctx } = workspace;
  vi.spyOn(machine, "effectiveRenderLimits").mockReturnValue({ concurrency: 2, burst: 0, lowMemory: false });
  ctx.paths.ensureProject(project.id);
  const recording = async (name: string, frequency: number) => {
    const path = join(directory, name);
    await ffmpeg(["-f", "lavfi", "-i", "color=red:s=320x180:r=24:d=3",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=3",
      "-f", "lavfi", "-i", `sine=frequency=${frequency}:duration=3`,
      "-map", "0:v", "-map", "1:a", "-map", "2:a", "-c:v", "libx264", "-c:a", "aac", path]);
    return path;
  };
  const source: MediaAsset = { id: "camera", kind: "video", name: "Camera", storage: "linked", path: await recording("original.mp4", 880),
    width: 320, height: 180, duration: 3, fps: 24, hasAudio: true, audioStreams: [{ index: 0 }, { index: 1 }] };
  ctx.repos.projects.putMedia(project.id, source, "ready");
  const { version } = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, source.id, [{ start: 0, end: 3 }]), { parent: null });
  // Use the source as the picture copy to exercise the minute-long piece cache on every call.
  vi.spyOn(previews, "previewCopyByTime").mockImplementation(async (_root, media) => ({ file: media.path, start: 0 }));
  const frequencies = async () => {
    const result: number[] = [];
    for (const what of [{ mediaId: source.id }, { version }]) {
      const clip = await clipOf({ ...what, from: 0, to: 1.5 });
      const file = join(directory, "watched.mp4");
      writeFileSync(file, Buffer.from(clip.mp4, "base64"));
      const pcm = await ffmpeg(["-ss", "0.25", "-i", file, "-t", "1", "-vn", "-ac", "1", "-ar", "16000", "-f", "s16le", "-"]);
      let crossings = 0;
      for (let i = 2; i < pcm.length; i += 2) if (pcm.readInt16LE(i - 2) < 0 && pcm.readInt16LE(i) >= 0) crossings++;
      result.push(crossings);
    }
    return result;
  };
  const check = async (expected: number) => {
    for (const frequency of await frequencies()) expect(Math.abs(frequency - expected)).toBeLessThan(12);
  };
  await check(440);
  expect((await api("PUT", `/media/${source.id}/audio-track`, { audioTrack: 1 })).status).toBe(200);
  await check(880);
  ctx.repos.projects.putMedia(project.id, { ...source, path: await recording("replacement.mp4", 1200), audioTrack: 1 }, "ready");
  await check(1200);
}, 60_000);

it("defers new source and edited watches on a full drive, then lets the same requests run", async () => {
  const { id: mediaId } = await twoPieces();
  const { ctx } = workspace;
  const disk = vi.spyOn(ctx.renders, "canStartCache").mockReturnValue(false);
  const lane = vi.spyOn(pictureLane(ctx), "run");
  const request = vi.spyOn(ctx.renders, "request");
  const render = vi.spyOn(ctx.render, "renderRange");
  const ask = (body: object) => api("POST", `/projects/${project.id}/watch-clip?wait=0`, body);
  for (const target of [{ mediaId }, {}]) {
    expect(await (await ask({ ...target, from: 0, to: 1 })).json()).toEqual({ state: "preparing", renderIds: [] });
  }
  expect(lane).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
  expect(render).not.toHaveBeenCalled();
  disk.mockRestore();
  expect(await clipOf({ mediaId, from: 0, to: 1 })).toMatchObject({ clock: "source" });
  expect(await clipOf({ from: 0, to: 1 })).toMatchObject({ clock: "edit" });
});

it("ends repeated watch polling when memory stays low and allows the same clips after recovery", async () => {
  const { id: mediaId } = await twoPieces();
  const memory = vi.spyOn(machine, "effectiveRenderLimits").mockReturnValue({ concurrency: 1, burst: 0, lowMemory: true });
  const lane = vi.spyOn(pictureLane(workspace.ctx), "run");
  const clips = [{ mediaId, from: 0, to: 1 }, { from: 0, to: 1 }];
  await Promise.all(clips.map(async body => {
    const res = await api("POST", `/projects/${project.id}/watch-clip?wait=20`, body);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: { code: "low_memory", message: expect.stringMatching(/memory/i) } });
  }));
  expect(lane).not.toHaveBeenCalled();
  memory.mockRestore();
  for (const body of clips) expect(await clipOf(body)).toMatchObject({ state: "ready" });
});

it("rechecks available memory when a queued watch reaches its turn and permits a retry", async () => {
  const { id: mediaId } = await twoPieces();
  const lane = pictureLane(workspace.ctx);
  let release!: () => void;
  const busy = new Promise<void>(done => { release = done; });
  const held = Array.from({ length: lane.slots }, () => lane.run(() => busy));
  const ask = () => api("POST", `/projects/${project.id}/watch-clip?wait=5`, { mediaId, from: 0, to: 1 });
  const probe = vi.spyOn(previews, "previewCopyByTime");
  const pending = ask();
  try {
    await vi.waitFor(() => expect(lane.queued).toBe(1));
    const memory = vi.spyOn(machine, "effectiveRenderLimits").mockReturnValue({ concurrency: 1, burst: 0, lowMemory: true });
    release();
    expect((await (await pending).json() as WatchClipResult).state).toBe("preparing");
    expect(lane.queued).toBe(0);
    expect(probe).not.toHaveBeenCalled();
    memory.mockRestore();
    expect((await (await ask()).json() as WatchClipResult).state).toBe("ready");
  } finally {
    release();
    await Promise.all(held);
  }
});

it("interrupts active inspection renders at critical pressure and retries without stale pieces", async () => {
  const { ctx } = workspace;
  ctx.paths.ensureProject(project.id);
  ctx.repos.projects.putMedia(project.id, { id: "still", kind: "image", path: "still.png", name: "still" }, "ready");
  const timeline = timelineFromKeepRanges(project.id, "still", [{ start: 0, end: 480 }]);
  const { version } = storeVersion(ctx, project.id, timeline, { parent: null });
  const draw = vi.spyOn(ctx.render, "renderRange").mockImplementation(async (_, __, ___, ____, opts) => {
    opts.signal!.throwIfAborted();
    await new Promise<void>((_, reject) => opts.signal!.addEventListener("abort", () => reject(Error("stopped")), { once: true }));
  });
  const limits = vi.spyOn(machine, "effectiveRenderLimits").mockReturnValue({ concurrency: 3, burst: 0, lowMemory: false });
  const ask = () => api("POST", `/projects/${project.id}/watch-clip?wait=5`, { version, from: 0, to: 240 });
  const pending = ask();
  await vi.waitFor(() => expect(draw).toHaveBeenCalledTimes(3));
  limits.mockReturnValue({ concurrency: 1, burst: 0, lowMemory: true, criticalMemory: true });
  ctx.renders.onMemoryChange();
  expect(draw.mock.calls.every(call => call[4].signal?.aborted)).toBe(true);
  expect(await (await pending).json()).toEqual({ state: "preparing", renderIds: [] });
  expect(draw).toHaveBeenCalledTimes(3);
  limits.mockReturnValue({ concurrency: 3, burst: 0, lowMemory: false });
  ctx.renders.onMemoryChange();
  const retry = ask();
  await vi.waitFor(() => expect(draw).toHaveBeenCalledTimes(6));
  expect(draw.mock.calls.slice(3).every(call => !call[4].signal?.aborted)).toBe(true);
  limits.mockReturnValue({ concurrency: 1, burst: 0, lowMemory: true, criticalMemory: true });
  ctx.renders.onMemoryChange();
  expect(await (await retry).json()).toEqual({ state: "preparing", renderIds: [] });
});

it("bounds simultaneous source probes for a many-clip watch and skips queued probes under pressure", async () => {
  const { ctx } = workspace;
  const timeline = emptyTimeline(project.id);
  const { slots } = pictureLane(ctx);
  const count = slots + 3;
  for (let i = 0; i < count; i++) {
    const id = `video${i}`;
    ctx.repos.projects.putMedia(project.id, { id, kind: "video", path: id, name: id, duration: 1 }, "ready");
    timeline.tracks[0]!.clips.push(makeMediaClip(id, 0, 1, i));
  }
  const { version } = storeVersion(ctx, project.id, timeline, { parent: null });
  let release!: () => void;
  const busy = new Promise<void>(done => { release = done; });
  const probe = vi.spyOn(previews, "previewCopyByTime").mockImplementation(async () => { await busy; return undefined; });
  const limits = vi.spyOn(machine, "effectiveRenderLimits").mockReturnValue({ concurrency: 3, burst: 0, lowMemory: false });
  const pending = api("POST", `/projects/${project.id}/watch-clip?wait=0`, { version, from: 0, to: count });
  try {
    await vi.waitFor(() => expect(probe.mock.calls.length).toBeGreaterThanOrEqual(slots));
    expect(probe).toHaveBeenCalledTimes(slots);
  } finally {
    limits.mockReturnValue({ concurrency: 2, burst: 0, lowMemory: true });
    release();
    await pending;
  }
  expect(await (await pending).json()).toEqual({ state: "preparing", renderIds: [] });
  expect(probe).toHaveBeenCalledTimes(slots);
});
