import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { createProject, emptyTimeline } from "@scarlet/timeline";
import type { CaptionClip, Timeline } from "@scarlet/timeline";
import {
  CAPTION_RENDER_REVISION,
  ChromeNotFound,
  activeWordAt,
  alignCaptionWords,
  buildFilterGraph,
  closeCaptionBrowsers,
  cssColor,
  cubicBezier,
  hasChrome,
  planCaptionCueStates,
  renderChromeCaptions,
  renderFullCached,
  renderPlaybackSegment,
  renderRange,
  renderTimelineFrame,
  resolveCaptionRenderer,
  resolveFfmpeg,
  resolveFontFile,
  resolveWebFontFile,
  runCapture,
  segmentKey,
} from "./index.js";
import { mergeCaptionStyle } from "./captionCues.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
afterAll(async () => {
  await closeCaptionBrowsers();
});

function makeTempDir(prefix: string): string {
  const d = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  dirs.push(d);
  return d;
}

/** Wrapper that strips drawtext from ffmpeg -filters and refuses any graph mentioning drawtext. */
async function ffmpegWithoutDrawtext(dir: string): Promise<string> {
  const real = resolveFfmpeg();
  const bin = path.join(dir, "ffmpeg-no-drawtext");
  await fs.writeFile(bin, [
    "#!/bin/sh",
    "for a; do",
    `  if [ "$a" = -filters ]; then "${real}" "$@" | grep -v ' drawtext '; exit 0; fi`,
    '  case "$a" in *drawtext*) refuse=1;; *.txt) [ -f "$a" ] && grep -q drawtext "$a" && refuse=1;; esac',
    "done",
    'if [ -n "$refuse" ]; then echo "[AVFilterGraph @ 0x1] No such filter: \'drawtext\'" >&2; exit 8; fi',
    `exec "${real}" "$@"`,
  ].join("\n") + "\n", { mode: 0o755 });
  return bin;
}

