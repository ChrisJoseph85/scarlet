import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { encodeWaveformCache, readMediaMeta, resolveFfmpeg, runCapture } from "@scarlet/render";
import { createProject, timelineFromKeepRanges, type Project } from "@scarlet/timeline";
import { ATTEMPT_HEADER, ScarletClient, TASK_HEADER } from "@scarlet/shared";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken } from "../auth.js";
import { ffmpeg, FfmpegError } from "../render/ffmpeg.js";
import { WhisperCppProvider } from "../transcribe/whispercpp.js";
import { OpenAIProvider } from "../transcribe/openai.js";
import { transcribeForDialogue } from "../services/transcription.js";
import { previewIdentity } from "../services/previewPictures.js";
import { emissionStorePaths } from "../services/recordingAudio.js";
import { savedSpeakerTurns } from "../services/recordingSpeakers.js";
import { sourcePreviews } from "../services/sourcePreviews.js";
import * as diskSpace from "../services/diskSpace.js";
import { createTask, saveTask } from "../services/tasks.js";
import { editorFirst } from "../services/editorFirst.js";
import { FrameCache, pictureLane } from "../services/pictureWork.js";
import * as machine from "../services/machine.js";
import { ingestMedia, recoverIngest } from "../services/ingest.js";
import { buildHandoff } from "../services/handoff.js";
import { storageProjects } from "../services/storage.js";
import { sweepLeftovers } from "../services/leftovers.js";
import { removeTrashed } from "../services/trash.js";
import { storeVersion } from "../services/timeline.js";

