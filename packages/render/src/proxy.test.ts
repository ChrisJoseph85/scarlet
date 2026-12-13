import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import * as encoder from "./encoder.js";
import * as exec from "./exec.js";
import * as probe from "./probe.js";
import { makeProxy } from "./proxy.js";

it("takes the requested checkpoint next, keeps completed work and assembles in source order", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-chunk-order-"));
  const times: number[] = [];
  let manifest: string | undefined;
  let demand: number | undefined;
  vi.spyOn(probe, "probeMedia").mockResolvedValue({
    videoStartPts: 0, videoStart: 0, fps: 30, hasVideo: true, duration: 1800, width: 3840, height: 2160,
    previewClock: { frameRate: "30/1", startPts: 0 },
  } as probe.ProbeResult);
  vi.spyOn(exec, "runFfmpeg").mockImplementation(async args => {
    if (args.includes("-ss")) {
      times.push(Number(args[args.indexOf("-ss") + 1]));
      if (times.length === 1) demand = 901;
      if (times.length === 2) demand = 0; // Already there. Don't encode twice.
    } else manifest = await readFile(args[args.indexOf("-i") + 1]!, "utf8");
    await writeFile(args.at(-1)!, "video");
    return { stderr: "" };
  });
  try {
    await makeProxy("source.mp4", join(dir, "copy.mp4"), {
      checkpointDir: dir, height: 540, hwaccel: "none",
      takePriorityTime: () => { const time = demand; demand = undefined; return time; },
    });
    expect(times.indexOf(900) + 1).toBe(2);
    expect(times).toHaveLength(60);
    expect(new Set(times).size).toBe(times.length);
    expect(manifest?.match(/^file .+$/gm)).toEqual(Array.from({ length: 60 }, (_, i) => "file " + i + ".mp4"));
  } finally {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  }
});

it("keeps preview progress moving forward when a decoder retries from a saved part", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-proxy-retry-"));
  const progress: number[] = [], retries: string[] = [], cpu: number[] = [];
  vi.spyOn(probe, "probeMedia").mockResolvedValue({
    videoStartPts: 0, videoStart: 0, fps: 30, hasVideo: true, videoCodec: "h264", duration: 95, width: 1280, height: 720,
    previewClock: { frameRate: "30/1", startPts: 0 },
  } as probe.ProbeResult);
  vi.spyOn(encoder, "resolveEncoding").mockResolvedValue({
    name: "h264_videotoolbox", cacheKey: "videotoolbox", args: [], pixelFormat: "yuv420p",
  });
  vi.spyOn(exec, "runFfmpeg").mockImplementation(async (args, opts) => {
    if (args.includes("-ss")) {
      const start = Number(args[args.indexOf("-ss") + 1]);
      if (!args.includes("-hwaccel")) cpu.push(start);
      opts?.onProgress?.(2);
      if (start === 30 && args.includes("-hwaccel")) {
        opts?.onProgress?.(17);
        throw new exec.FfmpegError("decode failed", "ffmpeg", args, 1, "decode failed");
      }
    } else opts?.onProgress?.(95);
    await writeFile(args.at(-1)!, "video");
    return { stderr: "" };
  });
  try {
    await makeProxy("source.mp4", join(dir, "copy.mp4"), {
      checkpointDir: dir, hwaccel: "videotoolbox", onProgress: p => progress.push(p), onFallback: stage => retries.push(stage),
    });
    expect(retries).toEqual(["decode"]);
    expect(cpu).toEqual([30, 60, 90]);
    expect(progress).toContain(0.9 * 47 / 95);
    expect(progress).toEqual([...new Set(progress)].sort((a, b) => a - b));
    expect(progress.at(-1)).toBe(1);
  } finally {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  }
});

function mockHevcCamera() {
  vi.spyOn(probe, "probeMedia").mockResolvedValue({
    videoStartPts: 0, videoStart: 0, fps: 30, hasVideo: true, videoCodec: "hevc", duration: 155,
    width: 3840, height: 2160, previewClock: { frameRate: "30/1", startPts: 0 },
  } as probe.ProbeResult);
  vi.spyOn(encoder, "resolveEncoding").mockResolvedValue({
    name: "h264_videotoolbox", cacheKey: "videotoolbox", args: [], pixelFormat: "yuv420p",
  });
}