describe("Chrome caption helpers", () => {
  it("validates and converts Scarlet colors to CSS and rejects filter-graph injection", () => {
    expect(cssColor("#FFFFFF")).toEqual({ css: "rgba(255, 255, 255, 1)", glowCss: "rgba(255, 255, 255, 0.45)", isLight: true });
    expect(cssColor("#00000080")).toMatchObject({ isLight: false });
    expect(cssColor("#00000080").css).toMatch(/^rgba\(0, 0, 0, 0\.50/);
    expect(cssColor("gold@0.5")).toMatchObject({ css: "color-mix(in srgb, gold 50%, transparent)", isLight: true });
    expect(() => cssColor("black@1;null")).toThrow(/color/i);
    expect(() => cssColor("red,negate")).toThrow(/color/i);
  });

  it("evaluates cubic-bezier curves smoothly from 0 to 1", () => {
    expect(cubicBezier(0.22, 1, 0.36, 1, 0)).toBe(0);
    expect(cubicBezier(0.22, 1, 0.36, 1, 1)).toBe(1);
    const q1 = cubicBezier(0.22, 1, 0.36, 1, 0.25);
    const q2 = cubicBezier(0.22, 1, 0.36, 1, 0.5);
    const q3 = cubicBezier(0.22, 1, 0.36, 1, 0.75);
    expect(q1).toBeGreaterThan(0.5);
    expect(q2).toBeGreaterThan(q1);
    expect(q3).toBeGreaterThan(q2);
    expect(q3).toBeLessThan(1);
  });

  it("aligns caption text tokens with word timings while preserving spaces, newlines, punctuation, and emoji", () => {
    const words = [
      { text: "Hello", start: 0.0, end: 0.4 },
      { text: "world", start: 0.4, end: 0.8 },
      { text: "🚀", start: 0.8, end: 1.1 },
    ];
    const aligned = alignCaptionWords("Hello, world!\n🚀", words);
    expect(aligned.map(t => t.text).join("")).toBe("Hello, world!\n🚀");
    expect(aligned.filter(t => !t.isSpace).map(t => t.wordIndex)).toEqual([0, 1, 2]);
    expect(aligned.find(t => t.text === "\n")).toEqual({ text: "\n", isSpace: true, wordIndex: -1 });

    // Micro-gap bridging keeps highlight steady across short pauses (<150ms) and clears on long pauses.
    const gapped = [
      { text: "One", start: 1.0, end: 1.3 },
      { text: "two", start: 1.4, end: 1.7 },
      { text: "three", start: 2.2, end: 2.6 },
    ];
    expect(activeWordAt(gapped, 0.8)).toBe(-1);
    expect(activeWordAt(gapped, 1.35)).toBe(0);
    expect(activeWordAt(gapped, 1.95)).toBe(-1);
    expect(activeWordAt(gapped, 2.3)).toBe(2);
  });

  it("plans minimal visual states for static, word-highlighted, animated, and single-frame cues", () => {
    const baseClip: CaptionClip = {
      id: "cap1",
      kind: "caption",
      timelineIn: 1,
      timelineOut: 4,
      text: "One two three",
      words: [
        { text: "One", start: 1.0, end: 1.8 },
        { text: "two", start: 1.8, end: 2.8 },
        { text: "three", start: 2.8, end: 3.9 },
      ],
      enabled: true,
    };
    const placement = { local0: 0, pos: 1, vis: 3, clipDur: 3 };
    const range = { start: 0, end: 5 };

    // Static cue without highlight or animation produces 1 state.
    const staticStates = planCaptionCueStates(baseClip, mergeCaptionStyle({}), placement, range, 30, false);
    expect(staticStates).toHaveLength(1);
    expect(staticStates[0]).toMatchObject({ start: 1, end: 4, activeWord: -1, opacity: 1 });

    // Karaoke highlight produces 1 state per word.
    const karaokeStates = planCaptionCueStates(baseClip, mergeCaptionStyle({ highlightColor: "#FACC15" }), placement, range, 30, false);
    expect(karaokeStates.map(s => s.activeWord)).toEqual([0, 1, 2]);
    expect(karaokeStates[0]!.start).toBeCloseTo(1, 4);
    expect(karaokeStates.at(-1)!.end).toBeCloseTo(4, 4);

    // Animated fade ramps opacity in and out while holding a steady middle state.
    const fadeStates = planCaptionCueStates(baseClip, mergeCaptionStyle({ animation: "fade" }), placement, range, 30, false);
    expect(fadeStates.length).toBeGreaterThan(3);
    expect(fadeStates[0]!.opacity).toBeLessThan(0.5);
    expect(fadeStates.some(s => s.opacity === 1 && s.end - s.start > 2)).toBe(true);
    expect(fadeStates.at(-1)!.opacity).toBeLessThan(0.5);

    // Single frame always yields exactly 1 state.
    const single = planCaptionCueStates(baseClip, mergeCaptionStyle({ highlightColor: "#FACC15", animation: "pop" }), { local0: 1.2, pos: 0, vis: 1 / 30, clipDur: 3 }, { start: 2.2, end: 2.2 + 1 / 30 }, 30, true);
    expect(single).toHaveLength(1);
    expect(single[0]!.activeWord).toBe(1);
  });

  it("selects Chrome by default when available and falls back to drawtext when absent", () => {
    expect(resolveCaptionRenderer({ captionRenderer: "drawtext" })).toEqual({ renderer: "drawtext" });
    expect(() => resolveCaptionRenderer({ captionRenderer: "chrome", chromePath: "/nonexistent/chrome" })).toThrow(ChromeNotFound);
    expect(resolveCaptionRenderer({ captionRenderer: "auto", chromePath: "/nonexistent/chrome" })).toEqual({ renderer: "drawtext" });
    expect(resolveCaptionRenderer({ env: { SCARLET_CAPTION_RENDERER: "drawtext" } })).toEqual({ renderer: "drawtext" });
  });

  it("resolves custom .woff2 and .woff brand fonts from style guide font directories", () => {
    const dir = makeTempDir("scarlet-woff2-");
    const fontDir = path.join(dir, "sg_brand", "assets", "a1");
    mkdirSync(fontDir, { recursive: true });
    const woff2 = path.join(fontDir, "BrandDisplay-Bold.woff2");
    writeFileSync(woff2, "stub-woff2");
    expect(resolveWebFontFile("BrandDisplay", { fontDirs: [dir] }, "bold")).toBe(woff2);
    expect(resolveWebFontFile("BrandDisplay-Bold.woff2", { fontDirs: [dir] })).toBe(woff2);
    expect(resolveWebFontFile("MissingFamily", { fontDirs: [dir] })).toBeUndefined();
  });

  it("keys Chrome caption segments independently of drawtext and normalizes word timing relative to segment start", () => {
    const project = createProject("Keys", { width: 320, height: 180, fps: 30, aspect: "16:9" });
    const makeTl = (offset: number, extraStyle: Record<string, unknown> = {}): Timeline => ({
      ...emptyTimeline(project.id),
      tracks: [{
        id: "cap",
        kind: "caption",
        name: "Captions",
        muted: false,
        hidden: false,
        captionStyle: { highlightColor: "#FACC15", ...extraStyle },
        clips: [{
          id: "c1",
          kind: "caption",
          timelineIn: offset + 0.5,
          timelineOut: offset + 1.5,
          text: "Hello world",
          words: [
            { text: "Hello", start: offset + 0.5, end: offset + 1.0 },
            { text: "world", start: offset + 1.0, end: offset + 1.5 },
          ],
          enabled: true,
        }],
      }],
    });

    const chromeKey = segmentKey(project, makeTl(0), { start: 0, end: 2 }, { quality: "preview", captionRenderer: "chrome" });
    const drawtextKey = segmentKey(project, makeTl(0), { start: 0, end: 2 }, { quality: "preview", captionRenderer: "drawtext" });
    expect(chromeKey).not.toBe(drawtextKey);
    expect(CAPTION_RENDER_REVISION).toBeGreaterThanOrEqual(1);

    // Shifting the cue and window by +10s keeps the same segment key (relative word timing).
    const shiftedKey = segmentKey(project, makeTl(10), { start: 10, end: 12 }, { quality: "preview", captionRenderer: "chrome" });
    expect(shiftedKey).toBe(chromeKey);
    const plainPicture = { quality: "preview", captionRenderer: "drawtext", pictureOnly: true } as const;
    expect(segmentKey(project, makeTl(10), { start: 10, end: 12 }, plainPicture))
      .toBe(segmentKey(project, makeTl(0), { start: 0, end: 2 }, plainPicture));

    // Rich style changes invalidate the cache key.
    const glassKey = segmentKey(project, makeTl(0, { backdropBlur: 12 }), { start: 0, end: 2 }, { quality: "preview", captionRenderer: "chrome" });
    const animKey = segmentKey(project, makeTl(0, { animation: "pop" }), { start: 0, end: 2 }, { quality: "preview", captionRenderer: "chrome" });
    expect(glassKey).not.toBe(chromeKey);
    expect(animKey).not.toBe(chromeKey);

    // Non-captioned segments are unaffected by captionRenderer.
    const plain = emptyTimeline(project.id);
    expect(segmentKey(project, plain, { start: 0, end: 2 }, { quality: "preview", captionRenderer: "chrome" }))
      .toBe(segmentKey(project, plain, { start: 0, end: 2 }, { quality: "preview", captionRenderer: "drawtext" }));
  });
});

/**
 * A stand-in for Chrome that speaks just enough of its protocol to open the caption page, and then, asked to draw
 * a caption, exits ("dies") or never answers ("stalls"). "broken" exits before it answers anything, and "slow"
 * says it has started only once `go` is called. Each start adds its process id to the file beside it, and each
 * request to draw a line to another.
 */
async function standInChrome(dir: string, mode: "broken" | "dies" | "stalls" | "slow") {
  const script = path.join(dir, `chrome-${mode}.cjs`);
  await fs.writeFile(script, `
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(script + ".starts")}, process.pid + "\\n");
if (${JSON.stringify(mode)} === "broken") process.exit(1);
const reply = message => fs.writeSync(4, JSON.stringify(message) + "\\0");
let waiting = Buffer.alloc(0);
const asked = fs.createReadStream(null, { fd: 3 });
asked.on("end", () => process.exit(0));
asked.on("data", chunk => {
  waiting = Buffer.concat([waiting, chunk]);
  for (let end = waiting.indexOf(0); end >= 0; end = waiting.indexOf(0)) {
    const m = JSON.parse(waiting.subarray(0, end).toString("utf8"));
    waiting = waiting.subarray(end + 1);
    const done = (result = {}) => reply({ id: m.id, result });
    if (m.method === "Browser.getVersion" && ${JSON.stringify(mode)} === "slow") {
      const wait = setInterval(() => { if (fs.existsSync(${JSON.stringify(script + ".go")})) { clearInterval(wait); done(); } }, 20);
    } else if (m.method === "Target.createTarget") done({ targetId: "target" });
    else if (m.method === "Target.attachToTarget") done({ sessionId: "session" });
    else if (m.method === "Page.navigate") { done({ loaderId: "loader" }); reply({ method: "Page.lifecycleEvent", params: { name: "load", loaderId: "loader" }, sessionId: "session" }); }
    else if (m.method === "Runtime.evaluate") {
      fs.appendFileSync(${JSON.stringify(script + ".draws")}, "asked\\n");
      if (${JSON.stringify(mode)} === "dies") process.exit(1);
    }
    else done();
  }
});
`);
  const chrome = path.join(dir, `chrome-${mode}`);
  await fs.writeFile(chrome, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
  const lines = (file: string) => fs.readFile(file, "utf8").then(text => text.split("\n").filter(Boolean), () => []);
  return {
    chrome,
    starts: () => lines(script + ".starts").then(started => started.length),
    pids: () => lines(script + ".starts").then(started => started.map(Number)),
    draws: () => lines(script + ".draws").then(asked => asked.length),
    go: () => fs.writeFile(script + ".go", ""),
  };
}

/** Wait until `check` holds, for up to `ms`. */
async function until(check: () => boolean | Promise<boolean>, ms = 8_000): Promise<void> {
  for (const end = Date.now() + ms; !(await check());) {
    if (Date.now() > end) throw new Error(`still not so after ${ms} ms`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

const running = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

describe.skipIf(process.platform === "win32")("captions when Chrome is there but fails", () => {
  const project = createProject("Fallback", { width: 320, height: 180, fps: 30, aspect: "16:9" });
  const captioned: Timeline = {
    ...emptyTimeline(project.id),
    tracks: [{ id: "cap", kind: "caption", name: "Captions", muted: false, hidden: false,
      clips: [{ id: "c1", kind: "caption", timelineIn: 0, timelineOut: 1, text: "Still here", enabled: true }] }],
  };
  const range = { start: 0, end: 1 };
  /** `work`, or "still waiting" when it hasn't settled in `ms`. */
  const settled = <T>(work: Promise<T>, ms: number) => {
    let timer: ReturnType<typeof setTimeout>;
    return Promise.race([work.finally(() => clearTimeout(timer)), new Promise<"still waiting">(resolve => { timer = setTimeout(() => resolve("still waiting"), ms); })]);
  };

  it("draws them with FFmpeg's text instead, and says so, unless Chrome was asked for by name", async () => {
    const dir = makeTempDir("scarlet-chrome-cap-fails-");
    for (const mode of ["broken", "dies"] as const) {
      const { chrome } = await standInChrome(dir, mode);
      const graph = await buildFilterGraph(project, captioned, range, { mediaRoot: dir, pictureOnly: true, captionRenderer: "auto", chromePath: chrome });
      try {
        expect(graph.graph, mode).toContain("drawtext=");
        // (FFmpeg's text may add its own note, on the font it found for the caption.)
        expect(graph.warnings[0], mode).toMatch(/^Chrome could not draw the captions \(.*Chrome exited.*\); drew them with FFmpeg's text instead\.$/);
        // The fallback is a whole render: the frame comes out with its caption on it.
        const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", ...graph.args, "-frames:v", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "-"]);
        expect(stdout.reduce((brightest, value) => Math.max(brightest, value), 0), mode).toBeGreaterThan(200);
      } finally { await graph.cleanup(); }
      // Asked for by name, its failure is the render's.
      await expect(buildFilterGraph(project, captioned, range, { mediaRoot: dir, pictureOnly: true, captionRenderer: "chrome", chromePath: chrome }))
        .rejects.toThrow(/Chrome exited/);
    }
  }, 30_000);

  it("keeps a section whose captions FFmpeg's text drew apart from Chrome's, so Chrome draws them on the next render", async () => {
    const dir = makeTempDir("scarlet-chrome-cap-fallback-cache-");
    const { chrome } = await standInChrome(dir, "broken");
    const cache = path.join(dir, "cache");
    const render = (captionRenderer: "auto" | "drawtext") => renderFullCached(project, captioned, cache, path.join(dir, `${captionRenderer}.mp4`), {
      mediaRoot: dir, quality: "delivery", hwaccel: "none", captionRenderer, chromePath: chrome,
    });
    const first = await render("auto");
    expect(first.warnings.some(warning => warning.startsWith("Chrome could not draw the captions"))).toBe(true);
    expect(first.captionFallback).toBe(true);
    expect([first.rendered, first.reused]).toEqual([1, 0]);
    // The section the editor waited for still plays, with the captions on it.
    expect((await fs.stat(path.join(dir, "auto.mp4"))).size).toBeGreaterThan(0);
    // Not reused as Chrome's: the next render with Chrome draws it again.
    const again = await render("auto");
    expect([again.rendered, again.reused]).toEqual([1, 0]);
    // It is FFmpeg's text, and is reused as that.
    const drawtext = await render("drawtext");
    expect([drawtext.rendered, drawtext.reused]).toEqual([0, 1]);
    expect(drawtext.captionFallback).toBeUndefined();
    // The same for the player's section: it plays now, and is drawn again the next time it is asked for.
    const play = () => renderPlaybackSegment(project, captioned, range, path.join(dir, "playback"), path.join(dir, "playback.mp4"), {
      mediaRoot: dir, hwaccel: "none", captionRenderer: "auto", chromePath: chrome,
    });
    for (let k = 0; k < 2; k++) {
      const result = await play();
      expect(result?.captionFallback).toBe(true);
      expect(result?.warnings.some(warning => warning.startsWith("Chrome could not draw the captions")), `play ${k}`).toBe(true);
      expect((await fs.stat(path.join(dir, "playback.mp4"))).size).toBeGreaterThan(0);
    }
  }, 60_000);

  it("stops waiting on a Chrome that has stalled when the render is stopped, and when it has not answered in time", async () => {
    const dir = makeTempDir("scarlet-chrome-cap-stalls-");
    const { chrome, starts, draws } = await standInChrome(dir, "stalls");
    const tmp = makeTempDir("scarlet-chrome-cap-stalls-out-");
    const draw = (extra: { signal?: AbortSignal; callTimeoutMs?: number }) => renderChromeCaptions({
      timeline: captioned, range, settings: project.settings, width: 320, height: 180, fps: 30, sampleRate: 48000, tmp, fontOpts: {}, chromePath: chrome, warn: () => {}, ...extra,
    });
    // Stopped once Chrome has stalled on drawing the caption: the wait ends at once, as a stop and not as a failure.
    const stop = new AbortController();
    const stopped = draw({ signal: stop.signal });
    stopped.catch(() => undefined);
    await until(async () => await draws() > 0, 20_000);
    stop.abort();
    await expect(settled(stopped, 8_000)).rejects.toMatchObject({ name: "AbortError" });
    // A stop leaves the shared Chrome running for the renders beside this one.
    expect(await starts()).toBe(1);
    // Not answered in time: a failure that says so, and that Chrome is closed, so the next render starts another.
    await expect(settled(draw({ callTimeoutMs: 300 }), 8_000)).rejects.toThrow(/^Chrome didn't answer within .* while it drew the captions\.$/);
    expect(await starts()).toBe(1);
    await expect(settled(draw({ callTimeoutMs: 300 }), 8_000)).rejects.toThrow(/Chrome didn't answer/);
    expect(await starts()).toBe(2);
  }, 60_000);

  it("closes a Chrome that finished starting after the render waiting on it was stopped, once it has been idle", async () => {
    const dir = makeTempDir("scarlet-chrome-cap-slow-");
    const { chrome, starts, pids, go } = await standInChrome(dir, "slow");
    const tmp = makeTempDir("scarlet-chrome-cap-slow-out-");
    // The 20 s idle wait, made short.
    const wait = globalThis.setTimeout;
    const idle = vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms?: number, ...args: unknown[]) => wait(run, ms === 20_000 ? 100 : ms, ...args)) as typeof setTimeout);
    try {
      const stop = new AbortController();
      const stopped = renderChromeCaptions({
        timeline: captioned, range, settings: project.settings, width: 320, height: 180, fps: 30, sampleRate: 48000, tmp, fontOpts: {}, chromePath: chrome, warn: () => {}, signal: stop.signal,
      });
      stopped.catch(() => undefined);
      await until(async () => await starts() === 1, 20_000);
      stop.abort();
      await expect(settled(stopped, 8_000)).rejects.toMatchObject({ name: "AbortError" });
      // It says it has started only now, with no render left to use it, and doesn't stay running.
      await go();
      const [pid] = await pids();
      await until(() => !running(pid!), 10_000);
    } finally {
      idle.mockRestore();
    }
  }, 40_000);
});

/** A font on this computer, to copy as a family that isn't installed. */
const systemFont = resolveFontFile("Arial");

describe.skipIf(!systemFont)("a caption font that arrives after its section was cached", () => {
  const project = createProject("Fonts", { width: 320, height: 180, fps: 30, aspect: "16:9" });
  /** Two sections: the first has a caption in the brand's font, the second none. */
  const timeline: Timeline = {
    ...emptyTimeline(project.id),
    tracks: [
      { id: "v", kind: "video", name: "Color", muted: false, hidden: false,
        clips: [{ id: "col", kind: "color", timelineIn: 0, timelineOut: 2, color: "#203040", opacity: 1, enabled: true }] },
      { id: "cap", kind: "caption", name: "Captions", muted: false, hidden: false, captionStyle: { fontFamily: "BrandSans" },
        clips: [{ id: "c1", kind: "caption", timelineIn: 0, timelineOut: 1, text: "Brand new", enabled: true }] },
    ],
  };

  it.each(["drawtext", ...(hasChrome() ? ["chrome" as const] : [])] as const)("draws the section with its captions again in it, and only that one (%s)", async captionRenderer => {
    const dir = makeTempDir("scarlet-cap-font-later-");
    const fonts = path.join(dir, "style-guide");
    mkdirSync(fonts);
    const render = () => renderFullCached(project, timeline, path.join(dir, "cache"), path.join(dir, "out.mp4"), {
      mediaRoot: dir, quality: "delivery", hwaccel: "none", segmentSeconds: 1, captionRenderer, fontDirs: [fonts],
    });
    expect((await render()).rendered).toBe(2);
    expect((await render()).reused).toBe(2);
    await fs.copyFile(systemFont!.file, path.join(fonts, "BrandSans-Regular" + path.extname(systemFont!.file)));
    const after = await render();
    expect([after.rendered, after.reused]).toEqual([1, 1]);
    expect(after.segments.map(segment => segment.cached)).toEqual([false, true]);
    expect((await render()).reused).toBe(2);
  }, 60_000);
});

describe.skipIf(!hasChrome())("Chrome caption rendering integration", () => {
  const sampleRgb = async (file: string, atSeconds: number): Promise<Buffer> => {
    const { stdout } = await runCapture(resolveFfmpeg(), [
      "-hide_banner", "-nostdin", "-loglevel", "error",
      "-ss", String(atSeconds), "-i", file, "-frames:v", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "-",
    ]);
    return stdout;
  };

  it.skipIf(process.platform === "win32")("renders captions with emoji and word highlighting even when FFmpeg has no drawtext filter", async () => {
    const dir = makeTempDir("scarlet-chrome-cap-nodt-");
    const ffmpegPath = await ffmpegWithoutDrawtext(dir);
    const project = createProject("NoDrawtext", { width: 640, height: 360, fps: 30, aspect: "16:9" });
    const tl: Timeline = {
      ...emptyTimeline(project.id),
      background: "#1E293B",
      tracks: [{
        id: "cap",
        kind: "caption",
        name: "Captions",
        muted: false,
        hidden: false,
        captionStyle: {
          fontSize: 0.08,
          fontWeight: "bold",
          color: "#FFFFFF",
          backgroundColor: "#000000B0",
          highlightColor: "#FFFF00",
          highlightStyle: "pill",
          borderRadius: 0.4,
          y: 0.8,
        },
        clips: [{
          id: "c1",
          kind: "caption",
          timelineIn: 0.1,
          timelineOut: 1.9,
          text: "Launch day 🚀 ready",
          words: [
            { text: "Launch", start: 0.1, end: 0.7 },
            { text: "day", start: 0.7, end: 1.2 },
            { text: "🚀", start: 1.2, end: 1.5 },
            { text: "ready", start: 1.5, end: 1.9 },
          ],
          enabled: true,
        }],
      }],
    };
    const out = path.join(dir, "captioned.mp4");
    const res = await renderRange(project, tl, { start: 0, end: 2 }, out, {
      mediaRoot: dir,
      quality: "delivery",
      hwaccel: "none",
      ffmpegPath,
      captionRenderer: "chrome",
    });
    expect(res.warnings).toEqual([]);

    // Active word highlight changes pixels between word 0 (0.3s) and word 3 (1.7s).
    const f1 = await sampleRgb(out, 0.3);
    const f2 = await sampleRgb(out, 1.7);
    expect(f1.equals(f2)).toBe(false);

    // Full cached export also succeeds without drawtext.
    const fullOut = path.join(dir, "full.mp4");
    await renderFullCached(project, tl, path.join(dir, "cache"), fullOut, {
      mediaRoot: dir,
      quality: "delivery",
      hwaccel: "none",
      ffmpegPath,
      captionRenderer: "chrome",
    });
    expect((await fs.stat(fullOut)).size).toBeGreaterThan(0);
  }, 30_000);

  it("composites frosted-glass backdropBlur and cubic-bezier fade/pop animations cleanly", async () => {
    const dir = makeTempDir("scarlet-chrome-cap-glass-");
    const project = createProject("Glass", { width: 320, height: 180, fps: 30, aspect: "16:9" });
    const makeTl = (backdropBlur: number, animation: "none" | "pop" = "none"): Timeline => ({
      ...emptyTimeline(project.id),
      background: "#000000",
      tracks: [
        {
          id: "v1",
          kind: "video",
          name: "Color",
          muted: false,
          hidden: false,
          clips: [
            { id: "col1", kind: "color", timelineIn: 0, timelineOut: 1.5, color: "#FF3B30", opacity: 1, enabled: true, transform: { x: -0.25, y: 0, scale: 0.5, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 } },
            { id: "col2", kind: "color", timelineIn: 0, timelineOut: 1.5, color: "#007AFF", opacity: 1, enabled: true, transform: { x: 0.25, y: 0, scale: 0.5, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 } },
          ],
        },
        {
          id: "cap",
          kind: "caption",
          name: "Captions",
          muted: false,
          hidden: false,
          captionStyle: {
            fontSize: 0.10,
            fontWeight: "bold",
            color: "#FFFFFF",
            backgroundColor: "#0F172A66",
            backdropBlur,
            animation,
            y: 0.5,
          },
          clips: [{ id: "c1", kind: "caption", timelineIn: 0, timelineOut: 1.5, text: "Frosted glass pill", enabled: true }],
        },
      ],
    });

    const plainOut = path.join(dir, "plain.mp4");
    const glassOut = path.join(dir, "glass.mp4");
    const animOut = path.join(dir, "anim.mp4");
    await renderRange(project, makeTl(0), { start: 0, end: 1 }, plainOut, { mediaRoot: dir, quality: "delivery", hwaccel: "none", captionRenderer: "chrome" });
    await renderRange(project, makeTl(16), { start: 0, end: 1 }, glassOut, { mediaRoot: dir, quality: "delivery", hwaccel: "none", captionRenderer: "chrome" });
    await renderRange(project, makeTl(12, "pop"), { start: 0, end: 1 }, animOut, { mediaRoot: dir, quality: "delivery", hwaccel: "none", captionRenderer: "chrome" });

    // Frosted glass alters the video pixels behind the pill compared to unblurred translucent background.
    const plainMid = await sampleRgb(plainOut, 0.5);
    const glassMid = await sampleRgb(glassOut, 0.5);
    expect(plainMid.equals(glassMid)).toBe(false);

    // Pop animation changes frame 0 (entering) vs frame 15 (settled).
    const animStart = await sampleRgb(animOut, 0);
    const animMid = await sampleRgb(animOut, 0.5);
    expect(animStart.equals(animMid)).toBe(false);

    // Single-frame renderTimelineFrame also works with frosted glass + Chrome captions.
    const jpeg = await renderTimelineFrame(project, makeTl(12), { start: 0.5, end: 0.5 + 1 / 30 }, dir, undefined, 320, { captionRenderer: "chrome" });
    expect(jpeg.length).toBeGreaterThan(1000);
    expect(jpeg[0]).toBe(0xff);
    expect(jpeg[1]).toBe(0xd8);
  }, 30_000);

  it("batches long unsegmented ranges with >24 word states into a single ffconcat track cleanly", async () => {
    const dir = makeTempDir("scarlet-chrome-cap-concat-");
    const project = createProject("ManyWords", { width: 320, height: 180, fps: 10, aspect: "16:9" });
    const words = Array.from({ length: 28 }, (_, i) => ({
      text: `w${i}`,
      start: i * 0.1,
      end: (i + 1) * 0.1,
    }));
    const tl: Timeline = {
      ...emptyTimeline(project.id),
      tracks: [{
        id: "cap",
        kind: "caption",
        name: "Captions",
        muted: false,
        hidden: false,
        captionStyle: { fontSize: 0.08, highlightColor: "#22C55E", y: 0.8 },
        clips: [{
          id: "c1",
          kind: "caption",
          timelineIn: 0,
          timelineOut: 2.8,
          text: words.map(w => w.text).join(" "),
          words,
          enabled: true,
        }],
      }],
    };
    const graph = await buildFilterGraph(project, tl, { start: 0, end: 2.8 }, { mediaRoot: dir, pictureOnly: true, captionRenderer: "chrome" });
    try {
      expect(graph.inputs).toHaveLength(1);
      expect(graph.inputs[0]).toMatch(/\.ffconcat$/);
      expect(graph.graph).toContain("overlay=");
    } finally {
      await graph.cleanup();
    }
    const out = path.join(dir, "many.mp4");
    await renderRange(project, tl, { start: 0, end: 2.8 }, out, { mediaRoot: dir, quality: "delivery", hwaccel: "none", captionRenderer: "chrome" });
    expect((await fs.stat(out)).size).toBeGreaterThan(0);
  }, 30_000);
});