let directory: string;
let workspace: ScarletApp;
let project: Project;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "scarlet-media-routes-test-"));
  workspace = createApp({ dataDir: directory, skillsSeedDir: join(directory, "empty-seed"), env: {}, log: () => {} });
  // Whether speaker analysis runs beside the audio lane depends on the machine's cores. Tests run as a small one does.
  workspace.ctx.speakers.beside = false;
  workspace.ctx.env.openaiKey = "unused-fixture";
  workspace.ctx.repos.settings.update({ transcription: { provider: "openai" } });
  project = workspace.ctx.repos.projects.insert(createProject("Test"));
});
afterEach(async () => {
  if (!workspace.ctx.shutdown.aborted) await workspace.ctx.close();
  rmSync(directory, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function api(method: string, path: string, body?: unknown) {
  return workspace.app.request("/api" + path, { method, body: JSON.stringify(body),
    headers: { Authorization: `Bearer ${accessToken(workspace.ctx)}`, ...(body !== undefined && { "Content-Type": "application/json" }) } });
}
const settle = async () => { while (workspace.ctx.pending.size) await Promise.allSettled([...workspace.ctx.pending]); };

it("removes an interrupted multipart upload if space runs low without a declared length", async () => {
  const { app, ctx } = workspace;
  const check = vi.spyOn(diskSpace, "assertDiskSpace").mockResolvedValueOnce(undefined).mockRejectedValueOnce(diskSpace.outOfDiskError());
  const probe = vi.spyOn(ctx.render, "probeMedia").mockResolvedValue({ kind: "image", duration: 0, hasAudio: false });
  const send = (bytes: number) => {
    const body = new FormData();
    body.set("file", new Blob([new Uint8Array(bytes)]), "frame.png");
    return app.request(`/api/projects/${project.id}/media`, { method: "POST", body, headers: { Authorization: "Bearer " + accessToken(ctx) } });
  };
  expect((await send(8 * 1024 ** 2 + 1)).status).toBe(507);
  expect(check).toHaveBeenCalledTimes(2);
  expect(probe).not.toHaveBeenCalled();
  expect(readdirSync(ctx.paths.media(project.id))).toEqual([]);
  expect((await send(16)).status).toBe(201);
});

it("includes only a running transcription's current resource hold in media status", async () => {
  const { app, ctx } = workspace;
  ctx.repos.projects.putMedia(project.id, { id: "voice", kind: "audio", name: "Voice", path: "voice.wav", duration: 3 }, "ready");
  const task = createTask(ctx, { projectId: project.id, kind: "transcribe", agent: "api", instruction: "Transcribe Voice", state: "running",
    context: { mediaId: "voice" }, createdBy: { type: "scarlet", name: "Scarlet" } });
  const client = new ScarletClient({ baseUrl: "https://engine.invalid", token: accessToken(ctx), fetch: (url, init) => app.request(String(url), init) });
  const status = async () => (await client.mediaStatus(project.id, ["voice"], true, ctx.shutdown)).transcriptions?.voice;
  const progress = { stage: "queued", fraction: 0, blockedBy: "memory" } as const;
  saveTask(ctx, { ...task, progress });
  expect(await status()).toEqual({ id: task.id, state: "running", progress });
  saveTask(ctx, { ...task, progress: { stage: "transcribing", fraction: .2 } });
  expect(await status()).toEqual({ id: task.id, state: "running" });
  saveTask(ctx, { ...task, state: "cancelled", progress });
  expect(await status()).toEqual({ id: task.id, state: "cancelled" });
});

it("serves the same resampled peaks for synchronization, including full-precision legacy samples", async () => {
  const { app, ctx } = workspace;
  ctx.paths.ensureProject(project.id);
  ctx.repos.projects.putMedia(project.id, { id: "track", name: "Track", path: "track.wav", kind: "audio", duration: 3 }, "ready");
  const peaks = [0.1, 0.12345678912345, 0.75];
  writeFileSync(join(ctx.paths.waveforms(project.id), "track.json"), JSON.stringify({ duration: 3, pointsPerSecond: 1, peaks }));
  const client = new ScarletClient({ baseUrl: "https://engine.invalid", token: accessToken(ctx),
    fetch: (url, init) => app.request(String(url), init) }).forProject(project.id);
  const wave = await client.waveform("track", 0, 3, 6, true);
  expect(wave.peaks).toEqual(peaks.flatMap(p => [p, p]));
  expect(await client.waveformPeaks("track", 0, 3, 6)).toEqual({ peaks: wave.peaks });
});

it.each(["prepare", "dialogue"])("continues saved recognition when a resumed edit requests %s with caching still paused", async entry => {
  const id = "voice";
  const media = workspace.ctx.repos.projects.putMedia(project.id, { id, name: "Voice", path: "voice.wav", kind: "audio", duration: 1200 }, "ready");
  const prepare = () => api("POST", `/projects/${project.id}/media/${id}/prepare`, { kind: "transcript" });
  const first = { id: "segment", text: "bonjour", start: 10, end: 11, words: [] };
  const offsets: number[] = [];
  vi.spyOn(OpenAIProvider.prototype, "transcribe").mockImplementation(async ({ checkpoint, signal }) => {
    offsets.push(checkpoint!.through);
    if (offsets.length > 1) return checkpoint!.result;
    checkpoint!.save(600, { language: "fr", segments: [first] }, 0.5);
    return new Promise((_, reject) => signal!.addEventListener("abort", () => reject(signal!.reason), { once: true }));
  });
  expect((await prepare()).status).toBe(202);
  await vi.waitFor(() => expect(offsets).toEqual([0]));
  await api("PATCH", `/projects/${project.id}`, { mediaPaused: true });
  await settle();
  await workspace.ctx.close();
  workspace = createApp({ dataDir: directory, env: { OPENAI_API_KEY: "unused-fixture" }, log: () => {} });
  // An early prepare while idle is still held. It may transfer ownership but must retain the saved chunk.
  expect((await prepare()).status).toBe(202);
  await settle();
  expect(offsets).toEqual([0]);
  createTask(workspace.ctx, { projectId: project.id, kind: "edit", agent: "api", instruction: "Read the dialogue", state: "running",
    createdBy: { type: "scarlet", name: "Scarlet" } });
  if (entry === "dialogue") expect(transcribeForDialogue(workspace.ctx, project.id, media)?.state).toBe("running");
  else expect((await prepare()).status).toBe(202);
  await settle();
  expect(offsets).toEqual([0, 600]);
  const savedId = workspace.ctx.repos.projects.getMedia(id)!.transcriptId!;
  expect(workspace.ctx.repos.transcripts.get(savedId)?.segments).toEqual([first]);
});

it.each(["Media Retry", "new settings"])("leaves a crashed local transcript for %s instead of repeatedly starting it on reads", async recovery => {
  const { ctx } = workspace;
  ctx.whisperCli = "whisper-cli";
  ctx.repos.settings.update({ transcription: { provider: "whispercpp", localModel: "whispercpp" } });
  const media = ctx.repos.projects.putMedia(project.id, { id: "voice", name: "Voice", path: "voice.wav", kind: "audio", duration: 60 }, "ready");
  const prepare = () => api("POST", `/projects/${project.id}/media/voice/prepare`, { kind: "transcript" });
  const read = vi.spyOn(WhisperCppProvider.prototype, "transcribe")
    .mockRejectedValueOnce(new FfmpegError("whisper-cli exited with code null", [], "worker killed"))
    .mockResolvedValue({ language: "fr", segments: [] });
  expect((await prepare()).status).toBe(202);
  await settle();
  expect(ctx.repos.tasks.count("kind = 'transcribe' AND state = 'failed'")).toBe(1);
  for (let i = 0; i < 3; i++) {
    const held = await prepare();
    expect(held.status).toBe(409);
    expect((await held.json()).error.message).toMatch(/Retry.*Media/);
    expect(transcribeForDialogue(ctx, project.id, media)).toBeNull();
  }
  expect(read).toHaveBeenCalledTimes(1);
  expect(ctx.repos.tasks.count("kind = 'transcribe'")).toBe(1);
  if (recovery === "Media Retry") {
    expect((await api("POST", "/media/voice/transcribe", {})).status).toBe(202);
  } else {
    // A changed policy can return to the same provider and preset.
    ctx.repos.settings.update({ transcription: { provider: "openai" } });
    ctx.repos.settings.update({ transcription: { provider: "whispercpp" } });
    expect((await prepare()).status).toBe(202);
  }
  await settle();
  expect(read).toHaveBeenCalledTimes(2);
  expect(await (await prepare()).json()).toEqual({ state: "ready" });
});

it("allows automatic preparation after an unreadable recording becomes available", async () => {
  const { ctx } = workspace;
  ctx.whisperCli = "whisper-cli";
  ctx.repos.settings.update({ transcription: { provider: "whispercpp" } });
  const media = ctx.repos.projects.putMedia(project.id, { id: "voice", name: "Voice", path: "voice.wav", kind: "audio", duration: 60 }, "ready");
  const read = vi.spyOn(WhisperCppProvider.prototype, "transcribe")
    .mockRejectedValueOnce(new FfmpegError("whisper-cli exited with code 11", [], "failed to read audio file"))
    .mockResolvedValue({ language: "fr", segments: [] });
  expect(transcribeForDialogue(ctx, project.id, media)?.state).toBe("running");
  await settle();
  expect(transcribeForDialogue(ctx, project.id, media)?.state).toBe("running");
  await settle();
  expect(read).toHaveBeenCalledTimes(2);
  expect(ctx.repos.projects.getMedia(media.id)?.transcriptId).toBeTruthy();
});

it("keeps an interrupted local recording off the cloud when automatic preparation finds it", async () => {
  const { ctx } = workspace;
  const media = ctx.repos.projects.putMedia(project.id, { id: "voice", name: "Voice", path: "voice.wav", kind: "audio" }, "ready");
  const last = createTask(ctx, { projectId: project.id, kind: "transcribe", agent: "api", instruction: "Transcribe Voice", state: "running",
    context: { mediaId: media.id, transcribedWith: "whispercpp" }, createdBy: { type: "scarlet", name: "Scarlet" } });
  saveTask(ctx, { ...last, state: "failed", interrupted: true });
  const upload = vi.spyOn(OpenAIProvider.prototype, "transcribe").mockResolvedValue({ segments: [] });
  const response = await api("POST", `/projects/${project.id}/media/${media.id}/prepare`, { kind: "transcript" });
  expect(response.status).toBe(409);
  expect(transcribeForDialogue(ctx, project.id, media)).toBeNull();
  expect(upload).not.toHaveBeenCalled();
  expect(ctx.repos.tasks.count("kind = 'transcribe'")).toBe(1);
});

it.each(["waveform", "json"])("keeps a v3 .%s cache available offline and upgrades it when the recording returns", async ext => {
  const { ctx } = workspace;
  ctx.paths.ensureProject(project.id);
  ctx.repos.projects.putMedia(project.id, { id: "mic", kind: "audio", path: "mic.wav", name: "Microphone", duration: 1 }, "ready");
  const old = { duration: 1, pointsPerSecond: 1, peaks: [0.75], rms: [0.5] };
  writeFileSync(join(ctx.paths.waveforms(project.id), "mic.v3." + ext), ext === "json" ? JSON.stringify(old)
    : encodeWaveformCache({ ...old, peaks: Float32Array.from(old.peaks), rms: Float32Array.from(old.rms) }));
  const read = (cachedOnly: boolean) => api("GET", "/media/mic/waveform?points=1&cachedOnly=" + (cachedOnly ? "1" : "0"));
  const decode = vi.spyOn(ctx.render, "extractWaveformFull").mockResolvedValue({
    duration: 1, pointsPerSecond: 1, peaks: Float32Array.of(0.25), rms: Float32Array.of(0.125),
  });
  for (const cachedOnly of [true, false]) expect((await (await read(cachedOnly)).json()).peaks).toEqual([0.75]);
  expect(decode).not.toHaveBeenCalled();
  writeFileSync(join(ctx.paths.media(project.id), "mic.wav"), "fixture");
  expect((await read(true)).status).toBe(404);
  expect((await (await read(false)).json()).peaks).toEqual([0.25]);
  expect((await (await read(true)).json()).peaks).toEqual([0.25]);
  expect(decode).toHaveBeenCalledOnce();
});

it("refuses to transcribe while the project's media processing is paused, and starts once it resumes", async () => {
  const { ctx } = workspace;
  const cloud = vi.spyOn(OpenAIProvider.prototype, "transcribe").mockResolvedValue({ segments: [] });
  ctx.repos.projects.putMedia(project.id, { id: "voice", name: "Voice", path: "voice.wav", kind: "audio", duration: 60 }, "ready");
  await api("PATCH", `/projects/${project.id}`, { mediaPaused: true });
  const refused = await api("POST", "/media/voice/transcribe", {});
  expect(refused.status).toBe(409);
  expect((await refused.json()).error).toEqual({ code: "media_paused", message: "Resume caching to transcribe this recording." });
  // No run was started only to be stopped: nothing fails, and nothing is left to retry.
  await settle();
  expect(ctx.repos.tasks.count()).toBe(0);
  expect(cloud).not.toHaveBeenCalled();

  await api("PATCH", `/projects/${project.id}`, { mediaPaused: false });
  expect((await api("POST", "/media/voice/transcribe", {})).status).toBe(202);
  await settle();
  expect(cloud).toHaveBeenCalledTimes(1);
  expect(ctx.repos.projects.getMedia("voice")?.transcriptId).toBeTruthy();
  await api("PATCH", `/projects/${project.id}`, { mediaPaused: true });
  const prepared = await api("POST", `/projects/${project.id}/media/voice/prepare`, { kind: "transcript" });
  expect(await prepared.json()).toEqual({ state: "ready" });
  expect(cloud).toHaveBeenCalledTimes(1);
});

it("refuses a manual transcription if another engine pauses caching before the task is claimed", async () => {
  const { ctx } = workspace;
  const peer = createApp({ dataDir: directory, skillsSeedDir: join(directory, "empty-seed"), env: {}, log: () => {} });
  try {
    const cloud = vi.spyOn(OpenAIProvider.prototype, "transcribe").mockResolvedValue({ segments: [] });
    ctx.repos.projects.putMedia(project.id, { id: "voice", name: "Voice", path: "voice.wav", kind: "audio", duration: 60 }, "ready");
    const policy = ctx.repos.settings.transcriptionPolicy();
    vi.spyOn(ctx.repos.settings, "transcriptionPolicy").mockImplementationOnce(() => {
      peer.ctx.repos.projects.update(project.id, { mediaPaused: true });
      return policy;
    });
    const refused = await api("POST", "/media/voice/transcribe", {});
    expect(refused.status).toBe(409);
    expect((await refused.json()).error.code).toBe("media_paused");
    expect(ctx.repos.tasks.count()).toBe(0);
    expect(cloud).not.toHaveBeenCalled();
  } finally { await peer.ctx.close(); }
});

it("refuses to transcribe a file with no audio track, as preparing its transcript does", async () => {
  const { ctx } = workspace;
  const cloud = vi.spyOn(OpenAIProvider.prototype, "transcribe").mockResolvedValue({ segments: [] });
  ctx.repos.projects.putMedia(project.id, { id: "silent", name: "Screen capture", path: "silent.mov", kind: "video", duration: 60, hasAudio: false }, "ready");
  ctx.repos.projects.putMedia(project.id, { id: "still", name: "Logo", path: "logo.png", kind: "image" }, "ready");
  const noAudio = (name: string) => ({ error: { code: "no_audio", message: `${name} has no audio track.` } });
  for (const [id, name] of [["silent", "Screen capture"], ["still", "Logo"]] as const) {
    const refused = await api("POST", `/media/${id}/transcribe`, {});
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual(noAudio(name));
    const prepared = await api("POST", `/projects/${project.id}/media/${id}/prepare`, { kind: "transcript" });
    expect(await prepared.json()).toEqual(noAudio(name));
  }
  await settle();
  expect(ctx.repos.tasks.count()).toBe(0);
  expect(cloud).not.toHaveBeenCalled();
});

it("answers 404 for a frame, loudness or speech of a recording whose file is gone, without an engine error", async () => {
  const { ctx } = workspace;
  const lines: string[] = [];
  ctx.log = line => lines.push(line);
  // The project still lists the recording, but its file was moved or deleted outside Scarlet.
  ctx.paths.ensureProject(project.id);
  ctx.repos.projects.putMedia(project.id, { id: "gone", name: "Interview", path: "gone.mp4", kind: "video", duration: 60, hasAudio: true, fps: 30, width: 1920, height: 1080 }, "ready");
  writeFileSync(join(ctx.paths.waveforms(project.id), "gone.json"), JSON.stringify({ duration: 60, pointsPerSecond: 1, peaks: Array(60).fill(0.5) }));
  const missing = { error: { code: "not_found", message: "source file not found" } };
  for (const path of ["/media/gone/frame?t=1", `/projects/${project.id}/media/gone/loudness`, "/media/gone/waveform?cachedOnly=1&from=0&to=10&speechActivity=1"]) {
    const res = await api("GET", path);
    expect([path, res.status, await res.json()]).toEqual([path, 404, missing]);
  }
  expect(lines.filter(line => line.startsWith("[error]"))).toEqual([]);
});

it("shows the last frame for a time past the end of a video, not an engine error", async () => {
  const { ctx } = workspace;
  const lines: string[] = [];
  ctx.log = line => lines.push(line);
  ctx.paths.ensureProject(project.id);
  await ffmpeg(["-f", "lavfi", "-i", "color=red:size=160x90:rate=25:duration=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-y", join(ctx.paths.media(project.id), "clip.mp4")]);
  ctx.repos.projects.putMedia(project.id, { id: "clip", name: "Clip", path: "clip.mp4", kind: "video", duration: 1, fps: 25, width: 160, height: 90, hasAudio: false }, "ready");
  for (const t of [99, 1]) {
    const res = await api("GET", `/media/clip/frame?t=${t}&w=160`);
    expect([t, res.status, res.headers.get("Content-Type")]).toEqual([t, 200, "image/jpeg"]);
  }
  const pngRes = await api("GET", `/media/clip/frame?t=0.5&w=source&format=png`);
  expect([pngRes.status, pngRes.headers.get("Content-Type")]).toEqual([200, "image/png"]);
  const pngBytes = Buffer.from(await pngRes.arrayBuffer());
  expect(pngBytes.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  expect([pngBytes.readUInt32BE(16), pngBytes.readUInt32BE(20)]).toEqual([160, 90]);
  expect(readMediaMeta(pngBytes)).toEqual({ mediaId: "clip", t: 0.5 });
  expect(lines.filter(line => line.startsWith("[error]"))).toEqual([]);
});

it("uses a verified QuickTime index for raw review pictures and rechecks a replaced file", async () => {
  const { ctx } = workspace;
  ctx.paths.ensureProject(project.id);
  const file = join(ctx.paths.media(project.id), "clip.mov");
  const write = (rate: number) => ffmpeg(["-f", "lavfi", "-i", `testsrc2=size=160x90:rate=${rate}:duration=1`,
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-y", file]);
  await write(25);
  const meta = await ctx.render.probeMedia(file);
  ctx.repos.projects.putMedia(project.id, { id: "clip", name: "Clip", path: "clip.mov", ...meta }, "ready");
  const decode = vi.spyOn(ctx.render, "extractFrame");
  expect((await api("POST", `/projects/${project.id}/media/import-frame`, { path: file })).status).toBe(200);
  expect(decode.mock.calls.at(-1)?.[2]?.indexedMp4).toBe(true);
  expect((await api("GET", "/media/clip/frame?t=0.2&w=160")).status).toBe(200);
  expect(decode.mock.calls.at(-1)?.[2]?.indexedMp4).toBe(true);
  await write(30);
  expect((await api("GET", "/media/clip/frame?t=0.4&w=160")).status).toBe(200);
  expect(decode.mock.calls.at(-1)?.[2]?.indexedMp4).toBe(false);
});

it("pauses background pictures, including the extra GPU slot, and keeps a turn for the monitor", async () => {
  const { ctx, app } = workspace;
  const limits = vi.spyOn(machine, "effectiveRenderLimits").mockReturnValue({ lowMemory: true, burst: 0, concurrency: 2 });
  const lane = pictureLane(ctx), cache = new FrameCache();
  const started: string[] = [];
  const hold = Promise.withResolvers<void>();
  const away = new AbortController();
  const read = (key: string, priority: "monitor" | "timeline" | true) =>
    cache.get(ctx, project.id, key, priority, ctx.shutdown, async (_, actual) => {
      started.push(key + "/" + actual);
      if (key === "scrub") await hold.promise;
      return Buffer.from(key);
    });
  const timeline = read("same", "timeline");
  const scrub = read("scrub", true);
  const gpu = lane.run(async () => started.push("gpu"), { gpu: true });
  const cancelled = lane.run(async () => started.push("obsolete"), { priority: "background", signal: away.signal });
  const monitor = read("same", "monitor");
  try {
    expect(started).toEqual(["scrub/true"]);
    expect((await app.request("/health")).status).toBe(200);
    away.abort();
    await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
    hold.resolve();
    await Promise.all([scrub, monitor, timeline]);
    expect(started).toEqual(["scrub/true", "same/monitor"]);
    expect(lane.queued).toBe(1);
  } finally {
    hold.resolve();
    limits.mockReturnValue({ lowMemory: false, burst: 1, concurrency: 3 });
    ctx.renders.onMemoryChange();
    await Promise.allSettled([gpu, scrub, monitor, timeline, cancelled]);
  }
  expect(started).toEqual(["scrub/true", "same/monitor", "gpu"]);
  expect(lane.queued).toBe(0);
});

it("stops a running frame at critical pressure and retries it only for readers still waiting", async () => {
  const { ctx } = workspace;
  const limits = vi.spyOn(machine, "effectiveRenderLimits").mockReturnValue({ lowMemory: false, burst: 1, concurrency: 3 });
  const cache = new FrameCache(), lane = pictureLane(ctx);
  const away = new AbortController();
  const decode = vi.fn(async (signal: AbortSignal) => {
    if (decode.mock.calls.length <= 2) await new Promise<void>((_, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    return Buffer.from("frame");
  });
  const first = cache.get(ctx, project.id, "wanted", "timeline", ctx.shutdown, decode);
  const second = cache.get(ctx, project.id, "left", "timeline", away.signal, decode);
  expect(decode).toHaveBeenCalledTimes(2);
  limits.mockReturnValue({ lowMemory: true, criticalMemory: true, concurrency: 1, burst: 0 });
  ctx.renders.onMemoryChange();
  try {
    expect(decode.mock.calls.every(([signal]) => signal.aborted)).toBe(true);
    await vi.waitFor(() => expect(lane.queued).toBe(2));
    away.abort();
    await expect(second).rejects.toMatchObject({ name: "AbortError" });
    limits.mockReturnValue({ lowMemory: true, burst: 0, concurrency: 2 });
    ctx.renders.onMemoryChange();
    expect(lane.queued).toBe(1);
    expect(decode).toHaveBeenCalledTimes(2);
    await expect(lane.run(async () => "live", { priority: "monitor" })).resolves.toBe("live");
  } finally {
    limits.mockReturnValue({ lowMemory: false, burst: 1, concurrency: 3 });
    ctx.renders.onMemoryChange();
  }
  expect((await first).toString()).toBe("frame");
  expect(decode).toHaveBeenCalledTimes(3);
  expect(lane.queued).toBe(0);
});

it("bounds ordinary thumbnail waits, preserves cache hits and resumes import pictures after recovery", async () => {
  await settle();
  const { ctx } = workspace;
  const limits = vi.spyOn(machine, "effectiveRenderLimits").mockReturnValue({ lowMemory: false, burst: 1, concurrency: 3 });
  const lane = pictureLane(ctx);
  const path = join(directory, "new.mp4");
  writeFileSync(path, "fixture");
  const probe = vi.spyOn(ctx.render, "probeMedia").mockResolvedValue({ kind: "video", duration: 4, hasAudio: false });
  const decode = vi.spyOn(ctx.render, "extractFrame").mockResolvedValue(Buffer.from("picture"));
  const cache = new FrameCache();
  const read = (key: string) => cache.get(ctx, project.id, key, false, ctx.shutdown, async () => Buffer.from(key));
  await read("already here");
  limits.mockReturnValue({ lowMemory: true, burst: 0, concurrency: 2 });
  ctx.renders.onMemoryChange();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    expect((await read("already here")).toString()).toBe("already here");
    const waiting = Promise.allSettled(Array.from({ length: 6 }, (_, i) => read(String(i))));
    expect(lane.queued).toBe(6);
    await vi.advanceTimersByTimeAsync(3_000);
    for (const result of await waiting) expect(result).toMatchObject({ status: "rejected", reason: { status: 503, code: "low_memory" } });
    expect(lane.queued).toBe(0);
    // Review cards also use timeline priority. Only the first two stills can wait indefinitely.
    const cards = Array.from({ length: 8 }, (_, i) => cache.get(ctx, project.id, String(i), "timeline", ctx.shutdown, async () => Buffer.from("ok")));
    const excess = Promise.allSettled(cards.slice(2));
    await vi.advanceTimersByTimeAsync(3_000);
    expect(lane.queued).toBe(2);
    for (const result of await excess) expect(result).toMatchObject({ status: "rejected", reason: { status: 503 } });
    limits.mockReturnValue({ lowMemory: false, burst: 1, concurrency: 3 });
    ctx.renders.onMemoryChange();
    expect((await Promise.all(cards.slice(0, 2))).map(b => b.toString())).toEqual(["ok", "ok"]);
    limits.mockReturnValue({ lowMemory: true, burst: 0, concurrency: 2 });
    ctx.renders.onMemoryChange();
  } finally { vi.useRealTimers(); }
  const picture = api("POST", `/projects/${project.id}/media/import-frame`, { path });
  await vi.waitFor(() => expect(lane.queued).toBe(1));
  expect(probe).not.toHaveBeenCalled();
  expect(decode).not.toHaveBeenCalled();
  limits.mockReturnValue({ lowMemory: false, burst: 1, concurrency: 3 });
  ctx.renders.onMemoryChange();
  expect(await (await picture).text()).toBe("picture");
  expect(decode).toHaveBeenCalledOnce();
});

it("lets a scrub take over a queued timeline thumbnail before any background decoder finishes", async () => {
  const { ctx } = workspace;
  ctx.paths.ensureProject(project.id);
  writeFileSync(join(ctx.paths.media(project.id), "clip.mp4"), "fixture");
  ctx.repos.projects.putMedia(project.id, { id: "clip", name: "Clip", path: "clip.mp4", kind: "video",
    duration: 1, fps: 25, width: 160, height: 90, hasAudio: false, color: { read: 2 } }, "ready");
  const decode = vi.spyOn(ctx.render, "extractFrame").mockResolvedValue(Buffer.from("shared"));
  const lane = pictureLane(ctx);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const busy = Array.from({ length: lane.slots }, () => lane.run(() => held));
  try {
    const thumbnail = api("GET", "/media/clip/frame?t=0.4&w=160&priority=timeline");
    await vi.waitFor(() => expect(lane.queued).toBe(1));
    const scrub = api("GET", "/media/clip/frame?t=0.4&w=160&priority=interactive");
    await vi.waitFor(() => expect(decode).toHaveBeenCalledOnce());
    for (const response of await Promise.all([thumbnail, scrub])) expect(await response.text()).toBe("shared");
    expect(lane.queued).toBe(0);
  } finally {
    release();
    await Promise.all(busy);
  }
});

it("puts the monitor ahead of hovers and returns a shared frame to the timeline when its hover leaves", async () => {
  const { ctx } = workspace;
  await settle(); // The first Mac memory reading opens the background slots.
  const lane = pictureLane(ctx), cache = new FrameCache();
  let release!: () => void, releaseEditor!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const editor = new Promise<void>(resolve => { releaseEditor = resolve; });
  const busy = Array.from({ length: lane.slots }, () => lane.run(() => held));
  const active = lane.run(() => editor, { priority: true });
  const order: string[] = [];
  const read = (key: string, priority: true | "monitor" | "timeline", signal = new AbortController().signal) =>
    cache.get(ctx, project.id, key, priority, signal, async (_, actual) => {
      order.push(key + "/" + actual);
      return Buffer.from(key);
    });
  try {
    const thumbnail = read("shared", "timeline");
    const away = new AbortController();
    const obsolete = read("shared", true, away.signal);
    const hover = read("hover", true);
    const monitor = read("monitor", "monitor");
    expect(lane.queued).toBe(3);
    away.abort();
    await expect(obsolete).rejects.toMatchObject({ name: "AbortError" });
    releaseEditor();
    await Promise.all([active, monitor, hover]);
    expect(order).toEqual(["monitor/monitor", "hover/true"]);
    release();
    await thumbnail;
    expect(order.at(-1)).toBe("shared/timeline");
  } finally {
    releaseEditor();
    release();
    await Promise.all([...busy, active]);
  }
});

it("has background work yield while the editor looks at a source's frames, not while the agent does", async () => {
  const { ctx } = workspace;
  ctx.paths.ensureProject(project.id);
  await ffmpeg(["-f", "lavfi", "-i", "color=red:size=160x90:rate=25:duration=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-y", join(ctx.paths.media(project.id), "clip.mp4")]);
  ctx.repos.projects.putMedia(project.id, { id: "clip", name: "Clip", path: "clip.mp4", kind: "video", duration: 1, fps: 25, width: 160, height: 90, hasAudio: false }, "ready");
  const touch = vi.spyOn(editorFirst, "touch");
  expect((await api("GET", "/media/clip/frame?t=0.5&w=160")).status).toBe(200);
  expect((await api("GET", "/media/clip/frame?t=0.4&w=160&priority=timeline")).status).toBe(200);
  expect(touch).not.toHaveBeenCalled();
  expect((await api("GET", "/media/clip/frame?t=0.3&w=160&priority=interactive")).status).toBe(200);
  expect(touch).toHaveBeenCalledTimes(1);
});

it("shows a still's picture at any time in its clip, whatever its file is called", async () => {
  // A JPEG saved as .jfif is imported under that name: it is a still by what it holds, not by how it is spelled.
  const source = join(directory, "Chart.jfif");
  await ffmpeg(["-f", "lavfi", "-i", "color=red:size=160x90", "-frames:v", "1", "-f", "image2", "-c:v", "mjpeg", "-y", source]);
  const added = await api("POST", `/projects/${project.id}/media/import`, { path: source });
  expect(added.status).toBe(201);
  const { media } = await added.json() as { media: { id: string; kind: string; path: string } };
  expect([media.kind, media.path.endsWith(".jfif")]).toEqual(["image", true]);
  await settle();
  for (const t of [0, 1.5, 6]) {
    const res = await api("GET", `/media/${media.id}/frame?t=${t}&w=160`);
    expect([t, res.status, res.headers.get("Content-Type")]).toEqual([t, 200, "image/jpeg"]);
  }
});

it("says why a file can't be read without the path of Scarlet's library, and logs the path", async () => {
  const { ctx } = workspace;
  const lines: string[] = [];
  ctx.log = line => lines.push(line);
  const source = join(directory, "Broken interview.mp4");
  writeFileSync(source, "not a video at all");
  const res = await api("POST", `/projects/${project.id}/media/import`, { path: source });
  const { error } = await res.json() as { error: { code: string; message: string } };
  expect([res.status, error.code]).toEqual([400, "probe_failed"]);
  expect(error.message).toMatch(/^ffprobe could not read the file: [\s\S]*Invalid data found/);
  expect(error.message).toContain("Broken interview.mp4");
  for (const folder of [ctx.paths.media(project.id), realpathSync.native(directory), directory]) expect(error.message).not.toContain(folder);
  expect(error.message).not.toMatch(/[\\/]ffprobe(\.exe)? exited/);
  expect(lines.some(line => line.includes("probe_failed") && (line.includes(ctx.paths.media(project.id)) || line.includes(realpathSync.native(source))))).toBe(true);
});

it("imports a WebM recording that leaves its length out with its real length", async () => {
  const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "testsrc=size=160x120:rate=25:duration=3.2",
    "-f", "lavfi", "-i", "sine=duration=3.2", "-c:v", "libvpx", "-c:a", "libopus", "-f", "webm", "pipe:1"]);
  const source = join(directory, "Screen recording.webm");
  writeFileSync(source, stdout);
  const res = await api("POST", `/projects/${project.id}/media/import`, { path: source });
  expect(res.status).toBe(201);
  const { media } = await res.json() as { media: { id: string; duration?: number } };
  expect(media.duration).toBeCloseTo(3.2, 1);
  await settle();
  expect(workspace.ctx.repos.projects.getMedia(media.id)?.duration).toBeCloseTo(3.2, 1);
});

it("saves which input is the editor's voice only once the recording shows two isolated inputs and their mix", async () => {
  const { ctx } = workspace;
  ctx.paths.ensureProject(project.id);
  const media = ctx.paths.media(project.id);
  const tone = (hz: number, when: string) => `0.3*sin(2*PI*${hz}*t)*(${when})`;
  // The host speaks for the first second, the guest for the second, and both in the third. The mix is the middle stream.
  const host = tone(440, "lt(t\\,1)+gte(t\\,2)"), guest = tone(880, "gte(t\\,1)");
  const source = (expr: string) => ["-f", "lavfi", "-i", `aevalsrc=${expr}:d=3:s=8000`];
  await ffmpeg([...source(host), ...source(`${host}+${guest}`), ...source(guest), "-map", "0:a", "-map", "1:a", "-map", "2:a", "-c:a", "pcm_s16le", "-y", join(media, "podcast.mka")]);
  await ffmpeg([...source(host), "-c:a", "pcm_s16le", "-y", join(media, "single.wav")]);
  ctx.repos.projects.putMedia(project.id, { id: "podcast", name: "Podcast", path: "podcast.mka", kind: "audio", duration: 3 }, "ready");
  ctx.repos.projects.putMedia(project.id, { id: "single", name: "Single", path: "single.wav", kind: "audio", duration: 3 }, "ready");
  ctx.repos.projects.putMedia(project.id, { id: "gone", name: "Gone", path: "gone.mka", kind: "audio", duration: 3 }, "ready");
  const published: string[] = [];
  ctx.bus.on("ws", event => { if (event.type === "media.updated") published.push(event.media.id); });
  const choose = async (id: string, roles: object, from = 0, to = 3) => {
    const res = await api("PUT", `/media/${id}/voice-roles`, { roles, from, to });
    const body = await res.json();
    return [res.status, body.error?.code ?? body.media.voiceRoles];
  };
  // The reference has to be a stretch of this recording, a minute at most.
  expect(await choose("podcast", { me: 1, other: 3 }, 2, 2)).toEqual([400, "voice_reference"]);
  expect(await choose("podcast", { me: 1, other: 3 }, 0, 3.5)).toEqual([400, "voice_reference"]);
  ctx.repos.projects.putMedia(project.id, { id: "long", name: "Long", path: "podcast.mka", kind: "audio", duration: 600 }, "ready");
  expect(await choose("long", { me: 1, other: 3 }, 0, 61)).toEqual([400, "voice_reference"]);
  expect(await choose("podcast", { me: 2, other: 2 })).toEqual([400, "validation_error"]);
  expect(await choose("gone", { me: 1, other: 3 })).toEqual([404, "not_found"]);
  expect(await choose("single", { me: 1, other: 3 })).toEqual([400, "voice_inputs"]);
  // The second stream is the mix, so it can be nobody's voice. Nor does a stretch where only one of them speaks show which is which.
  expect(await choose("podcast", { me: 2, other: 3 })).toEqual([400, "voice_inputs"]);
  expect(await choose("podcast", { me: 1, other: 3 }, 1.2, 1.8)).toEqual([400, "voice_inputs"]);
  expect(ctx.repos.projects.getMedia("podcast")?.voiceRoles).toBeUndefined();
  expect(published).toEqual([]);

  expect(await choose("podcast", { me: 3, other: 1 })).toEqual([200, { me: 3, other: 1 }]);
  expect(ctx.repos.projects.getMedia("podcast")).toMatchObject({ voiceRoles: { me: 3, other: 1 }, status: "ready" });
  expect(published).toEqual(["podcast"]);

  // Pausing background media work must not break an explicit user save of voice roles.
  await api("PATCH", `/projects/${project.id}`, { mediaPaused: true });
  expect(await choose("podcast", { me: 1, other: 3 })).toEqual([200, { me: 1, other: 3 }]);
  expect(ctx.repos.projects.getMedia("podcast")).toMatchObject({ voiceRoles: { me: 1, other: 3 }, status: "ready" });
});

it("shows the first frame of a file that is still being imported, and only of a file given by its full path", async () => {
  const { ctx } = workspace;
  const clip = join(directory, "incoming.mp4");
  await ffmpeg(["-f", "lavfi", "-i", "color=red:size=320x180:rate=30:duration=0.5", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-y", clip]);
  const frame = (path: unknown, id = project.id) => api("POST", `/projects/${id}/media/import-frame`, { path });
  const shown = await frame(clip);
  expect([shown.status, shown.headers.get("Content-Type"), shown.headers.get("Cache-Control")]).toEqual([200, "image/jpeg", "no-store"]);
  const jpeg = Buffer.from(await shown.arrayBuffer());
  expect(jpeg.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
  // Nothing is added to the project by looking.
  expect(ctx.repos.projects.listMedia(project.id)).toEqual([]);

  const missing = { error: { code: "not_found", message: "source file not found" } };
  for (const path of [join(directory, "nothing.mp4"), "incoming.mp4", directory]) {
    const res = await frame(path);
    expect([path, res.status, await res.json()]).toEqual([path, 404, missing]);
  }
  expect((await frame(42)).status).toBe(400);
  expect((await frame(clip, "prj_gone")).status).toBe(404);
});

it("protects used, busy and non-video files even with a confirmed library deletion", async () => {
  const { ctx } = workspace;
  ctx.paths.ensureProject(project.id);
  const dir = ctx.paths.media(project.id);
  const remove = (id: string, name = id + ".mov") => api("DELETE", `/projects/${project.id}/library-videos/${id}`, { name, storage: "library" });
  for (const id of ["placed", "caching", "preparing", "audio", "generated", "renamed", "race"]) {
    writeFileSync(join(dir, id + ".mov"), id);
    ctx.repos.projects.putMedia(project.id, { id, name: id + ".mov", path: id + ".mov", kind: id === "audio" ? "audio" : "video",
      ...(id === "generated" && { provenance: { by: "scarlet" as const } }) }, id === "preparing" ? "ingesting" : "ready");
  }
  storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "placed", [{ start: 0, end: 4 }]), { parent: null });
  ctx.db.prepare("INSERT INTO source_cache_requests (media_id, worker_pid) VALUES (?, ?)").run("caching", process.pid);
  for (const id of ["placed", "caching", "preparing", "audio", "generated"]) expect((await remove(id)).status).toBe(409);
  expect((await remove("renamed", "Old name.mov")).status).toBe(409);
  const filesOf = sourcePreviews.filesOf.bind(sourcePreviews);
  vi.spyOn(sourcePreviews, "filesOf").mockImplementationOnce(async (...args) => {
    storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "race", [{ start: 0, end: 4 }]), { parent: null });
    return filesOf(...args);
  });
  expect((await remove("race")).status).toBe(409);
  expect(ctx.repos.projects.listMedia(project.id)).toHaveLength(7);
  expect(readdirSync(dir)).toHaveLength(7);
  expect(ctx.repos.activity.count("type = 'media.removed'")).toBe(0);
});

it("restores the video on a failed deletion and never follows a library folder link", async () => {
  const { ctx } = workspace;
  ctx.paths.ensureProject(project.id);
  const dir = ctx.paths.media(project.id);
  const file = join(dir, "med_video.mov");
  writeFileSync(file, "footage");
  ctx.repos.projects.putMedia(project.id, { id: "med_video", name: "Video.mov", path: "med_video.mov", kind: "video" }, "ready");
  const remove = () => api("DELETE", `/projects/${project.id}/library-videos/med_video`, { name: "Video.mov", storage: "library" });
  vi.spyOn(ctx.repos.projects, "removeMedia").mockImplementationOnce(() => { throw new Error("Simulated write error"); });
  expect((await remove()).status).toBe(500);
  expect(readFileSync(file, "utf8")).toBe("footage");
  expect(ctx.repos.projects.getMedia("med_video")).toBeTruthy();
  const outside = join(directory, "outside");
  renameSync(dir, outside);
  symlinkSync(outside, dir, "junction");
  expect((await remove()).status).toBe(409);
  expect(readFileSync(file, "utf8")).toBe("footage");
});

it("takes a file Scarlet couldn't read out of the project with everything kept for it, and refuses one it read or one the video or its history uses", async () => {
  const { ctx } = workspace;
  ctx.paths.ensureProject(project.id);
  const linkedMedia = join(directory, "linked-media");
  symlinkSync(ctx.paths.media(project.id), linkedMedia, "junction");
  vi.spyOn(ctx.paths, "media").mockReturnValue(linkedMedia);
  const dir = { media: ctx.paths.media(project.id), proxies: ctx.paths.proxies(project.id), waveforms: ctx.paths.waveforms(project.id) };
  const add = (id: string, status: "ready" | "failed") => {
    writeFileSync(join(dir.media, `${id}.mov`), id);
    return ctx.repos.projects.putMedia(project.id, { id, name: `${id}.mov`, path: `${id}.mov`, kind: "video", duration: 60, hasAudio: true, height: 1080 },
      status, status === "failed" ? "Source changed while fingerprinting. Reimport the recording." : undefined);
  };
  add("read", "ready");
  add("placed", "failed");
  const broken = add("broken", "failed");
  // What preparing and previewing the file left: a waveform, a proxy, preview chunks, a transcript and scan pages.
  const { local } = await previewIdentity(dir.media, broken);
  mkdirSync(join(dir.proxies, `source-${local}`));
  for (const kept of [join(dir.waveforms, "broken.json"), join(dir.proxies, "broken.mp4"), join(dir.proxies, `source-${local}`, "v1-480-0.mp4"), join(dir.proxies, `cached-${local}.mp4`)]) writeFileSync(kept, "x");
  ctx.repos.transcripts.put({ id: "trs_broken", projectId: project.id, mediaId: "broken", segments: [] });
  ctx.db.prepare("INSERT INTO dialogue_scan_pages VALUES ('broken', 'f', 0, 60, '{}')").run();
  // Emissions include older files named for the import path. Another recording's stores and speaker turns stay.
  const emissions = (id: string) => {
    const imported = join(dir.media, `${id}.mov`);
    return emissionStorePaths(ctx, project.id, realpathSync(imported), imported);
  };
  const others = [...await emissions("read"), (await savedSpeakerTurns(ctx, project.id, ctx.repos.projects.getMedia("read")!))!];
  const brokenStores = await emissions("broken");
  expect(brokenStores.length).toBeGreaterThan(1);
  // A recording aligned in Spanish keeps that language's store beside the English one, and it goes too.
  expect(brokenStores.filter(path => /\.es-[0-9a-f]{8}\.bin$/.test(path))).toHaveLength(brokenStores.length / 2);
  for (const kept of [...brokenStores, (await savedSpeakerTurns(ctx, project.id, broken))!, ...others]) writeFileSync(kept, "x");
  // A clip from a file placed while it was still being added. This version is in the history, not the working video.
  storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "placed", [{ start: 0, end: 4 }]), { parent: null });
  const events: string[] = [];
  ctx.bus.on("ws", event => { if (event.type === "media.removed") events.push(event.mediaId); });
  const remove = async (id: string, from = project.id) => {
    const res = await api("DELETE", `/projects/${from}/media/${id}`);
    return [res.status, (await res.json()).error?.message];
  };

  expect(await remove("read")).toEqual([409, "Scarlet read read.mov, and can only remove a file it couldn’t read."]);
  expect(await remove("placed")).toEqual([409, "placed.mov is in the video or its history, so it can’t be removed."]);
  expect(await remove("broken", "prj_other")).toEqual([404, "project prj_other not found"]);
  expect(ctx.repos.projects.listMedia(project.id).map(m => m.id)).toEqual(["read", "placed", "broken"]);
  expect(events).toEqual([]);

  expect(await remove("broken")).toEqual([200, undefined]);
  expect(events).toEqual(["broken"]);
  expect(ctx.repos.projects.listMedia(project.id).map(m => m.id)).toEqual(["read", "placed"]);
  expect(ctx.repos.transcripts.count("media_id = 'broken'")).toBe(0);
  expect(ctx.db.prepare("SELECT count(*) AS n FROM dialogue_scan_pages").get()).toEqual({ n: 0 });
  // Its original is gone with the rest. The other files' originals are untouched.
  expect(readdirSync(dir.media).sort()).toEqual(["placed.mov", "read.mov"]);
  expect([readdirSync(dir.proxies), readdirSync(dir.waveforms).map(name => join(dir.waveforms, name)).sort()]).toEqual([[], [...new Set(others)].sort()]);
  expect(existsSync(join(dir.media, "broken.mov"))).toBe(false);
  // The project's history says who took it out.
  expect(ctx.repos.activity.select("type = 'media.removed'").map(a => a.summary)).toEqual([expect.stringMatching(/^\S.* removed “broken\.mov”, which couldn't be read$/)]);
  // It is gone, so asking again finds nothing.
  expect(await remove("broken")).toEqual([404, "media broken not found"]);
});

it("stops a transcription the editor started on an unreadable file before taking the file out", async () => {
  const { ctx } = workspace;
  ctx.paths.ensureProject(project.id);
  writeFileSync(join(ctx.paths.media(project.id), "broken.wav"), "x");
  ctx.repos.projects.putMedia(project.id, { id: "broken", name: "broken.wav", path: "broken.wav", kind: "audio", duration: 60, hasAudio: true }, "failed", "Unreadable");
  let stopped = false;
  const transcribe = vi.spyOn(OpenAIProvider.prototype, "transcribe").mockImplementation(({ signal }) => new Promise((_, reject) => {
    signal!.addEventListener("abort", () => { stopped = true; reject(new Error("aborted")); });
  }));
  const { task } = await (await api("POST", "/media/broken/transcribe", {})).json();
  expect(task.state).toBe("running");
  // Claiming the task can precede starting its provider while the first memory sample arrives.
  await vi.waitFor(() => expect(transcribe).toHaveBeenCalledOnce());
  expect((await api("DELETE", `/projects/${project.id}/media/broken`)).status).toBe(200);
  expect(stopped).toBe(true);
  await settle();
  // The run ended as cancelled, not as a failure to retry, and left no transcript for a file that is gone.
  expect(ctx.repos.tasks.get(task.id)?.state).toBe("cancelled");
  expect(ctx.repos.transcripts.count()).toBe(0);
  expect(ctx.repos.projects.getMedia("broken")).toBeNull();
});

it("leaves an unreadable file alone while Scarlet is working on a request, which may be reading it", async () => {
  const { ctx } = workspace;
  ctx.paths.ensureProject(project.id);
  writeFileSync(join(ctx.paths.media(project.id), "broken.wav"), "x");
  ctx.repos.projects.putMedia(project.id, { id: "broken", name: "broken.wav", path: "broken.wav", kind: "audio", duration: 60, hasAudio: true }, "failed", "Unreadable");
  // A dialogue pass scans a file of any status: it has saved a page of this one and started its transcript.
  const pass = createTask(ctx, { projectId: project.id, kind: "edit", agent: "api", instruction: "First cut", createdBy: { type: "scarlet", name: "Scarlet" }, state: "running" });
  ctx.db.prepare("INSERT INTO dialogue_scan_pages VALUES ('broken', 'f', 0, 60, '{}')").run();
  let stopped = false;
  vi.spyOn(OpenAIProvider.prototype, "transcribe").mockImplementation(({ signal }) => new Promise((_, reject) => {
    signal!.addEventListener("abort", () => { stopped = true; reject(new Error("aborted")); });
  }));
  const { task } = await (await api("POST", "/media/broken/transcribe", {})).json();
  const remove = async () => {
    const res = await api("DELETE", `/projects/${project.id}/media/broken`);
    return [res.status, (await res.json()).error];
  };
  const busy = [409, { code: "media_busy", message: "Scarlet is working on a request, so broken.wav can’t be removed until it’s done." }];

  expect(await remove()).toEqual(busy);
  // A request waiting on the editor can carry on with the file once they answer.
  saveTask(ctx, { ...ctx.repos.tasks.get(pass.id)!, state: "waiting_for_user" });
  expect(await remove()).toEqual(busy);
  // Nothing of the pass's was stopped or deleted: its transcription runs on, and its next page still has a file to belong to.
  expect([stopped, ctx.repos.tasks.get(task.id)?.state]).toEqual([false, "running"]);
  expect(ctx.db.prepare("SELECT count(*) AS n FROM dialogue_scan_pages").get()).toEqual({ n: 1 });
  expect(() => ctx.db.prepare("INSERT INTO dialogue_scan_pages VALUES ('broken', 'f', 60, 120, '{}')").run()).not.toThrow();
  expect(existsSync(join(ctx.paths.media(project.id), "broken.wav"))).toBe(true);
  expect(ctx.repos.activity.count("type = 'media.removed'")).toBe(0);

  // Another project's request doesn't hold it, and neither does this one once it has ended.
  const elsewhere = ctx.repos.projects.insert(createProject("Other"));
  createTask(ctx, { projectId: elsewhere.id, kind: "edit", agent: "api", instruction: "Cut", createdBy: { type: "scarlet", name: "Scarlet" }, state: "running" });
  saveTask(ctx, { ...ctx.repos.tasks.get(pass.id)!, state: "done" });
  expect(await remove()).toEqual([200, undefined]);
  expect(ctx.repos.projects.getMedia("broken")).toBeNull();
  await settle();
});

it("checks again as the file goes, so a clip placed or a second removal sent meanwhile doesn't lose or double it", async () => {
  const { ctx } = workspace;
  ctx.paths.ensureProject(project.id);
  for (const id of ["placed", "twice"]) {
    writeFileSync(join(ctx.paths.media(project.id), `${id}.mov`), id);
    ctx.repos.projects.putMedia(project.id, { id, name: `${id}.mov`, path: `${id}.mov`, kind: "video", duration: 60, hasAudio: true, height: 1080 }, "failed", "Unreadable");
  }
  const events: string[] = [];
  ctx.bus.on("ws", event => { if (event.type === "media.removed") events.push(event.mediaId); });
  const remove = async (id: string) => {
    const res = await api("DELETE", `/projects/${project.id}/media/${id}`);
    return [res.status, (await res.json()).error?.message];
  };

  // The clip is placed after the removal was let through, while it looks up what the file left on disk.
  const filesOf = sourcePreviews.filesOf.bind(sourcePreviews);
  const lookup = vi.spyOn(sourcePreviews, "filesOf").mockImplementationOnce(async (...args) => {
    storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "placed", [{ start: 0, end: 4 }]), { parent: null });
    return filesOf(...args);
  });
  expect(await remove("placed")).toEqual([409, "placed.mov is in the video or its history, so it can’t be removed."]);
  expect(lookup).toHaveBeenCalledTimes(1);
  expect(ctx.repos.projects.getMedia("placed")?.status).toBe("failed");
  expect(existsSync(join(ctx.paths.media(project.id), "placed.mov"))).toBe(true);

  // Two removals of one file sent together take it out once: the second finds it gone.
  expect((await Promise.all([remove("twice"), remove("twice")])).sort()).toEqual([[200, undefined], [404, "media twice not found"]]);
  expect(events).toEqual(["twice"]);
  expect(ctx.repos.activity.count("type = 'media.removed'")).toBe(1);
  expect(ctx.repos.projects.listMedia(project.id).map(m => m.id)).toEqual(["placed"]);
});

it("returns a retryable shutdown response for an import interrupted during its probe", async () => {
  const { ctx } = workspace;
  const file = join(directory, "interview.mov");
  writeFileSync(file, "fixture");
  let probing!: () => void;
  const began = new Promise<void>(resolve => { probing = resolve; });
  vi.spyOn(ctx.render, "probeMedia").mockImplementation(async (_file, signal) => {
    probing();
    return new Promise((_resolve, reject) => signal!.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
  });
  const request = api("POST", `/projects/${project.id}/media/import`, { path: file });
  await began;
  const closing = ctx.close();
  const response = await request;
  await closing;
  expect(response.status).toBe(503);
  expect(readdirSync(ctx.paths.media(project.id))).toEqual([]);
});

it("leaves imported local files in place when mediaStorage is link or when auto cannot clone, and never deletes them", async () => {
  const { ctx } = workspace;
  const external = mkdtempSync(join(tmpdir(), "scarlet-external-media-"));
  try {
    const clipA = join(external, "clip-a.mp4");
    const clipB = join(external, "clip-b.mp4");
    const clipC = join(external, "clip-c.mp4");
    const broken = join(external, "broken.mp4");
    await ffmpeg(["-f", "lavfi", "-i", "color=blue:size=160x90:d=1", "-f", "lavfi", "-i", "sine=frequency=440:d=1", "-c:v", "libx264", "-c:a", "aac", "-y", clipA]);
    await ffmpeg(["-f", "lavfi", "-i", "color=green:size=160x90:d=1", "-c:v", "libx264", "-y", clipB]);
    await ffmpeg(["-f", "lavfi", "-i", "color=red:size=160x90:d=1", "-c:v", "libx264", "-y", clipC]);
    writeFileSync(broken, "not a video");

    // 1. Explicit "link" mode leaves the file in place, copies nothing into library media/, and updates linked-media.json.
    expect((await api("PATCH", "/settings", { mediaStorage: "link" })).status).toBe(200);
    const linkedRes = await api("POST", `/projects/${project.id}/media/import`, { path: clipA });
    expect(linkedRes.status).toBe(201);
    const { media: linked } = await linkedRes.json() as { media: { id: string; path: string; storage?: string; missing?: boolean } };
    expect(linked.storage).toBe("linked");
    // A linked file is kept by its real path as the system names it: on Windows the long form of a folder given short.
    expect(linked.path).toBe(realpathSync.native(clipA));
    expect(readdirSync(ctx.paths.media(project.id))).toEqual([]);
    expect(JSON.parse(readFileSync(ctx.paths.linkedMediaAllowlist, "utf8"))).toEqual([realpathSync.native(clipA)]);
    await settle();

    // Playback, frame extraction, and handoff all read the linked original cleanly.
    expect((await api("GET", `/media/${linked.id}/file`)).status).toBe(200);
    expect((await api("GET", `/media/${linked.id}/frame?t=0.2&w=160`)).status).toBe(200);
    const tl = timelineFromKeepRanges(project.id, linked.id, [{ start: 0, end: 0.5 }]);
    const handoff = await buildHandoff(ctx, ctx.repos.projects.get(project.id)!, tl, join(external, "Handoff"));
    expect(handoff.files.some(f => "source" in f && f.source === realpathSync.native(clipA))).toBe(true);

    // Failed probe on a linked file NEVER deletes the original on disk.
    const badRes = await api("POST", `/projects/${project.id}/media/import`, { path: broken });
    expect(badRes.status).toBe(400);
    expect(existsSync(broken)).toBe(true);

    // 2. "auto" mode falls back to linking when cloning is unavailable, and clones when supported.
    ctx.repos.settings.update({ mediaStorage: "auto" });
    const autoLinked = await ingestMedia(ctx, project, { type: "path", path: clipB }, {
      transcription: { provider: undefined, revision: 0, signal: new AbortController().signal },
      tryClone: async () => false,
    });
    expect(autoLinked.storage).toBe("linked");
    expect(autoLinked.path).toBe(realpathSync.native(clipB));
    expect(readdirSync(ctx.paths.media(project.id))).toEqual([]);
    await settle();

    // 3. Explicit "copy" mode copies into library media/.
    ctx.repos.settings.update({ mediaStorage: "copy" });
    const copiedRes = await api("POST", `/projects/${project.id}/media/import`, { path: clipC });
    expect(copiedRes.status).toBe(201);
    const { media: copied } = await copiedRes.json() as { media: { id: string; path: string; storage?: string } };
    expect(copied.storage).toBeUndefined();
    expect(readdirSync(ctx.paths.media(project.id))).toContain(copied.path);
    await settle();

    // 4. Removing a failed linked file removes its DB row and allowlist entry without deleting the file on disk.
    const existingB = ctx.repos.projects.getMedia(autoLinked.id)!;
    const { projectId: _p, status: _s, error: _e, ...assetB } = existingB;
    ctx.repos.projects.putMedia(project.id, assetB, "failed", "Unreadable");
    expect((await api("DELETE", `/projects/${project.id}/media/${autoLinked.id}`)).status).toBe(200);
    expect(existsSync(clipB)).toBe(true);
    expect(JSON.parse(readFileSync(ctx.paths.linkedMediaAllowlist, "utf8"))).toEqual([realpathSync.native(clipA)]);

    // 5. Permanently purging a trashed project with linked media NEVER deletes the original file on disk.
    const other = ctx.repos.projects.insert(createProject("Trash linked"));
    ctx.repos.settings.update({ mediaStorage: "link" });
    const otherRes = await api("POST", `/projects/${other.id}/media/import`, { path: clipB });
    expect(otherRes.status).toBe(201);
    await settle();
    expect((await api("DELETE", `/projects/${other.id}`)).status).toBe(200);
    const deleted = ctx.repos.projects.listDeleted().find(p => p.id === other.id)!;
    await removeTrashed(ctx, [{ id: other.id, deletedAt: deleted.deletedAt }]);
    expect(existsSync(clipB)).toBe(true);
    expect(JSON.parse(readFileSync(ctx.paths.linkedMediaAllowlist, "utf8"))).toEqual([realpathSync.native(clipA)]);
  } finally {
    rmSync(external, { recursive: true, force: true });
  }
});

it("looks for a linked recording without holding up the engine when it reads a waveform or checks storage", async () => {
  const { ctx } = workspace;
  const external = mkdtempSync(join(tmpdir(), "scarlet-linked-drive-"));
  const drive = [external, realpathSync(external)];
  // A drive that is asleep or a share that has gone takes seconds to answer: a sync call there holds every request.
  const touched: string[] = [];
  for (const name of ["statSync", "lstatSync"] as const) {
    const real = fs[name] as (...args: unknown[]) => unknown;
    vi.spyOn(fs, name).mockImplementation(((path: fs.PathLike, ...rest: unknown[]) => {
      if (drive.some(dir => String(path).startsWith(dir))) touched.push(`${name} ${String(path)}`);
      return real(path, ...rest);
    }) as never);
  }
  syncBuiltinESMExports();
  try {
    const file = join(external, "talk.wav");
    writeFileSync(file, "sound");
    ctx.paths.ensureProject(project.id);
    ctx.repos.projects.putMedia(project.id, { id: "talk", name: "Talk", path: realpathSync(file), storage: "linked", kind: "audio", duration: 1 }, "ready");
    writeFileSync(join(ctx.paths.segments(project.id), `${"a".repeat(64)}.mp4`), "seg");

    expect((await api("GET", "/media/talk/waveform?cachedOnly=1")).status).toBe(404);
    expect((await storageProjects(ctx)).find(p => p.id === project.id)?.missingSource).toBe(false);
    fs.unlinkSync(file);
    expect((await storageProjects(ctx)).find(p => p.id === project.id)?.missingSource).toBe(true);
    const cleared = await api("POST", "/storage/cleanup", { kind: "cache", projects: [{ id: project.id, deletedAt: null }] });
    expect(cleared.status).toBe(409);
    expect((await cleared.json() as { error: { code: string } }).error.code).toBe("storage_source_missing");
    expect(touched).toEqual([]);
  } finally {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    rmSync(external, { recursive: true, force: true });
  }
});

it.each(["located again", "located again on the same file", "trashed"] as const)("leaves the project alone when a slow Locate finishes after it was %s", async action => {
  const { ctx } = workspace;
  const original = "unplugged.mov";
  ctx.repos.projects.putMedia(project.id, { id: "camera", name: "Camera", path: original, kind: "video", duration: 2 }, "ready");
  const first = join(directory, "first.mov"), second = join(directory, "second.mov");
  writeFileSync(first, "first copy");
  writeFileSync(second, "second copy");
  const held = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  let probes = 0;
  vi.spyOn(ctx.render, "probeMedia").mockImplementation(async file => {
    if (file === realpathSync.native(first) && ++probes === 1) {
      entered.resolve();
      await held.promise;
    }
    return { kind: "video", duration: 2, hasAudio: false };
  });
  const locate = (path: string) => api("PUT", `/projects/${project.id}/media/camera/relink`, { path });
  const slow = locate(first);
  const relinked = vi.fn((event: { type: string }) => event.type === "media.updated");
  try {
    await entered.promise;
    if (action === "trashed") ctx.repos.projects.softDelete(project.id);
    else expect((await locate(action === "located again" ? second : first)).status).toBe(200);
    ctx.bus.on("ws", relinked);
  } finally { held.resolve(); }
  const settled = await slow;
  ctx.bus.off("ws", relinked);
  expect(settled.status).toBe({ "located again": 409, "located again on the same file": 200, trashed: 404 }[action]);
  expect(ctx.repos.projects.getMedia("camera")!.path).toBe({
    "located again": realpathSync.native(second), "located again on the same file": realpathSync.native(first), trashed: original,
  }[action]);
  // The press that came second already saved the file: the slow one saves nothing again.
  expect(relinked.mock.results.some(result => result.value)).toBe(false);
});

it.each(["a recovery sweep", "a second Locate", "a change of owner"] as const)("keeps one worker reading a large relocated recording during %s", async scenario => {
  const { ctx } = workspace;
  const path = join(directory, "moved.wav");
  writeFileSync(path, "");
  fs.truncateSync(path, 65 * 1024 ** 2);
  ctx.repos.projects.putMedia(project.id, { id: "talk", name: "Talk", path: "old.wav", kind: "audio", duration: 120 }, "ready");
  vi.spyOn(ctx.render, "probeMedia").mockResolvedValue({ kind: "audio", duration: 120, hasAudio: true });
  const held = Promise.withResolvers<void>();
  const hash = vi.spyOn(ctx.render, "hashFile").mockImplementation(async (_file, progress) => {
    await held.promise;
    progress?.(1024);
    return "a".repeat(64);
  });
  const row = () => ctx.db.prepare("SELECT status, ingest_pid FROM media WHERE id = 'talk'").get();
  try {
    expect((await api("PUT", `/projects/${project.id}/media/talk/relink`, { path })).status).toBe(200);
    await vi.waitFor(() => expect(hash).toHaveBeenCalledTimes(1));
    if (scenario === "a recovery sweep") {
      expect(row()).toEqual({ status: "ingesting", ingest_pid: process.pid });
      ctx.track(recoverIngest(ctx));
    } else if (scenario === "a second Locate") {
      expect((await api("PUT", `/projects/${project.id}/media/talk/relink`, { path })).status).toBe(200);
    } else {
      // Another engine has taken over. The late reader must publish neither progress nor completion.
      ctx.db.prepare("UPDATE media SET ingest_pid = ? WHERE id = 'talk'").run(process.pid + 1);
    }
  } finally {
    held.resolve();
    await settle();
  }
  expect(hash).toHaveBeenCalledTimes(1);
  if (scenario === "a change of owner") {
    expect(row()).toEqual({ status: "ingesting", ingest_pid: process.pid + 1 });
    expect(ctx.repos.projects.getMedia("talk")?.preparation?.fraction).toBe(0);
    // A genuinely interrupted Locate is still recoverable.
    ctx.db.prepare("UPDATE media SET ingest_pid = NULL WHERE id = 'talk'").run();
    await recoverIngest(ctx);
    expect(hash).toHaveBeenCalledTimes(2);
  }
  expect(row()).toEqual({ status: "ready", ingest_pid: null });
});

it("looks up each offline poster once and only rechecks the links the editor asked about", async () => {
  const { ctx, app } = workspace;
  const paths = Array.from({ length: 12 }, (_, i) => join(directory, "offline", `camera-${i}.mov`));
  for (const [i, path] of paths.entries()) {
    ctx.repos.projects.putMedia(project.id, { id: "camera-" + i, name: "Shot", kind: "video", storage: "linked", path, duration: 2 }, "ready");
  }
  const lookup = vi.spyOn(fs.promises, "realpath");
  const sources = () => lookup.mock.calls.map(([file]) => String(file)).filter(path => paths.includes(path));
  const listing = await (await api("GET", "/projects")).json();
  expect(listing.projects[0].poster).toBeNull();
  expect(sources().sort()).toEqual([...paths].sort());
  lookup.mockClear();
  const client = new ScarletClient({ baseUrl: "https://engine.invalid", token: accessToken(ctx),
    fetch: (url, init) => app.request(String(url), init) });
  const { media } = await client.mediaStatus(project.id, ["camera-7"], false, new AbortController().signal);
  expect(media).toMatchObject([{ id: "camera-7", missing: true }]);
  expect(sources()).toEqual([paths[7]]);
});

it.each(["EBUSY", "ENOENT"])("reopens a temporarily unavailable linked recording (%s) for the workspace, contact sheets and export without Locate", async code => {
  const name = "گفتگو – take 2.mp4";
  const original = join(realpathSync.native(directory), name);
  await ffmpeg(["-f", "lavfi", "-i", "color=blue:size=160x90:d=1", "-c:v", "libx264", "-y", original]);
  workspace.ctx.paths.ensureProject(project.id);
  workspace.ctx.repos.projects.putMedia(project.id, { id: "camera", name, kind: "video", storage: "linked",
    path: original, duration: 1, width: 160, height: 90, fps: 25, hasAudio: false }, "ready");
  await workspace.ctx.close();
  workspace = createApp({ dataDir: directory, env: {}, log: () => {} });
  const { ctx, app } = workspace;
  const client = new ScarletClient({ baseUrl: "https://engine.invalid", token: accessToken(ctx),
    fetch: (url, init) => app.request(String(url), init) });
  const realpath = fs.promises.realpath;
  let busy = true;
  vi.spyOn(fs.promises, "realpath").mockImplementation((async (path: fs.PathLike, ...args: []) => {
    if (path === original && busy) {
      busy = false;
      throw Object.assign(new Error("drive busy"), { code });
    }
    return realpath(path, ...args);
  }) as typeof realpath);
  const detail = await (await api("GET", `/projects/${project.id}?view=workspace`)).json() as { project: Project };
  expect(busy).toBe(false);
  expect(detail.project.media[0]!.missing).toBeUndefined();
  busy = true;
  const sheet = await client.contactSheet(project.id, { mediaId: "camera", from: 0, to: 0.8, count: 3 });
  expect(busy).toBe(false);
  expect(sheet.state).toBe("ready");
  busy = true;
  const tl = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 0.5 }]);
  const handoff = await buildHandoff(ctx, ctx.repos.projects.get(project.id)!, tl, join(directory, "Handoff"));
  expect(busy).toBe(false);
  expect(handoff.files).toContainEqual(expect.objectContaining({ source: original }));
  expect(ctx.repos.projects.getMedia("camera")).toMatchObject({ path: original, storage: "linked", status: "ready" });
});

it("detects missing linked media dynamically and relinks moved files safely", async () => {
  const { ctx } = workspace;
  const external = mkdtempSync(join(tmpdir(), "scarlet-relink-media-"));
  try {
    const original = join(external, "interview.mp4");
    const moved = join(external, "moved-interview.mp4");
    const wrongKind = join(external, "sound.wav");
    await ffmpeg(["-f", "lavfi", "-i", "color=blue:size=160x90:d=1", "-f", "lavfi", "-i", "sine=frequency=440:d=1", "-c:v", "libx264", "-c:a", "aac", "-y", original]);
    await ffmpeg(["-f", "lavfi", "-i", "sine=frequency=880:d=1", "-c:a", "pcm_s16le", "-y", wrongKind]);

    ctx.repos.settings.update({ mediaStorage: "link" });
    const imported = await api("POST", `/projects/${project.id}/media/import`, { path: original });
    expect(imported.status).toBe(201);
    const { media } = await imported.json() as { media: { id: string; name: string } };
    await settle();

    // Move the linked file outside Scarlet: read routes report missing: true, SQLite stays clean, handoff/storage notice it.
    renameSync(original, moved);
    const listRes = await api("GET", `/projects/${project.id}/media`);
    const listBody = await listRes.json() as { media: Array<{ id: string; missing?: boolean }> };
    expect(listBody.media.find(m => m.id === media.id)?.missing).toBe(true);

    for (const url of [`/projects/${project.id}`, `/projects/${project.id}?view=workspace`, `/projects/${project.id}?view=project`]) {
      const projBody = await (await api("GET", url)).json() as { project: { media: Array<{ id: string; missing?: boolean }> } };
      expect(projBody.project.media.find(m => m.id === media.id)?.missing).toBe(true);
    }
    const rawJson = ctx.db.prepare("SELECT json FROM media WHERE id = ?").get(media.id) as { json: string };
    expect(JSON.parse(rawJson.json).missing).toBeUndefined();

    // Storage cleanup detects missingSource on linked files when cached segments exist.
    writeFileSync(join(ctx.paths.segments(project.id), `${"a".repeat(64)}.mp4`), "seg");
    expect((await storageProjects(ctx)).find(p => p.id === project.id)?.missingSource).toBe(true);

    // Handoff refuses with a helpful message pointing to Media.
    const tl = timelineFromKeepRanges(project.id, media.id, [{ start: 0, end: 0.5 }]);
    await expect(buildHandoff(ctx, ctx.repos.projects.get(project.id)!, tl, join(external, "Handoff")))
      .rejects.toThrow(/Open Media to locate it/);

    // Relink rejects missing path, directory, and mismatched media kind.
    expect((await api("PUT", `/projects/${project.id}/media/${media.id}/relink`, { path: original })).status).toBe(400);
    expect((await api("PUT", `/projects/${project.id}/media/${media.id}/relink`, { path: external })).status).toBe(400);
    const kindRes = await api("PUT", `/projects/${project.id}/media/${media.id}/relink`, { path: wrongKind });
    expect(kindRes.status).toBe(400);
    expect((await kindRes.json() as { error: { code: string } }).error.code).toBe("kind_mismatch");

    // Relink succeeds with the moved video file: clears missing, restores frame/file serving, updates allowlist.
    const events: string[] = [];
    ctx.bus.on("ws", event => { if (event.type === "media.updated") events.push(event.media.id); });
    const relinkRes = await api("PUT", `/projects/${project.id}/media/${media.id}/relink`, { path: moved });
    expect(relinkRes.status).toBe(200);
    const { media: relinked } = await relinkRes.json() as { media: { id: string; path: string; storage?: string; missing?: boolean; status: string } };
    expect(relinked).toMatchObject({ id: media.id, path: realpathSync.native(moved), storage: "linked", status: "ready" });
    expect(relinked.missing).toBeUndefined();
    expect(events).toContain(media.id);
    expect(JSON.parse(readFileSync(ctx.paths.linkedMediaAllowlist, "utf8"))).toEqual([realpathSync.native(moved)]);

    const afterList = await (await api("GET", `/projects/${project.id}/media`)).json() as { media: Array<{ id: string; missing?: boolean }> };
    expect(afterList.media.find(m => m.id === media.id)?.missing).toBeUndefined();
    expect((await api("GET", `/media/${media.id}/frame?t=0.2&w=160`)).status).toBe(200);
    expect((await storageProjects(ctx)).find(p => p.id === project.id)?.missingSource).toBe(false);
  } finally {
    rmSync(external, { recursive: true, force: true });
  }
});

it("refuses to locate a missing file with a different recording, and says how the two differ", async () => {
  const { ctx } = workspace;
  const external = mkdtempSync(join(tmpdir(), "scarlet-relink-other-"));
  try {
    const video = (name: string, seconds: number, size: string, color = "blue") => {
      const file = join(external, name);
      return ffmpeg(["-f", "lavfi", "-i", `color=${color}:size=${size}:d=${seconds}`, "-f", "lavfi", "-i", `sine=frequency=440:d=${seconds}`,
        "-c:v", "libx264", "-c:a", "aac", "-y", file]).then(() => file);
    };
    const picture = (name: string, size: string) => {
      const file = join(external, name);
      return ffmpeg(["-f", "lavfi", "-i", `color=red:size=${size}`, "-frames:v", "1", "-y", file]).then(() => file);
    };
    const original = await video("take-1.mp4", 2, "160x90");
    const otherTake = await video("take-2.mp4", 4, "160x90");
    const otherShape = await video("take-1-vertical.mp4", 2, "90x160");
    const savedAgain = await video("take-1-saved-again.mp4", 2, "160x90", "green");
    const still = await picture("title.png", "160x90");
    const otherStill = await picture("other-title.png", "320x180");

    ctx.repos.settings.update({ mediaStorage: "link" });
    const add = async (file: string) => {
      const res = await api("POST", `/projects/${project.id}/media/import`, { path: file });
      expect(res.status).toBe(201);
      return (await res.json() as { media: { id: string } }).media.id;
    };
    const take = await add(original);
    const title = await add(still);
    await settle();
    const before = ctx.repos.projects.getMedia(take)!;
    rmSync(original);
    rmSync(still);

    const locate = async (id: string, file: string) => {
      const res = await api("PUT", `/projects/${project.id}/media/${id}/relink`, { path: file });
      return { status: res.status, ...(await res.json() as { error?: { code: string; message: string }; media?: { path: string } }) };
    };
    // Another take: the transcript and every cut would land on footage they weren't made for.
    expect(await locate(take, otherTake)).toMatchObject({ status: 400, error: { code: "different_file",
      message: "That file is 0:04 long and the missing one was 0:02. Choose the original file." } });
    expect(await locate(take, otherShape)).toMatchObject({ status: 400, error: { code: "different_file",
      message: "That file’s picture is 90×160 and the missing one’s was 160×90. Choose the original file." } });
    // A picture has no length, so its size is what is compared.
    expect(await locate(title, otherStill)).toMatchObject({ status: 400, error: { code: "different_file",
      message: "That picture is 320×180 and the missing one was 160×90. Choose the original file." } });
    // Nothing changed on a refusal.
    expect(ctx.repos.projects.getMedia(take)).toEqual(before);

    // The same recording saved again has other bytes, the same length and the same picture: it is taken.
    const located = await locate(take, savedAgain);
    expect(located).toMatchObject({ status: 200, media: { path: realpathSync.native(savedAgain) } });
  } finally {
    rmSync(external, { recursive: true, force: true });
  }
});

it("records when a file was added on the row without storing addedAt in the asset JSON", () => {
  const { ctx } = workspace;
  const added = ctx.repos.projects.putMedia(project.id, { id: "med_sponsor", kind: "video", name: "Integration.mp4", path: "med_sponsor.mp4", duration: 94 }, "ready");
  expect(Date.parse(added.addedAt!)).not.toBeNaN();
  const updated = ctx.repos.projects.putMedia(project.id, { ...added, name: "Integration final.mp4" }, "ready");
  expect(updated.addedAt).toBe(added.addedAt);
  const stored = ctx.db.prepare("SELECT json FROM media WHERE id = ?").get("med_sponsor") as { json: string };
  expect(JSON.parse(stored.json).addedAt).toBeUndefined();
  expect(ctx.repos.projects.listMedia(project.id)[0]).toMatchObject({ id: "med_sponsor", addedAt: added.addedAt });
});

it("imports an existing library video into another project by mediaId as an independent copy and enforces guards", async () => {
  const { ctx } = workspace;
  const external = mkdtempSync(join(tmpdir(), "scarlet-library-import-"));
  try {
    const srcA = join(external, "Studio A.mp4");
    const srcLinked = join(external, "External B.mp4");
    await ffmpeg(["-f", "lavfi", "-i", "color=blue:size=160x90:d=1", "-c:v", "libx264", "-y", srcA]);
    await ffmpeg(["-f", "lavfi", "-i", "color=green:size=160x90:d=1", "-c:v", "libx264", "-y", srcLinked]);

    // Source project holds one library-copied video and one linked external video.
    ctx.repos.settings.update({ mediaStorage: "copy" });
    const first = await api("POST", `/projects/${project.id}/media/import`, { path: srcA });
    expect(first.status).toBe(201);
    const libVideo = (await first.json() as { media: { id: string } }).media;

    ctx.repos.settings.update({ mediaStorage: "link" });
    const second = await api("POST", `/projects/${project.id}/media/import`, { path: srcLinked });
    expect(second.status).toBe(201);
    const linkedVideo = (await second.json() as { media: { id: string } }).media;
    await settle();

    // Even when mediaStorage is "link", reusing a library-owned copy from another project creates an independent library copy.
    const dest = ctx.repos.projects.insert(createProject("New remote project"));
    const importId = crypto.randomUUID();
    const reused = await api("POST", `/projects/${dest.id}/media/import`, { mediaId: libVideo.id, importId });
    expect(reused.status).toBe(201);
    const reusedMedia = (await reused.json() as { media: { id: string; name: string; storage?: string; path: string } }).media;
    expect(reusedMedia.name).toBe("Studio A.mp4");
    expect(reusedMedia.storage).toBeUndefined();
    expect(reusedMedia.path).toMatch(/^med_.*\.mp4$/);

    // Repeating with the same importId returns the existing media idempotently.
    const repeat = await api("POST", `/projects/${dest.id}/media/import`, { mediaId: libVideo.id, importId });
    expect(repeat.status).toBe(201);
    expect((await repeat.json() as { media: { id: string } }).media.id).toBe(reusedMedia.id);

    // Reusing an externally linked file keeps its link to the external original.
    const reusedLinked = await api("POST", `/projects/${dest.id}/media/import`, { mediaId: linkedVideo.id });
    expect(reusedLinked.status).toBe(201);
    expect((await reusedLinked.json() as { media: { name: string; storage?: string; path: string } }).media).toMatchObject({
      name: "External B.mp4",
      storage: "linked",
      path: realpathSync.native(srcLinked),
    });

    // Deleting the original project leaves the new project's library copy intact.
    ctx.repos.projects.softDelete(project.id);
    const deletedRow = ctx.repos.projects.listDeleted().find(p => p.id === project.id)!;
    await removeTrashed(ctx, [{ id: project.id, deletedAt: deletedRow.deletedAt }]);
    expect(existsSync(join(ctx.paths.media(dest.id), reusedMedia.path))).toBe(true);

    // Guards: trashed project media, graphics, Scarlet-made audio, unreadable files, missing files, and agent attempts are refused.
    const other = ctx.repos.projects.insert(createProject("Other"));
    ctx.paths.ensureProject(other.id);
    writeFileSync(join(ctx.paths.media(other.id), "g.png"), "x");
    writeFileSync(join(ctx.paths.media(other.id), "sfx.wav"), "x");
    writeFileSync(join(ctx.paths.media(other.id), "bad.mp4"), "x");
    ctx.repos.projects.putMedia(other.id, { id: "med_gfx", name: "Title.png", path: "g.png", kind: "graphic" }, "ready");
    ctx.repos.projects.putMedia(other.id, { id: "med_sfx", name: "Hit.wav", path: "sfx.wav", kind: "audio", provenance: { by: "scarlet" } }, "ready");
    ctx.repos.projects.putMedia(other.id, { id: "med_bad", name: "Broken.mp4", path: "bad.mp4", kind: "video" }, "failed", "corrupt");
    ctx.repos.projects.putMedia(other.id, { id: "med_gone", name: "Gone.mp4", path: "gone.mp4", kind: "video" }, "ready");

    expect((await api("POST", `/projects/${dest.id}/media/import`, { mediaId: "med_gfx" })).status).toBe(404);
    expect((await api("POST", `/projects/${dest.id}/media/import`, { mediaId: "med_sfx" })).status).toBe(404);
    expect((await api("POST", `/projects/${dest.id}/media/import`, { mediaId: "med_bad" })).status).toBe(400);
    const gone = await api("POST", `/projects/${dest.id}/media/import`, { mediaId: "med_gone" });
    expect(gone.status).toBe(404);
    expect(JSON.stringify(await gone.json())).not.toContain(directory);

    const trashed = ctx.repos.projects.insert(createProject("Trashed"));
    ctx.paths.ensureProject(trashed.id);
    writeFileSync(join(ctx.paths.media(trashed.id), "t.mp4"), "x");
    ctx.repos.projects.putMedia(trashed.id, { id: "med_trashed", name: "Old.mp4", path: "t.mp4", kind: "video" }, "ready");
    ctx.repos.projects.softDelete(trashed.id);
    expect((await api("POST", `/projects/${dest.id}/media/import`, { mediaId: "med_trashed" })).status).toBe(404);

    const startedAt = new Date().toISOString();
    const task = createTask(ctx, { projectId: dest.id, kind: "edit", agent: "api", instruction: "edit", createdBy: { type: "scarlet", name: "Scarlet" }, state: "running" });
    saveTask(ctx, { ...task, state: "running", startedAt });
    const agentRes = await workspace.app.request(`/api/projects/${dest.id}/media/import`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken(ctx)}`,
        "Content-Type": "application/json",
        [TASK_HEADER]: task.id,
        [ATTEMPT_HEADER]: startedAt,
      },
      body: JSON.stringify({ mediaId: reusedMedia.id }),
    });
    expect(agentRes.status).toBe(403);
    await settle();
  } finally {
    rmSync(external, { recursive: true, force: true });
  }
});

it("streams video originals as fragmented MP4 when fmp4=1 is requested and rejects audio-only files with 415", async () => {
  const { ctx } = workspace;
  ctx.paths.ensureProject(project.id);
  await ffmpeg(["-f", "lavfi", "-i", "color=red:size=160x90:rate=25:duration=2", "-c:v", "libx264", "-g", "10", "-pix_fmt", "yuv420p", "-y", join(ctx.paths.media(project.id), "fast.mp4")]);
  ctx.repos.projects.putMedia(project.id, { id: "med_fastvid", name: "Fast.mp4", path: "fast.mp4", kind: "video", videoCodec: "h264", duration: 2, fps: 25, width: 160, height: 90, hasAudio: false }, "ready");
  writeFileSync(join(ctx.paths.media(project.id), "voice.wav"), "fixture");
  ctx.repos.projects.putMedia(project.id, { id: "med_fastaud", name: "Voice.wav", path: "voice.wav", kind: "audio", duration: 2, hasAudio: true }, "ready");

  const videoRes = await api("GET", "/media/med_fastvid/file?fmp4=1&start=0.5");
  expect(videoRes.status).toBe(200);
  expect(videoRes.headers.get("Content-Type")).toBe("video/mp4");
  expect(videoRes.headers.get("Content-Security-Policy")).toBe("sandbox; default-src 'none'");
  const bytes = Buffer.from(await videoRes.arrayBuffer());
  expect(bytes.includes(Buffer.from("moof"))).toBe(true);

  const audioRes = await api("GET", "/media/med_fastaud/file?fmp4=1&start=0");
  expect(audioRes.status).toBe(415);
});

it("copies a project-owned source on Locate and path import, even through a folder link in Link mode", async () => {
  const { ctx } = workspace;
  ctx.repos.settings.update({ mediaStorage: "link" });
  const owner = ctx.repos.projects.insert(createProject("Owner"));
  ctx.paths.ensureProject(owner.id);
  const original = join(ctx.paths.media(owner.id), "owner.mov");
  writeFileSync(original, "footage");
  ctx.repos.projects.putMedia(owner.id, { id: "owner", name: "Clip", path: "owner.mov", kind: "video", duration: 2 }, "ready");
  ctx.repos.projects.putMedia(project.id, { id: "lost", name: "Lost", storage: "linked", path: join(directory, "missing.mov"),
    kind: "video", duration: 2 }, "ready");
  const alias = join(directory, "picked");
  symlinkSync(ctx.paths.media(owner.id), alias, "junction");
  const path = join(alias, "owner.mov");
  vi.spyOn(ctx.render, "probeMedia").mockResolvedValue({ kind: "video", duration: 2, hasAudio: false });
  const located = await api("PUT", `/projects/${project.id}/media/lost/relink`, { path });
  expect(located.status).toBe(200);
  const added = await api("POST", `/projects/${project.id}/media/import`, { path });
  expect(added.status).toBe(201);
  await settle();
  const removed = await api("DELETE", `/projects/${owner.id}/library-videos/owner`, { name: "Clip", storage: "library" });
  expect(removed.status).toBe(200);
  expect(existsSync(original)).toBe(false);
  sweepLeftovers(ctx, Date.now() + 2 * 86_400_000);
  const copies = ctx.repos.projects.listMedia(project.id);
  expect(copies).toHaveLength(2);
  expect(new Set(copies.map(m => m.path)).size).toBe(2);
  for (const media of copies) {
    expect(media.storage).toBeUndefined();
    expect(readFileSync(join(ctx.paths.media(project.id), media.path), "utf8")).toBe("footage");
  }
});

it.each(["library", "linked"] as const)("removes only the failed entry when two recordings share a %s file", async storage => {
  const { ctx } = workspace;
  ctx.paths.ensureProject(project.id);
  const name = "med_working.mov";
  const original = join(storage === "linked" ? directory : ctx.paths.media(project.id), name);
  writeFileSync(original, "footage");
  const path = storage === "linked" ? realpathSync(original) : name;
  const asset = { kind: "video" as const, name: "Interview.mov", path, storage, hasAudio: true };
  const working = ctx.repos.projects.putMedia(project.id, { ...asset, id: "med_working" }, "ready");
  ctx.repos.projects.putMedia(project.id, { ...asset, id: "med_broken" }, "failed", "Unreadable");
  const shared = [...await emissionStorePaths(ctx, project.id, realpathSync(original), original),
    (await savedSpeakerTurns(ctx, project.id, working))!];
  for (const file of shared) writeFileSync(file, "audio");
  const waveform = join(ctx.paths.waveforms(project.id), "med_broken.json");
  writeFileSync(waveform, "private");

  if (storage === "library") {
    const deletion = await api("DELETE", `/projects/${project.id}/library-videos/med_working`, { name: asset.name, storage });
    expect(deletion.status).toBe(409);
    expect((await deletion.json()).error.code).toBe("media_shared");
  }
  expect((await api("DELETE", `/projects/${project.id}/media/med_broken`)).status).toBe(200);
  expect(ctx.repos.projects.listMedia(project.id).map(m => m.id)).toEqual(["med_working"]);
  expect(readFileSync(original, "utf8")).toBe("footage");
  for (const file of shared) expect(readFileSync(file, "utf8")).toBe("audio");
  expect(existsSync(waveform)).toBe(false);
});

it("protects a library original while a legacy link still needs it, including from a trashed project", async () => {
  const { ctx } = workspace;
  ctx.paths.ensureProject(project.id);
  const dir = ctx.paths.media(project.id);
  const file = join(dir, "source.mov");
  writeFileSync(file, "footage");
  const source = { id: "source", path: "source.mov", name: "Source", kind: "video" as const };
  ctx.repos.projects.putMedia(project.id, source, "ready");
  const other = ctx.repos.projects.insert(createProject("Legacy"));
  ctx.repos.projects.putMedia(other.id, { ...source, id: "old", path: realpathSync.native(file), storage: "linked" }, "ready");
  ctx.repos.projects.softDelete(other.id);
  const remove = () => api("DELETE", `/projects/${project.id}/library-videos/source`, { name: "Source", storage: "library" });
  expect((await remove()).status).toBe(409);
  ctx.repos.projects.putMedia(project.id, source, "failed");
  expect((await api("DELETE", `/projects/${project.id}/media/source`)).status).toBe(409);
  expect(readFileSync(file, "utf8")).toBe("footage");
  ctx.repos.projects.removeMedia("old");
  expect((await remove()).status).toBe(200);
});

it("rechecks which files queued requests need before deleting a library video", async () => {
  const { ctx } = workspace;
  ctx.paths.ensureProject(project.id);
  const dir = ctx.paths.media(project.id);
  for (const id of ["chosen", "other"]) {
    writeFileSync(join(dir, id + ".mov"), "footage");
    ctx.repos.projects.putMedia(project.id, { id, path: id + ".mov", name: id, kind: "video" }, "ready");
  }
  const remove = (id: string) => api("DELETE", `/projects/${project.id}/library-videos/${id}`, { name: id, storage: "library" });
  const filesOf = sourcePreviews.filesOf.bind(sourcePreviews);
  vi.spyOn(sourcePreviews, "filesOf").mockImplementationOnce(async (...args) => {
    createTask(ctx, { projectId: project.id, kind: "edit", agent: "codex", instruction: "Use this clip", context: { mediaIds: ["chosen"] },
      createdBy: { type: "human", name: "Editor" }, wordsRead: true });
    return filesOf(...args);
  });
  const busy = await remove("chosen");
  expect(busy.status).toBe(409);
  expect((await busy.json()).error.message).toContain("Use this clip");
  expect(readFileSync(join(dir, "chosen.mov"), "utf8")).toBe("footage");
  expect((await remove("other")).status).toBe(200);
  const [request] = ctx.repos.tasks.select("kind = 'edit'");
  ctx.repos.tasks.put({ ...request!, state: "cancelled" });
  expect((await remove("chosen")).status).toBe(200);
});

it.each(["dropped track", "silent", "same track"])("keeps only compatible transcript data on Locate with a %s replacement", async scenario => {
  const { ctx } = workspace;
  ctx.repos.settings.update({ transcription: { provider: "none" } });
  ctx.paths.ensureProject(project.id);
  const id = "recording", transcriptId = "trs_old";
  const hasAudio = scenario !== "silent";
  const path = join(directory, "found.mov");
  writeFileSync(path, "recording");
  ctx.repos.projects.putMedia(project.id, { id, kind: "video", name: "Talk", duration: 2, path: join(directory, "lost.mov"),
    storage: "linked", hasAudio: true, audioStreams: [{ index: 0 }, { index: 1 }],
    audioTrack: scenario === "silent" ? undefined : 1, transcriptId }, "ready");
  ctx.repos.transcripts.put({ id: transcriptId, projectId: project.id, mediaId: id, language: "en", provider: "openai",
    createdAt: "2026-01-01T00:00:00.000Z", segments: [{ id: "s", text: "old track", start: 0, end: 1, words: [] }] });
  const prior = createTask(ctx, { projectId: project.id, kind: "transcribe", agent: "api", instruction: "Old track",
    context: { mediaId: id }, createdBy: { type: "scarlet", name: "Scarlet" }, state: "running" });
  ctx.db.prepare("INSERT INTO transcription_work(media_id, task_id) VALUES (?, ?)").run(id, prior.id);
  ctx.db.prepare("INSERT INTO transcription_chunks(media_id, through, result) VALUES (?, 1, '{}')").run(id);
  const keep = scenario === "same track";
  vi.spyOn(ctx.render, "probeMedia").mockResolvedValue({ kind: "video", duration: 2, hasAudio,
    audioStreams: keep ? [{ index: 0 }, { index: 1 }] : undefined });
  const published: (string | undefined)[] = [];
  ctx.bus.on("ws", e => { if (e.type === "media.updated" && e.media.id === id) published.push(e.media.transcriptId); });
  const res = await api("PUT", `/projects/${project.id}/media/${id}/relink`, { path });
  expect(res.status).toBe(200);
  const { media } = await res.json();
  expect(media.hasAudio).toBe(hasAudio);
  expect(media.audioTrack).toBe(keep ? 1 : undefined);
  expect(media.transcriptId).toBe(keep ? transcriptId : undefined);
  expect(published).toEqual([keep ? transcriptId : undefined]);
  expect(ctx.repos.tasks.get(prior.id)?.state).toBe(keep ? "running" : "cancelled");
  expect(ctx.db.prepare("SELECT media_id FROM transcription_work").all()).toHaveLength(keep ? 1 : 0);
  expect(ctx.db.prepare("SELECT media_id FROM transcription_chunks").all()).toHaveLength(keep ? 1 : 0);
  expect((await api("GET", `/projects/${project.id}/media/${id}/transcript`)).status).toBe(keep ? 200 : 404);
});

it("does not write the old recording's tracks when Locate finishes during a track check", async () => {
  const { ctx } = workspace;
  ctx.paths.ensureProject(project.id);
  const path = join(directory, "new.mov");
  writeFileSync(path, "replacement");
  writeFileSync(join(ctx.paths.media(project.id), "talk.mov"), "recording");
  ctx.repos.projects.putMedia(project.id, { id: "talk", kind: "video", name: "Talk", duration: 2, path: "talk.mov", hasAudio: true }, "ready");
  const probe = vi.spyOn(ctx.render, "probeMedia");
  const release = Promise.withResolvers<void>();
  probe.mockImplementationOnce(async () => {
    await release.promise;
    return { kind: "video", duration: 2, hasAudio: true, audioStreams: [{ index: 0 }, { index: 1 }] };
  }).mockResolvedValueOnce({ kind: "video", duration: 2, hasAudio: false });
  const selecting = api("PUT", "/media/talk/audio-track", { audioTrack: 1 });
  try {
    await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(1));
    expect((await api("PUT", `/projects/${project.id}/media/talk/relink`, { path })).status).toBe(200);
  } finally { release.resolve(); }
  expect((await selecting).status).toBe(409);
  const saved = ctx.repos.projects.getMedia("talk")!;
  expect(saved.hasAudio).toBe(false);
  expect(saved.audioTrack).toBeUndefined();
  expect(saved.audioStreams).toBeUndefined();
});