it.each([[1, 1], [3, 3], [8, 4]])("limits %i requested HEVC sessions to %i without duplicating work", async (checkpointConcurrency, expected) => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-hevc-parts-"));
  const starts: number[] = [];
  let active = 0, peak = 0, manifest = "";
  mockHevcCamera();
  vi.spyOn(exec, "runFfmpeg").mockImplementation(async args => {
    if (args.includes("-ss")) {
      expect(args).toContain("videotoolbox");
      starts.push(Number(args[args.indexOf("-ss") + 1]));
      peak = Math.max(peak, ++active);
    } else manifest = await readFile(args[args.indexOf("-i") + 1]!, "utf8");
    await writeFile(args.at(-1)!, "video");
    if (args.includes("-ss")) active--;
    return { stderr: "" };
  });
  try {
    let request: number | undefined = 125;
    await makeProxy("camera.mov", join(dir, "copy.mp4"), {
      checkpointDir: dir, checkpointConcurrency, hwaccel: "auto",
      takePriorityTime: () => { const next = request; request = undefined; return next; },
    });
    expect(peak).toBe(expected);
    expect(starts[0]).toBe(120);
    expect(starts.sort((a, b) => a - b)).toEqual([0, 30, 60, 90, 120, 150]);
    expect(manifest.match(/^file .+$/gm)).toEqual(Array.from({ length: 6 }, (_, i) => "file " + i + ".mp4"));
  } finally {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  }
});

it("drains outstanding HEVC writes and resumes on one hardware session when the device is busy", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-hevc-busy-"));
  const starts: number[] = [];
  let busy = false, drained = false;
  mockHevcCamera();
  vi.spyOn(exec, "runFfmpeg").mockImplementation(async (args, opts) => {
    if (args.includes("-ss")) {
      expect(args).toContain("videotoolbox");
      const start = Number(args[args.indexOf("-ss") + 1]);
      starts.push(start);
      if (busy) expect(drained).toBe(true);
      else if (start === 30) {
        // The first worker publishes 0 and tries 60 while this one is still writing.
        const signal = opts!.signal!;
        await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
        drained = true;
        signal.throwIfAborted();
      } else if (start === 60) {
        busy = true;
        throw new exec.FfmpegError("device busy", "ffmpeg", args, 1, "device busy");
      }
    }
    await writeFile(args.at(-1)!, "video");
    return { stderr: "" };
  });
  try {
    const result = await makeProxy("camera.mov", join(dir, "copy.mp4"), {
      checkpointDir: dir, checkpointConcurrency: 2, hwaccel: "videotoolbox",
    });
    expect(starts).toEqual([0, 30, 60, 30, 60, 90, 120, 150]);
    expect(result.encoder).toBe("h264_videotoolbox");
    expect(result.warnings.join(" ")).toContain("one at a time");
  } finally {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  }
});

it("stops all HEVC sessions on cancellation without retrying", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-hevc-stop-"));
  const stop = new AbortController();
  const signals: AbortSignal[] = [];
  mockHevcCamera();
  vi.spyOn(exec, "runFfmpeg").mockImplementation(async (_args, opts) => {
    const signal = opts!.signal!;
    signals.push(signal);
    if (signals.length === 3) stop.abort();
    if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    signal.throwIfAborted();
    throw new Error("Worker continued after cancellation");
  });
  try {
    await expect(makeProxy("camera.mov", join(dir, "copy.mp4"), {
      checkpointDir: dir, checkpointConcurrency: 3, hwaccel: "auto", signal: stop.signal,
    })).rejects.toMatchObject({ name: "AbortError" });
    expect(signals).toHaveLength(3);
    expect(signals.every(signal => signal.aborted)).toBe(true);
    expect(probe.probeMedia).toHaveBeenCalledTimes(1);
  } finally {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  }
});
