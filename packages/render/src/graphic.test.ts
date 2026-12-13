import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createProject, makeMediaClip, type Project, type Timeline } from "@scarlet/timeline";
import { ChromeNotFound, chromeCandidates, findChrome, graphicCoverage, graphicOver, hasChrome, pdfPageCount, pdfPages, pngIsFullyOpaque, renderPdfDocument, probeMedia, renderGraphic, renderGraphicStill, renderTimelineFrame, runCapture, type GraphicLegibilitySample } from "./index.js";
import { resolveFfmpeg, resolveFfprobe } from "./exec.js";
import { frameRuns } from "./graphic.js";
import * as cdp from "./chromeCdp.js";

let dir: string;

beforeAll(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), "scarlet-graphic-test-")); });
afterAll(async () => { await fs.rm(dir, { recursive: true, force: true }); });

/** A red bar that slides in from the left over the first half second, then holds, in a font that isn't installed. */
const PAGE = `<!doctype html><html><head><style>
html,body{margin:0;width:100%;height:100%;background:transparent}
.bar{position:absolute;left:10%;top:60%;width:40%;height:20%;background:#ff0000;animation:in .5s linear both}
.word{position:absolute;left:5%;top:5%;color:#fff;font:20px "Scarlet Test Missing Face", sans-serif}
@keyframes in{from{transform:translateX(-200%)}to{transform:none}}
</style></head><body><div class="bar"></div><div class="word">Hi</div></body></html>`;

/** RGB of one pixel of a picture ffmpeg can read. */
async function pixel(file: string, x: number, y: number): Promise<[number, number, number]> {
  const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-i", file, "-vf", `crop=2:2:${x}:${y}`, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"]);
  return [stdout[0]!, stdout[1]!, stdout[2]!];
}

describe("finding Chrome", () => {
  it("names every place it looked when there is no browser", () => {
    expect(() => findChrome(path.join(os.tmpdir(), "no-such-chrome"))).toThrow(ChromeNotFound);
    expect(() => findChrome(undefined, { SCARLET_CHROME: "/nowhere/chrome" })).toThrow(/SCARLET_CHROME and \/nowhere\/chrome/);
    expect(chromeCandidates("darwin", { HOME: "/Users/editor" })[0]).toBe("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
    expect(chromeCandidates("win32", { PROGRAMFILES: "C:\\Program Files" })).toContain("C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe");
    expect(chromeCandidates("linux", { PATH: "/usr/bin" })).toContain("/usr/bin/chrome-headless-shell");
  });
});

describe("splitting a graphic's frames between tabs", () => {
  it("gives each tab one unbroken run, in order, covering every frame once", () => {
    expect(frameRuns(10, 4)).toEqual([{ start: 0, end: 2 }, { start: 2, end: 5 }, { start: 5, end: 7 }, { start: 7, end: 10 }]);
    expect(frameRuns(3, 4)).toEqual([{ start: 0, end: 1 }, { start: 1, end: 2 }, { start: 2, end: 3 }]);
    expect(frameRuns(90, 1)).toEqual([{ start: 0, end: 90 }]);
  });
});

describe.skipIf(process.platform === "win32")("a Chrome that never answers", () => {
  it("stops at once when cancelled while Chrome starts, and leaves no process or profile behind", async () => {
    const html = path.join(dir, "silent.html");
    await fs.writeFile(html, "<!doctype html><p>hi</p>");
    const seen = path.join(dir, "silent-chrome.txt");
    const chrome = path.join(dir, "silent-chrome");
    await fs.writeFile(chrome, `#!/bin/sh\nfor a; do case "$a" in --user-data-dir=*) echo "\${a#--user-data-dir=}" > "${seen}";; esac; done\necho $$ >> "${seen}"\nexec sleep 60\n`, { mode: 0o755 });
    const controller = new AbortController();
    const drawing = renderGraphicStill({ htmlFile: html, width: 64, height: 64, time: 0, chromePath: chrome, signal: controller.signal });
    drawing.catch(() => undefined);
    // Stopped once the browser is up and waiting to answer.
    for (let i = 0; i < 200 && (await fs.readFile(seen, "utf8").catch(() => "")).trim().split("\n").length < 2; i++) await new Promise(r => setTimeout(r, 25));
    const stopped = Date.now();
    controller.abort();
    await expect(drawing).rejects.toThrow(/abort/i);
    expect(Date.now() - stopped).toBeLessThan(5000);
    const [profile, pid] = (await fs.readFile(seen, "utf8")).trim().split("\n");
    await expect(fs.stat(profile!)).rejects.toThrow();
    expect(() => process.kill(Number(pid), 0)).toThrow();
  });
});

describe.skipIf(!hasChrome())("drawing a graphic", () => {
  it("writes a graphic's colours with the BT.709 matrix the footage uses, and shows them so laid over a picture", async () => {
    const html = path.join(dir, "red.html");
    await fs.writeFile(html, "<!doctype html><html><body style=\"margin:0;background:#ff0000\"></body></html>");
    const output = path.join(dir, "red.mov");
    await renderGraphic({ htmlFile: html, width: 64, height: 64, fps: 30, duration: 1 / 30, output });
    const { stdout: tags } = await runCapture(resolveFfprobe(), ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=color_space,color_primaries,color_transfer,color_range", "-of", "csv=p=0", output]);
    // Some ffmpeg builds don't write the range into a ProRes movie; unknown reads as limited range, as tv does.
    const [range, ...matrix] = tags.toString().trim().split(",");
    expect(["tv", "unknown"]).toContain(range);
    expect(matrix).toEqual(["bt709", "bt709", "bt709"]);
    // Read as BT.709 video, as the footage it is laid over is, the red is still red.
    const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-i", output, "-vf", "scale=in_color_matrix=bt709:in_range=tv,format=rgb24", "-frames:v", "1", "-f", "rawvideo", "pipe:1"]);
    const [r, g, b] = [stdout[32 * 64 * 3 + 96]!, stdout[32 * 64 * 3 + 97]!, stdout[32 * 64 * 3 + 98]!];
    expect(r).toBeGreaterThan(245);
    expect(Math.max(g, b)).toBeLessThan(10);
    // The check picture over grey shows the same red.
    const jpeg = path.join(dir, "red-over.jpg");
    await fs.writeFile(jpeg, await graphicOver(output, 0, null, { width: 64, height: 64 }));
    const [jr, jg, jb] = await pixel(jpeg, 32, 32);
    expect(jr).toBeGreaterThan(235);
    expect(Math.max(jg, jb)).toBeLessThan(25);
  });

  const fade = (timing: string) => `<!doctype html><style>
    div{position:absolute;inset:0;background:red;animation:fade ${timing}}
    @keyframes fade{from{opacity:0}}
  </style><div></div>`;
  const alpha = async (file: string) => {
    const { stdout } = await runCapture(resolveFfmpeg(), [
      "-v", "error", "-i", file, "-vf", "alphaextract,format=gray,crop=1:1:32:32", "-f", "rawvideo", "pipe:1",
    ]);
    return [...stdout];
  };

  it("starts a fade fully transparent on frame zero", async () => {
    const htmlFile = path.join(dir, "fade.html");
    await fs.writeFile(htmlFile, fade(".3s both"));
    const still = path.join(dir, "fade.png");
    await fs.writeFile(still, (await renderGraphicStill({ htmlFile, width: 64, height: 64, time: 0 })).png);
    expect(await alpha(still)).toEqual([0]);
  });

  it("keeps a short fade even when the page waits before capture", async () => {
    // With no fill, the animation disappears from getAnimations once it ends.
    // Let more than its whole duration pass after navigation, before each worker starts.
    const htmlFile = path.join(dir, "short-fade.html");
    await fs.writeFile(htmlFile, fade(".1s linear"));
    const open = cdp.openPage;
    const slow = vi.spyOn(cdp, "openPage").mockImplementation(async (...args) => {
      const loaded = await open(...args);
      await new Promise(resolve => setTimeout(resolve, 250));
      return loaded;
    });
    try {
      const result = await renderGraphic({ htmlFile, width: 64, height: 64, fps: 20, duration: 0.2, pages: 1, autoFormat: true, output: path.join(dir, "fade.mov") });
      expect(result.format).toBe("mov");
      const frames = await alpha(result.output);
      expect(frames).toEqual([0, expect.closeTo(128, -1), 255, 255]);
    } finally { slow.mockRestore(); }
  });

  it("writes every frame with alpha, steps CSS animations by the frame's time, and names a font it couldn't find", async () => {
    const html = path.join(dir, "bar.html");
    await fs.writeFile(html, PAGE);
    const output = path.join(dir, "bar.mov");
    const result = await renderGraphic({ htmlFile: html, width: 320, height: 180, fps: 10, duration: 1, output });
    expect(result.frames).toBe(10);
    // A page with an animation is drawn at every frame.
    expect(result.drawn).toBe(10);
    expect(result.missingFonts).toEqual([{ family: "Scarlet Test Missing Face", sample: "Hi" }]);
    const probe = await probeMedia(output);
    expect(probe).toMatchObject({ hasAlpha: true, width: 320, height: 180, fps: 10 });
    expect(probe.duration).toBeCloseTo(1, 1);

    // Halfway through the slide the bar has moved half its run; once in, it sits at 10% to 50% of the width.
    const [early, settled] = await graphicCoverage(output, [0.25, 0.8], { width: 320, height: 180 });
    expect(settled!.box).toMatchObject({ left: expect.closeTo(0.025, 1), right: expect.closeTo(0.5, 1), bottom: expect.closeTo(0.8, 1) });
    expect(early!.box!.right).toBeLessThan(0.2);

    // Laid over a blue picture in the render graph, the bar is red and the rest of the frame stays blue.
    const blue = path.join(dir, "blue.mp4");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=blue:s=320x180:d=2:r=10", "-c:v", "libx264", "-pix_fmt", "yuv420p", blue]);
    const project: Project = createProject("Graphic", { width: 320, height: 180, fps: 10, aspect: "custom" });
    project.media.push(
      { id: "bg", kind: "video", name: "blue.mp4", path: "blue.mp4", duration: 2, fps: 10, width: 320, height: 180, hasAudio: false, hasAlpha: false },
      { id: "gfx", kind: "graphic", name: "bar.mov", path: "bar.mov", duration: 1, fps: 10, width: 320, height: 180, hasAudio: false, hasAlpha: true },
    );
    const timeline: Timeline = {
      version: "draft", parent: null, projectId: project.id, name: "Main", background: "#000000", markers: [], captionStyle: {},
      tracks: [
        { id: "v1", kind: "video", name: "V1", muted: false, hidden: false, clips: [makeMediaClip("bg", 0, 2, 0, { id: "c1" })] },
        { id: "v2", kind: "video", name: "V2", muted: false, hidden: false, clips: [makeMediaClip("gfx", 0, 1, 0.5, { id: "g1" })] },
      ],
    } as Timeline;
    const frame = path.join(dir, "frame.jpg");
    const jpeg = await renderTimelineFrame(project, timeline, { start: 1.3, end: 1.4 }, dir, undefined, 320);
    await fs.writeFile(frame, jpeg);
    const [r, g, b] = await pixel(frame, 96, 126);
    expect(r).toBeGreaterThan(200);
    expect(g + b).toBeLessThan(80);
    const [r2, , b2] = await pixel(frame, 250, 30);
    expect(b2).toBeGreaterThan(200);
    expect(r2).toBeLessThan(60);
  });

  it("writes every frame of a short still and reports progress before the four-frame hold optimization", async () => {
    const htmlFile = path.join(dir, "short-still.html");
    await fs.writeFile(htmlFile, '<!doctype html><style>body{background:rgba(255,0,0,.5)}</style>');
    const output = path.join(dir, "short-still.mov");
    const progress: number[] = [];
    const result = await renderGraphic({
      htmlFile, width: 64, height: 64, fps: 10, duration: 0.3, output, onProgress: fraction => progress.push(fraction),
    });
    expect(result).toMatchObject({ format: "mov", frames: 3, drawn: 2, identicalFrames: true });
    expect(result.holds).toBeUndefined();
    expect(progress).toEqual([1 / 3, 2 / 3, 1]);
    expect(await alpha(output)).toEqual(Array(3).fill(expect.closeTo(128, -1)));
  });

  it("removes a short still cancelled between frames", async () => {
    const htmlFile = path.join(dir, "cancel-still.html");
    await fs.writeFile(htmlFile, "<!doctype html><body>Still</body>");
    const output = path.join(dir, "cancel-still.mov");
    await fs.writeFile(output, "stale");
    const controller = new AbortController();
    const progress: number[] = [];
    await expect(renderGraphic({
      htmlFile, width: 64, height: 64, fps: 10, duration: 0.3, output, signal: controller.signal,
      onProgress: fraction => { progress.push(fraction); controller.abort(); },
    })).rejects.toThrow(/abort/i);
    expect(progress).toEqual([1 / 3]);
    await expect(fs.stat(output)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("draws a page that doesn't change twice and holds it for its length, and draws one a script changes in full", async () => {
    const card = `<!doctype html><html><head><style>html,body{margin:0;background:transparent}
      .card{position:absolute;left:10%;top:20%;width:40%;height:60%;background:rgb(255,0,0)}</style></head><body><div class="card"></div></body></html>`;
    const html = path.join(dir, "card.html");
    await fs.writeFile(html, card);
    const output = path.join(dir, "card.mov");
    const result = await renderGraphic({ htmlFile: html, width: 320, height: 180, fps: 10, duration: 3, output });
    expect(result).toMatchObject({ frames: 30, drawn: 2 });
    const probe = await probeMedia(output);
    expect(probe).toMatchObject({ hasAlpha: true, width: 320, height: 180, fps: 10 });
    expect(probe.duration).toBeCloseTo(3, 1);
    const [start, end] = await graphicCoverage(output, [0, 2.9], { width: 320, height: 180 });
    expect(start!.box).toMatchObject({ left: expect.closeTo(0.1, 1), right: expect.closeTo(0.5, 1), top: expect.closeTo(0.2, 1), bottom: expect.closeTo(0.8, 1) });
    expect(end!.box).toEqual(start!.box);

    // The same card moved by the page's own clock is not a still, though it has no CSS animation.
    const moved = path.join(dir, "moved.html");
    await fs.writeFile(moved, card.replace("</body>", `<script>window.scarletSeek = s => { document.querySelector(".card").style.left = (10 + s * 10) + "%"; };</script></body>`));
    const all = await renderGraphic({ htmlFile: moved, width: 320, height: 180, fps: 10, duration: 1, output: path.join(dir, "moved.mov") });
    expect(all).toMatchObject({ frames: 10, drawn: 10 });

    // A scarletSeek graphic that animates in, holds static, and animates out skips Chrome captures during the static hold
    // and reuses the encoded ProRes hold frame while preserving exact duration, alpha and motion.
    const gated = path.join(dir, "gated.html");
    await fs.writeFile(gated, card.replace("</body>", `<script>
      const box = document.querySelector(".card");
      window.scarletSeek = t => {
        const enter = Math.max(0, Math.min(1, t / 0.3));
        const exit = Math.max(0, Math.min(1, (3 - t) / 0.3));
        const g = Math.min(enter, exit);
        box.style.transform = "translate3d(" + ((1 - g) * 200).toFixed(2) + "px, 0px, 0px)";
      };
      window.scarletSeek(0);
    </script></body>`));
    const gatedOut = path.join(dir, "gated.mov");
    const gatedRes = await renderGraphic({ htmlFile: gated, width: 320, height: 180, fps: 10, duration: 3, output: gatedOut });
    expect(gatedRes.frames).toBe(30);
    expect(gatedRes.drawn).toBeLessThan(15);
    const gatedProbe = await probeMedia(gatedOut);
    expect(gatedProbe).toMatchObject({ hasAlpha: true, width: 320, height: 180, fps: 10 });
    expect(gatedProbe.duration).toBeCloseTo(3, 1);
    const [mid, late] = await graphicCoverage(gatedOut, [1.5, 2.85], { width: 320, height: 180 });
    expect(mid!.box).toMatchObject({ left: expect.closeTo(0.1, 1), right: expect.closeTo(0.5, 1) });
    expect(late!.box!.left).toBeGreaterThan(0.3);
  });

  it("draws one moment as a transparent PNG at the size asked", async () => {
    const html = path.join(dir, "still.html");
    await fs.writeFile(html, PAGE);
    const { png, missingFonts } = await renderGraphicStill({ htmlFile: html, width: 320, height: 180, time: 0.8, outputWidth: 160 });
    expect(missingFonts).toHaveLength(1);
    const file = path.join(dir, "still.png");
    await fs.writeFile(file, png);
    expect(png.readUInt32BE(16)).toBe(160);
    expect(png.readUInt32BE(20)).toBe(90);
    const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-i", file, "-vf", "crop=1:1:150:10", "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1"]);
    expect(stdout[3]).toBe(0);
  });

  it("draws the same frames on several tabs as on one, so slow motion doesn't shake", async () => {
    // A card that drifts and grows a little, as a lower third does: Chrome keeps such a layer's picture from frame to
    // frame, so tabs taking turns drew neighbouring frames from different histories and the card shook (2026-12-01).
    const html = path.join(dir, "drift.html");
    await fs.writeFile(html, `<!doctype html><html><body style="margin:0;background:transparent">
      <div id="card" style="position:absolute;left:20px;top:20px;width:200px;padding:12px;background:rgba(16,16,16,.9);color:#fff;
        font:700 28px Helvetica, Arial, sans-serif;will-change:transform,opacity">SHA-256 backbone</div>
      <script>window.scarletSeek = t => { const card = document.getElementById("card");
        card.style.opacity = Math.min(1, t / 0.3).toFixed(4);
        card.style.transform = "translate3d(0," + (Math.sin(t * 1.4) * 5).toFixed(1) + "px,0) scale(" + (1 + t * 0.01).toFixed(4) + ")"; };
      window.scarletSeek(0);</script></body></html>`);
    /** Where the card's white text sits on each frame, to a fraction of a pixel. */
    const textPlaces = async (pages: number) => {
      const out = await renderGraphic({ htmlFile: html, width: 320, height: 180, fps: 30, duration: 1, output: path.join(dir, `drift-${pages}.mov`), pages });
      const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-i", out.output, "-f", "rawvideo", "-pix_fmt", "gray", "pipe:1"]);
      const size = 320 * 180;
      return Array.from({ length: stdout.length / size }, (_, f) => {
        let sum = 0, x = 0, y = 0;
        for (let i = 0; i < size; i++) { const v = stdout[f * size + i]! - 200; if (v > 0) { sum += v; x += v * (i % 320); y += v * Math.floor(i / 320); } }
        return { x: x / sum, y: y / sum };
      });
    };
    // Each tab draws one unbroken run, so within a run the text moves as evenly as it does drawn on one tab.
    const one = await textPlaces(1), four = await textPlaces(4);
    expect(four.length).toBe(30);
    const starts = new Set(frameRuns(30, 4).map(r => r.start));
    const within = Array.from({ length: 30 - 12 }, (_, n) => n + 12).filter(i => !starts.has(i) && !starts.has(i - 1));
    const shake = (places: Array<{ x: number; y: number }>) => Math.sqrt(within.flatMap(i => (["x", "y"] as const)
      .map(k => (places[i]![k] - 2 * places[i - 1]![k] + places[i - 2]![k]) ** 2)).reduce((a, b) => a + b, 0) / (within.length * 2));
    expect(shake(four)).toBeLessThan(shake(one) * 1.2 + 0.02);
  });

  it("draws the page at the scale asked, laid out at its own size", async () => {
    const html = path.join(dir, "sharp.html");
    await fs.writeFile(html, `<!doctype html><html><body style="margin:0;background:transparent">
      <div style="position:absolute;left:0;top:0;width:50%;height:100%;background:#0f0;animation:a 1s linear both"></div>
      <style>@keyframes a{from{opacity:.5}to{opacity:1}}</style></body></html>`);
    const result = await renderGraphic({ htmlFile: html, width: 200, height: 100, scale: 2, fps: 10, duration: 0.5, output: path.join(dir, "sharp.mov"), pages: 2 });
    const probed = await probeMedia(result.output);
    expect([probed.width, probed.height]).toEqual([400, 200]);
    expect(result.frames).toBe(5);
    // The left half is the page's 50%, so the box was laid out at 200 pixels and drawn at 400.
    expect((await pixel(result.output, 190, 100))[1]).toBeGreaterThan(200);
    expect((await pixel(result.output, 210, 100))[1]).toBeLessThan(40);
  });

  it("calls the page's own seek, and reports a script error and a file the page couldn't load", async () => {
    const html = path.join(dir, "seek.html");
    await fs.writeFile(html, `<!doctype html><html><body style="margin:0;background:transparent"><link rel="stylesheet" href="missing.css">
      <div id="box" style="position:absolute;top:0;height:100%;width:10%;background:#0f0"></div>
      <script>window.scarletSeek = async t => { document.getElementById("box").style.left = (t * 80) + "%"; };
      setTimeout(() => { throw new Error("boom"); }, 0);</script></body></html>`);
    const output = path.join(dir, "seek.mov");
    const result = await renderGraphic({ htmlFile: html, width: 200, height: 100, fps: 4, duration: 1, output, pages: 2 });
    expect(result.problems.join(" ")).toMatch(/boom/);
    expect(result.problems.join(" ")).toMatch(/missing\.css|ERR_FILE_NOT_FOUND|Failed to load/);
    const boxes = await graphicCoverage(output, [0, 0.5, 0.75], { width: 200, height: 100 });
    expect(boxes.map(b => b.box?.left)).toEqual([0, expect.closeTo(0.4, 1), expect.closeTo(0.6, 1)]);
  });

  it("draws a PDF's pages for a model that can't open the file, and leaves out pages past its end", async () => {
    // Two pages, the first with a red heading.
    const page = (text: string, color: string) => `BT /F1 32 Tf ${color} rg 72 700 Td (${text}) Tj ET`;
    const stream = (body: string) => `<< /Length ${body.length} >>\nstream\n${body}\nendstream`;
    const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
      ...[6, 7].map(contents => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents ${contents} 0 R >>`),
      "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>", stream(page("Brand guide", "0.87 0 0")), stream(page("Lower thirds", "0 0 0"))];
    let body = "%PDF-1.4\n";
    const offsets = objects.map((object, i) => {
      const at = body.length;
      body += `${i + 1} 0 obj\n${object}\nendobj\n`;
      return at;
    });
    const xref = offsets.map(at => `${String(at).padStart(10, "0")} 00000 n \n`).join("");
    const pdf = path.join(dir, "guide.pdf");
    await fs.writeFile(pdf, `${body}xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${xref}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${body.length}\n%%EOF\n`);
    expect(pdfPageCount(await fs.readFile(pdf))).toBe(2);
    const { pageCount, pages } = await renderPdfDocument(pdf, [3, 2, 1, 1], { width: 400 });
    expect(pageCount).toBe(2);
    expect(pages.map(p => p.page)).toEqual([2, 1, 1]);
    expect(pages[1]!.jpeg).toEqual(pages[2]!.jpeg);
    expect(await pdfPages(pdf, [3], { width: 400 })).toHaveLength(0);
    const first = path.join(dir, "page1.jpg");
    await fs.writeFile(first, pages[1]!.jpeg);
    // The heading's red is drawn on the first page.
    const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-i", first, "-vf", "format=rgb24", "-f", "rawvideo", "pipe:1"]);
    expect([...Array(stdout.length / 3).keys()].some(i => stdout[i * 3]! > 180 && stdout[i * 3 + 1]! < 80 && stdout[i * 3 + 2]! < 80)).toBe(true);
  });

  it("stops Chrome and leaves no movie when cancelled", async () => {
    const html = path.join(dir, "cancel.html");
    await fs.writeFile(html, PAGE);
    const output = path.join(dir, "cancel.mov");
    const controller = new AbortController();
    const rendering = renderGraphic({ htmlFile: html, width: 320, height: 180, fps: 30, duration: 20, output, signal: controller.signal });
    setTimeout(() => controller.abort(), 300);
    await expect(rendering).rejects.toThrow();
    await expect(fs.stat(output)).rejects.toThrow();
  });

  it("autoFormat writes lossless PNG with alpha for static graphics", async () => {
    const staticHtml = path.join(dir, "auto-still.html");
    await fs.writeFile(staticHtml, `<!doctype html><html><body style="margin:0;background:transparent">
      <div style="position:absolute;left:10%;top:20%;width:40%;height:60%;background:#ff0000"></div></body></html>`);
    const stillRes = await renderGraphic({ htmlFile: staticHtml, width: 320, height: 180, fps: 30, duration: 5, output: path.join(dir, "auto-still.mov"), autoFormat: true });
    expect(stillRes.format).toBe("png");
    expect(stillRes.output).toMatch(/\.png$/);
    const stillBuf = await fs.readFile(stillRes.output);
    expect(pngIsFullyOpaque(stillBuf)).toBe(false);
    expect(stillBuf.length).toBeLessThan(30_000);
    const stillCov = await graphicCoverage(stillRes.output, [0, 2.5, 4.9], { width: 320, height: 180 });
    expect(stillCov).toHaveLength(3);
    expect(stillCov[0]!.box).toMatchObject({ left: expect.closeTo(0.1, 1), right: expect.closeTo(0.5, 1) });
    expect(stillCov[2]!.box).toEqual(stillCov[0]!.box);
    const overPng = path.join(dir, "auto-still-over.jpg");
    await fs.writeFile(overPng, await graphicOver(stillRes.output, 2.5, null, { width: 320, height: 180 }));
    const [sr, sg, sb] = await pixel(overPng, 96, 90);
    expect(sr).toBeGreaterThan(230);
    expect(Math.max(sg, sb)).toBeLessThan(30);
  });

  it("autoFormat writes BT.709 crf-10 MP4 for full-screen opaque animations", async () => {
    const opaqueHtml = path.join(dir, "auto-opaque.html");
    await fs.writeFile(opaqueHtml, `<!doctype html><html><head><style>
      html,body{margin:0;width:100%;height:100%;background:#ffffff;overflow:hidden}
      .bar{position:absolute;left:0;top:0;width:100%;height:50%;background:#ff0000;animation:scroll 1s linear both}
      @keyframes scroll{from{transform:translateY(0)}to{transform:translateY(100%)}}
    </style></head><body><div class="bar"></div></body></html>`);
    const opaqueRes = await renderGraphic({ htmlFile: opaqueHtml, width: 320, height: 180, fps: 10, duration: 1, output: path.join(dir, "auto-opaque.mov"), autoFormat: true });
    expect(opaqueRes.format).toBe("mp4");
    expect(opaqueRes.output).toMatch(/\.mp4$/);
    const opaqueProbe = await probeMedia(opaqueRes.output);
    expect(opaqueProbe).toMatchObject({ hasAlpha: false, width: 320, height: 180, fps: 10 });
    const opaqueCov = await graphicCoverage(opaqueRes.output, [0.5], { width: 320, height: 180 });
    const full = { left: 0, top: 0, right: 1, bottom: 1 };
    expect(opaqueCov[0]).toEqual({ time: 0.5, box: full, opaqueBox: full, opaqueShare: 1, alphaShare: 1 });

    // A full-viewport opaque child backdrop inside transparent html/body (as in saved editorial full-screen templates)
    // also qualifies for MP4, while a partial side-rail panel keeps alpha MOV.
    const stageOpaqueHtml = path.join(dir, "auto-stage-opaque.html");
    await fs.writeFile(stageOpaqueHtml, `<!doctype html><html><head><style>
      html,body,main{margin:0;width:320px;height:180px;background:transparent;overflow:hidden;position:relative}
      .paper{position:absolute;left:0;top:0;width:320px;height:180px;background:#101010}
      .bar{position:absolute;left:20px;top:40px;width:120px;height:20px;background:#fdf3ba;transform-origin:left}
    </style></head><body><main><div class="paper"><div class="bar" id="b"></div></div></main><script>
      window.scarletSeek = (t) => { document.getElementById("b").style.transform = "scaleX(" + Math.min(1, t) + ")"; };
      window.scarletSeek(0);
    </script></body></html>`);
    const stageRes = await renderGraphic({ htmlFile: stageOpaqueHtml, width: 320, height: 180, fps: 10, duration: 1, output: path.join(dir, "auto-stage-opaque.mov"), autoFormat: true });
    expect(stageRes.format).toBe("mp4");
    expect((await probeMedia(stageRes.output)).hasAlpha).toBe(false);
  });

  it("autoFormat keeps ProRes 4444 with alpha for transparent animations", async () => {
    const fadeHtml = path.join(dir, "auto-fade.html");
    await fs.writeFile(fadeHtml, `<!doctype html><html><head><style>
      html,body{margin:0;width:100%;height:100%;background:transparent}
      .veil{position:fixed;inset:0;background:#111;animation:fade 1s linear both}
      @keyframes fade{from{opacity:0}to{opacity:1}}
    </style></head><body><div class="veil"></div></body></html>`);
    const fadeRes = await renderGraphic({ htmlFile: fadeHtml, width: 320, height: 180, fps: 10, duration: 1, output: path.join(dir, "auto-fade.mov"), autoFormat: true });
    expect(fadeRes.format).toBe("mov");
    expect(fadeRes.output).toMatch(/\.mov$/);
    expect((await probeMedia(fadeRes.output)).hasAlpha).toBe(true);

    // graphicCoverage reports alphaShare so fade-outs on transparent overlays are measurable even before alpha hits 0.
    const cardFadeHtml = path.join(dir, "card-fade.html");
    await fs.writeFile(cardFadeHtml, `<!doctype html><html><head><style>
      html,body{margin:0;width:100%;height:100%;background:transparent}
      .card{position:absolute;left:10%;top:60%;width:40%;height:20%;background:#111;animation:out 1s linear both}
      @keyframes out{0%{opacity:1}50%{opacity:1}100%{opacity:0}}
    </style></head><body><div class="card"></div></body></html>`);
    const cardRes = await renderGraphic({ htmlFile: cardFadeHtml, width: 320, height: 180, fps: 10, duration: 1, output: path.join(dir, "card-fade.mov"), autoFormat: true });
    expect(cardRes.format).toBe("mov");
    const fadeCov = await graphicCoverage(cardRes.output, [0.5, 0.9], { width: 320, height: 180 });
    expect(fadeCov[0]!.alphaShare!).toBeCloseTo(0.08, 2);
    expect(fadeCov[1]!.alphaShare!).toBeLessThan(0.025);
  });

  it("isolates autoFormat probing from worker tabs and suppresses CSS transitions under window.scarletSeek", async () => {
    const readFramePixels = async (file: string, count: number, x: number, y: number, w = 64, h = 64) => {
      const { stdout } = await runCapture(resolveFfmpeg(), [
        "-v", "error", "-i", file,
        "-vf", "scale=in_color_matrix=bt709:in_range=tv,format=rgb24",
        "-f", "rawvideo", "pipe:1",
      ]);
      const stride = w * h * 3;
      const offset = (y * w + x) * 3;
      return Array.from({ length: count }, (_, i) => [
        stdout[i * stride + offset]!,
        stdout[i * stride + offset + 1]!,
        stdout[i * stride + offset + 2]!,
      ] as [number, number, number]);
    };

    // 1. CSS transitions on beat panels toggled by scarletSeek must never bleed end-of-graphic state into
    // frame 0 or early frames drawn by worker 0 after the OPAQUE_ROOT probe.
    const transHtml = path.join(dir, "seek-transition.html");
    await fs.writeFile(transHtml, `<!doctype html><html><head><style>
      html,body{margin:0;width:100%;height:100%;background:#000;overflow:hidden}
      .p{position:absolute;inset:0;opacity:0;transition:opacity 0.4s ease}
      .p.active{opacity:1}
      #p1{background:#00ff00}
      #p2{background:#ff0000}
    </style></head><body><div id="p1" class="p"></div><div id="p2" class="p"></div><script>
      window.scarletSeek = (t) => {
        document.getElementById("p1").classList.toggle("active", t < 0.5);
        document.getElementById("p2").classList.toggle("active", t >= 0.5);
      };
    </script></body></html>`);
    const transRes = await renderGraphic({ htmlFile: transHtml, width: 64, height: 64, fps: 10, duration: 1, output: path.join(dir, "seek-transition.mov"), autoFormat: true, pages: 4 });
    expect(transRes.format).toBe("mp4");
    expect(transRes.frames).toBe(10);
    const transFrames = await readFramePixels(transRes.output, 10, 32, 32);
    for (let i = 0; i < 5; i++) {
      const [r, g, b] = transFrames[i]!;
      expect(g, `frame ${i} green`).toBeGreaterThan(230);
      expect(Math.max(r, b), `frame ${i} red/blue bleed`).toBeLessThan(25);
    }
    for (let i = 5; i < 10; i++) {
      const [r, g, b] = transFrames[i]!;
      expect(r, `frame ${i} red`).toBeGreaterThan(230);
      expect(Math.max(g, b), `frame ${i} green/blue bleed`).toBeLessThan(25);
    }

    // 2. A probe tab that visited the end of the timeline must be replaced before rendering worker frames
    // so sticky JS state never leaks into frame 0 or worker 0's early frames (frames 0, 4).
    const probeLeakHtml = path.join(dir, "probe-leak.html");
    await fs.writeFile(probeLeakHtml, `<!doctype html><html><head><style>
      html,body{margin:0;width:100%;height:100%;background:#0000ff}
    </style></head><body><script>
      let visitedLate = false;
      window.scarletSeek = (t) => {
        if (t >= 0.7) visitedLate = true;
        document.body.style.background = (t < 0.5 && visitedLate) ? "#ff0000" : (t >= 0.7 ? "#00ff00" : "#0000ff");
      };
    </script></body></html>`);
    const leakRes = await renderGraphic({ htmlFile: probeLeakHtml, width: 64, height: 64, fps: 10, duration: 1, output: path.join(dir, "probe-leak.mov"), autoFormat: true, pages: 4 });
    expect(leakRes.format).toBe("mp4");
    const leakFrames = await readFramePixels(leakRes.output, 10, 32, 32);
    for (let i = 0; i < 5; i++) {
      const [r, g, b] = leakFrames[i]!;
      expect(b, `frame ${i} blue`).toBeGreaterThan(230);
      expect(Math.max(r, g), `frame ${i} probe-state leak`).toBeLessThan(25);
    }

    // 3. A 2-frame graphic where frame 0 and the last frame are already prefetched by autoFormat must finish cleanly
    // even when pages > total frames.
    const twoFrameHtml = path.join(dir, "two-frame.html");
    await fs.writeFile(twoFrameHtml, `<!doctype html><html><head><style>
      html,body{margin:0;width:100%;height:100%;background:#00ff00}
    </style></head><body><script>
      window.scarletSeek = (t) => { document.body.style.background = t < 0.05 ? "#00ff00" : "#ff0000"; };
    </script></body></html>`);
    const twoFrameRes = await renderGraphic({ htmlFile: twoFrameHtml, width: 64, height: 64, fps: 10, duration: 0.2, output: path.join(dir, "two-frame.mov"), autoFormat: true, pages: 4 });
    expect(twoFrameRes.format).toBe("mp4");
    expect(twoFrameRes.frames).toBe(2);
    const twoFrames = await readFramePixels(twoFrameRes.output, 2, 32, 32);
    expect(twoFrames[0]![1]).toBeGreaterThan(230);
    expect(twoFrames[1]![0]).toBeGreaterThan(230);
  });

  it("keeps a one-frame opening between opacity samples in the second worker", async () => {
    const htmlFile = path.join(dir, "brief-opening.html");
    await fs.writeFile(htmlFile, `<!doctype html><body style="margin:0">
      <canvas width="160" height="90" style="display:block"></canvas><script>
      const g = document.querySelector("canvas").getContext("2d");
      window.scarletSeek = t => {
        g.fillStyle = "red";
        g.fillRect(0, 0, 160, 90);
        if (Math.round(t * 10) === 6) g.clearRect(30, 30, 8, 8);
      };
      window.scarletSeek(0);
    </script></body>`);
    const previous = path.join(dir, "brief-opening.mp4");
    await fs.writeFile(previous, "previous render");
    const progress: number[] = [];
    const result = await renderGraphic({
      htmlFile, width: 160, height: 90, fps: 10, duration: 1, pages: 2,
      output: path.join(dir, "brief-opening.mov"), autoFormat: true, onProgress: p => progress.push(p),
    });
    expect(result.format).toBe("mov");
    expect(await alpha(result.output)).toEqual([255, 255, 255, 255, 255, 255, 0, 255, 255, 255]);
    expect(progress).toEqual([...progress].sort((a, b) => a - b));
    expect(progress.at(-1)).toBe(1);
    expect(await fs.readFile(previous, "utf8")).toBe("previous render");
    expect((await fs.readdir(dir)).filter(name => name.startsWith("brief-opening.")).sort()).toEqual([
      "brief-opening.html", "brief-opening.mov", "brief-opening.mp4",
    ]);
  });

  it("autoFormat detects full-screen gradient/SVG/canvas opaque graphics, compacts all-identical scripted graphics to PNG, and records static holds", async () => {
    // 1. Full-viewport linear-gradient with transparent background-color saves as opaque MP4.
    const gradHtml = path.join(dir, "auto-gradient.html");
    await fs.writeFile(gradHtml, `<!doctype html><html><head><style>
      html,body{margin:0;width:320px;height:180px;background:transparent;overflow:hidden}
      .bg{position:absolute;inset:0;background-image:linear-gradient(135deg,#101010,#222233)}
      .dot{position:absolute;left:10px;top:10px;width:40px;height:40px;background:#ff5033}
    </style></head><body><div class="bg"><div class="dot" id="d"></div></div><script>
      window.scarletSeek = (t) => { document.getElementById("d").style.transform = "translateX(" + (t < 0.4 ? Math.round(t * 200) : 80) + "px)"; };
      window.scarletSeek(0);
    </script></body></html>`);
    const gradRes = await renderGraphic({ htmlFile: gradHtml, width: 320, height: 180, fps: 10, duration: 1.2, output: path.join(dir, "auto-gradient.mov"), autoFormat: true, pages: 2 });
    expect(gradRes.format).toBe("mp4");
    expect((await probeMedia(gradRes.output)).hasAlpha).toBe(false);
    // Frames 4..11 (0.4s..1.2s) are identical across the worker boundary (frame 6).
    expect(gradRes.holds).toEqual([{ start: expect.closeTo(0.4, 3), end: expect.closeTo(1.2, 3) }]);

    // 2. Full-viewport <canvas> that leaves a transparent strip at 50% stays ProRes 4444 .mov.
    const canvasAlphaHtml = path.join(dir, "auto-canvas-alpha.html");
    await fs.writeFile(canvasAlphaHtml, `<!doctype html><html><body style="margin:0;background:transparent">
      <canvas id="c" width="160" height="90" style="display:block;width:160px;height:90px"></canvas><script>
      const g = document.getElementById("c").getContext("2d");
      window.scarletSeek = (t) => {
        g.clearRect(0, 0, 160, 90);
        g.fillStyle = "#101010";
        g.fillRect(0, 0, 160, Math.abs(t - 0.5) < 0.15 ? 45 : 90);
      };
      window.scarletSeek(0);
    </script></body></html>`);
    const canvasAlphaRes = await renderGraphic({ htmlFile: canvasAlphaHtml, width: 160, height: 90, fps: 10, duration: 1, output: path.join(dir, "auto-canvas-alpha.mov"), autoFormat: true, pages: 1 });
    expect(canvasAlphaRes.format).toBe("mov");
    expect((await probeMedia(canvasAlphaRes.output)).hasAlpha).toBe(true);

    // 3. Scripted graphic whose frames are all byte-identical compacts to lossless PNG while keeping identicalFrames=true.
    const frozenHtml = path.join(dir, "auto-frozen-script.html");
    await fs.writeFile(frozenHtml, `<!doctype html><html><body style="margin:0;width:160px;height:90px;background:#101010">
      <div style="width:40px;height:40px;background:#ff5033"></div>
      <script>window.scarletSeek = () => {};</script></body></html>`);
    const frozenRes = await renderGraphic({ htmlFile: frozenHtml, width: 160, height: 90, fps: 10, duration: 0.6, output: path.join(dir, "auto-frozen-script.mov"), autoFormat: true, pages: 2 });
    expect(frozenRes.format).toBe("png");
    expect(frozenRes.identicalFrames).toBe(true);
    expect(frozenRes.output).toMatch(/\.png$/);
  });

  it("freezes autonomous rAF/setInterval loops while keeping async scarletSeek rAF and CSS @keyframes working", async () => {
    const rafHtml = path.join(dir, "seek-raf.html");
    await fs.writeFile(rafHtml, `<!doctype html><html><head><style>
      html,body{margin:0;width:100%;height:100%;background:#0000ff;overflow:hidden}
      .bar{position:absolute;left:0;top:0;width:50%;height:20%;background:#ffff00;animation:slide 1s linear both}
      @keyframes slide{from{transform:translateX(0)}to{transform:translateX(100%)}}
    </style></head><body><div class="bar"></div><script>
      window.scarletSeek = async (t) => {
        document.body.style.background = t < 0.5 ? "#0000ff" : "#00ff00";
        await new Promise(r => requestAnimationFrame(r));
      };
      // Autonomous live-preview loops that would overwrite the sought frame with red if not frozen.
      const tick = () => { document.body.style.background = "#ff0000"; requestAnimationFrame(tick); };
      requestAnimationFrame(tick);
      setInterval(() => { document.body.style.background = "#ff0000"; }, 5);
    </script></body></html>`);

    // Still capture must reflect scarletSeek(0.2) (blue), not red from rAF/setInterval.
    const still = await renderGraphicStill({ htmlFile: rafHtml, width: 64, height: 64, time: 0.2 });
    const stillFile = path.join(dir, "seek-raf-still.png");
    await fs.writeFile(stillFile, still.png);
    const [sr, sg, sb] = await pixel(stillFile, 32, 48);
    expect(sb).toBeGreaterThan(230);
    expect(Math.max(sr, sg)).toBeLessThan(25);

    // Full render must keep every frame matching scarletSeek AND still step the CSS @keyframes bar.
    const out = path.join(dir, "seek-raf.mov");
    const res = await renderGraphic({ htmlFile: rafHtml, width: 64, height: 64, fps: 10, duration: 0.6, output: out, autoFormat: true, pages: 2 });
    expect(res.format).toBe("mp4");
    const { stdout } = await runCapture(resolveFfmpeg(), [
      "-v", "error", "-i", res.output,
      "-vf", "scale=in_color_matrix=bt709:in_range=tv,format=rgb24",
      "-f", "rawvideo", "pipe:1",
    ]);
    const px = (frame: number, x: number, y: number): [number, number, number] => {
      const i = (frame * 64 * 64 + y * 64 + x) * 3;
      return [stdout[i]!, stdout[i + 1]!, stdout[i + 2]!];
    };
    // Background at y=48: frames 0..4 blue, frame 5 green (never red from rAF/setInterval).
    for (let f = 0; f < 5; f++) {
      const [r, g, b] = px(f, 32, 48);
      expect(b, `frame ${f} bg blue`).toBeGreaterThan(230);
      expect(Math.max(r, g), `frame ${f} rAF red bleed`).toBeLessThan(25);
    }
    const [r5, g5, b5] = px(5, 32, 48);
    expect(g5).toBeGreaterThan(230);
    expect(Math.max(r5, b5)).toBeLessThan(25);
    // Yellow CSS @keyframes bar at y=4: at frame 0 it sits on the left (x=8 yellow, x=56 blue);
    // at frame 5 (0.5s, translateX(50%) of its 32px width -> x=16..48) x=8 is uncovered (green) and x=40 is yellow.
    const [b0r, b0g, b0b] = px(0, 8, 4);
    expect(b0r).toBeGreaterThan(220);
    expect(b0g).toBeGreaterThan(220);
    expect(b0b).toBeLessThan(35);
    const [b5r, b5g, b5b] = px(5, 8, 4);
    expect(b5g).toBeGreaterThan(220);
    expect(Math.max(b5r, b5b)).toBeLessThan(35);
    const [m5r, m5g, m5b] = px(5, 40, 4);
    expect(m5r).toBeGreaterThan(220);
    expect(m5g).toBeGreaterThan(220);
    expect(m5b).toBeLessThan(35);
  });

  it("keeps scrolling background text rows painted on every frame across parallel 4K workers", async () => {
    // Multi-row translate3d scrolling text inside an opacity layer rendered at 4K used to drop the bottom rows on
    // random frames in chrome-headless-shell when multiple tabs shared one browser and captured before paint committed (2026-12-02).
    const html = path.join(dir, "scroll-rows.html");
    await fs.writeFile(html, `<!doctype html><html><head><style>
      *{box-sizing:border-box;margin:0;padding:0}
      html,body{width:1920px;height:1080px;overflow:hidden;background:#101010;font-family:sans-serif}
      .grid{position:absolute;inset:0;display:flex;flex-direction:column;justify-content:space-around;padding:24px 0;opacity:0.14;overflow:hidden}
      .row{white-space:nowrap;font-family:monospace;font-size:30px;font-weight:700;letter-spacing:0.18em;color:#FAF8F7}
      .card{position:absolute;left:50%;top:50%;width:1200px;height:520px;background:#FAF8F7;box-shadow:0 36px 90px rgba(0,0,0,0.6)}
    </style></head><body><div class="grid" id="grid"></div><div class="card" id="card"></div><script>
      const grid = document.getElementById("grid"), card = document.getElementById("card"), rows = [];
      for (let i = 0; i < 10; i++) {
        const d = document.createElement("div");
        d.className = "row";
        d.textContent = "SCARLET // CONTINUOUS SCROLLING BACKDROP // ".repeat(10);
        grid.appendChild(d);
        rows.push({ el: d, dir: i % 2 === 0 ? -1 : 1, spd: 20 + (i % 3) * 6 });
      }
      window.scarletSeek = (t) => {
        card.style.transform = "translate3d(-50%,-50%,0) scale(" + (1 + t * 0.005).toFixed(4) + ")";
        for (const r of rows) {
          const x = ((r.dir * t * r.spd) % 640) - 640;
          r.el.style.transform = "translate3d(" + x.toFixed(1) + "px,0,0)";
        }
      };
      window.scarletSeek(0);
    </script></body></html>`);
    const res = await renderGraphic({
      htmlFile: html, width: 1920, height: 1080, scale: 2, fps: 30, duration: 2,
      output: path.join(dir, "scroll-rows.mov"), autoFormat: true, pages: 2,
    });
    expect(res.format).toBe("mp4");
    expect(res.frames).toBe(60);
    const bandMax = async (y: number) => {
      const w = 256, h = 216;
      const { stdout } = await runCapture(resolveFfmpeg(), [
        "-v", "error", "-i", res.output,
        "-vf", `crop=${w}:${h}:0:${y},scale=in_color_matrix=bt709:in_range=tv,format=gray`,
        "-f", "rawvideo", "pipe:1",
      ]);
      const frameBytes = w * h;
      expect(stdout.length).toBe(res.frames * frameBytes);
      return Array.from({ length: res.frames }, (_, f) => {
        let peak = 0;
        const base = f * frameBytes;
        for (let i = 0; i < frameBytes; i++) {
          const v = stdout[base + i]!;
          if (v > peak) peak = v;
        }
        return peak;
      });
    };
    const [topPeaks, bottomPeaks] = await Promise.all([bandMax(0), bandMax(1944)]);
    for (let f = 0; f < res.frames; f++) {
      expect(topPeaks[f], `frame ${f} top scrolling row missing`).toBeGreaterThan(38);
      expect(bottomPeaks[f], `frame ${f} bottom scrolling row missing`).toBeGreaterThan(38);
    }
    // 60 frames at 4K take 34 to 50 s on a CI Mac, and longer on a busy one.
  }, 180_000);

  // Each example starts a real renderer. Give independent groups their own test deadline.
  const inspect = async (name: string, html: string) => {
    const file = path.join(dir, `${name}.html`);
    await fs.writeFile(file, html);
    const seen: GraphicLegibilitySample[] = [];
    await renderGraphic({
      htmlFile: file, width: 320, height: 180, fps: 5, duration: 0.4,
      output: path.join(dir, `${name}.mov`), autoFormat: true, pages: 1,
      checkLegibility: s => seen.push(s),
    });
    return {
      unbackedText: seen.flatMap(s => s.unbackedText),
      unbackedImageStrips: seen.flatMap(s => s.unbackedImageStrips),
      skinnyImageCrops: seen.flatMap(s => s.skinnyImageCrops),
      invisibleHighlights: seen.flatMap(s => s.invisibleHighlights),
      plainTextCards: seen.flatMap(s => s.plainTextCards),
    };
  };

  it("reports bare transparent text, detached unbacked split crops, and invisible highlights while passing backed cards and visible highlights", async () => {
    const darkPng = path.join(dir, "dark-page.png");
    const lightPng = path.join(dir, "light-page.png");
    await Promise.all([
      runCapture(resolveFfmpeg(), ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=0x181818:s=320x180:d=1", "-frames:v", "1", darkPng]),
      runCapture(resolveFfmpeg(), ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=0xfaf8f7:s=320x180:d=1", "-frames:v", "1", lightPng]),
    ]);

    // 1. Bare transparent text with no backing surface -> flagged.
    const bare = await inspect("bare-text", `<!doctype html><html><body style="margin:0;width:320px;height:180px;background:transparent">
      <div style="position:absolute;left:24px;top:40px;color:#fff;font:700 20px Helvetica,Arial,sans-serif">NSA Advises</div>
    </body></html>`);
    expect(bare.unbackedText).toContainEqual({ text: "NSA Advises" });

    // 2. Text on a barely-there 15% tint -> still flagged.
    const faintBg = await inspect("faint-bg", `<!doctype html><html><body style="margin:0;width:320px;height:180px;background:transparent">
      <div style="position:absolute;left:24px;top:40px;padding:6px 10px;background:rgba(16,16,16,0.15);color:#fff;font:700 20px Helvetica,Arial,sans-serif">Too faint</div>
    </body></html>`);
    expect(faintBg.unbackedText).toContainEqual({ text: "Too faint" });

    // 3. Compact single-line badge on a frosted charcoal surface -> clean.
    const backed = await inspect("backed-card", `<!doctype html><html><body style="margin:0;width:320px;height:180px;background:transparent">
      <div style="position:absolute;left:24px;top:40px;padding:8px 12px;background:rgba(16,16,16,0.86);color:#fff;font:700 20px Helvetica,Arial,sans-serif">Readable card</div>
    </body></html>`);
    expect(backed).toEqual({ unbackedText: [], unbackedImageStrips: [], skinnyImageCrops: [], invisibleHighlights: [], plainTextCards: [] });

    // 4. Detached multi-strip dark screenshot crops floating over transparent + multiply highlight over dark -> both caught!
    const brokenFloat = await inspect("broken-float", `<!doctype html><html><body style="margin:0;width:320px;height:180px;background:transparent">
      <div style="position:absolute;left:120px;top:24px;width:180px;height:36px;overflow:hidden">
        <img src="dark-page.png" style="position:absolute;left:-20px;top:-10px;width:320px;height:180px">
        <div style="position:absolute;left:10px;top:4px;width:120px;height:28px;background:#dcc4ff;mix-blend-mode:multiply"></div>
      </div>
      <div style="position:absolute;left:120px;top:76px;width:180px;height:36px;overflow:hidden">
        <img src="dark-page.png" style="position:absolute;left:-20px;top:-60px;width:320px;height:180px">
      </div>
    </body></html>`);
    expect(brokenFloat.unbackedImageStrips).toContainEqual(expect.objectContaining({ count: 2 }));
    expect(brokenFloat.invisibleHighlights).toContainEqual(expect.objectContaining({ reason: "multiply-on-dark" }));

    // 5. Same split crops anchored across an overlapping side-rail panel (even while sliding in from the right edge inside a viewport-clipped stage) + screen highlight on dark -> clean!
    const fixedRail = await inspect("fixed-rail", `<!doctype html><html><body style="margin:0;width:320px;height:180px;background:transparent">
      <main style="position:relative;width:320px;height:180px;overflow:hidden">
        <div id="rail" style="position:absolute;left:220px;top:0;width:100px;height:180px;background:#101010">
          <div id="card" style="position:absolute;left:-40px;top:24px;width:130px;height:110px">
            <div style="position:absolute;left:0;top:0;width:130px;height:36px;overflow:hidden">
              <img src="dark-page.png" style="position:absolute;left:-20px;top:-10px;width:320px;height:180px">
              <div style="position:absolute;left:10px;top:4px;width:90px;height:28px;background:#fdf3ba55;mix-blend-mode:screen"></div>
            </div>
            <div style="position:absolute;left:0;top:52px;width:130px;height:36px;overflow:hidden">
              <img src="dark-page.png" style="position:absolute;left:-20px;top:-60px;width:320px;height:180px">
            </div>
          </div>
        </div>
      </main>
      <script>
        window.scarletSeek = (t) => {
          const p = Math.min(1, t / 0.2);
          document.getElementById("rail").style.transform = "translate3d(" + ((1 - p) * 100).toFixed(1) + "px,0,0)";
          document.getElementById("card").style.transform = "translate3d(" + ((1 - p) * 20).toFixed(1) + "px,0,0)";
        };
        window.scarletSeek(0);
      </script>
    </body></html>`);
    expect(fixedRail).toEqual({ unbackedText: [], unbackedImageStrips: [], skinnyImageCrops: [], invisibleHighlights: [], plainTextCards: [] });

    // 6. Multiply highlight over a light page -> clean!
    const lightHighlight = await inspect("light-hl", `<!doctype html><html><body style="margin:0;width:320px;height:180px;background:transparent">
      <div style="position:absolute;left:80px;top:30px;width:180px;height:110px;overflow:hidden">
        <img src="light-page.png" style="position:absolute;left:0;top:0;width:320px;height:180px">
        <div style="position:absolute;left:10px;top:20px;width:140px;height:24px;background:#dcc4ff;mix-blend-mode:multiply"></div>
      </div>
    </body></html>`);
    expect(lightHighlight).toEqual({ unbackedText: [], unbackedImageStrips: [], skinnyImageCrops: [], invisibleHighlights: [], plainTextCards: [] });

    // 7. Barely-visible faint <mark> over a dark card -> caught as low-contrast!
    const faintMark = await inspect("faint-mark", `<!doctype html><html><body style="margin:0;width:320px;height:180px;background:#101010">
      <div style="position:absolute;left:24px;top:40px;color:#fff;font:700 20px Helvetica,Arial,sans-serif">
        <mark style="background:rgba(204,165,255,0.08);color:#cca5ff;padding:2px 6px">Barely highlighted</mark>
      </div>
    </body></html>`);
    expect(faintMark.invisibleHighlights).toContainEqual(expect.objectContaining({ reason: "low-contrast" }));

    // 8. Skinny headline-only horizontal strip sliced from a full webpage screenshot -> caught!
    const skinnyStrip = await inspect("skinny-strip", `<!doctype html><html><body style="margin:0;width:320px;height:180px;background:transparent">
      <div style="position:absolute;left:160px;top:72px;width:140px;height:24px;overflow:hidden">
        <img src="dark-page.png" style="position:absolute;left:-60px;top:-40px;width:320px;height:180px">
      </div>
    </body></html>`);
    expect(skinnyStrip.skinnyImageCrops).toContainEqual(expect.objectContaining({ width: 140, height: 24 }));

    // 9. Uncropped wide banner logo (full source height shown) -> clean!
    const bannerPng = path.join(dir, "wide-banner.png");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=0x222222:s=200x30:d=1", "-frames:v", "1", bannerPng]);
    const uncroppedBanner = await inspect("uncropped-banner", `<!doctype html><html><body style="margin:0;width:320px;height:180px;background:transparent">
      <img src="wide-banner.png" style="position:absolute;left:100px;top:70px;width:160px;height:24px">
    </body></html>`);
    expect(uncroppedBanner.skinnyImageCrops).toEqual([]);
  });

  it("distinguishes flat cards from illustrated and animated market graphics", async () => {
    const inspectCraft = async (name: string, html: string) => {
      const file = path.join(dir, `${name}.html`);
      await fs.writeFile(file, html);
      const seen: GraphicLegibilitySample[] = [];
      const res = await renderGraphic({
        htmlFile: file, width: 320, height: 180, fps: 5, duration: 0.6,
        output: path.join(dir, `${name}.mov`), autoFormat: true, pages: 1,
        checkLegibility: s => seen.push(s),
      });
      return {
        res,
        bareArrowTextCards: seen.flatMap(s => s.bareArrowTextCards),
        flatDarkCards: seen.flatMap(s => s.flatDarkCards),
        plainTextCards: seen.flatMap(s => s.plainTextCards),
      };
    };

    // 10. Bare text-and-arrow flat dark box (like "Bitcoin ↓ / Cloudflare ↑") with broken scarletSeek -> caught on all signals!
    const bareArrows = await inspectCraft("bare-arrows", `<!doctype html><html><head><style>
      body{margin:0;width:320px;height:180px;background:transparent}
      article{position:absolute;right:5%;top:50%;transform:translateY(-50%);width:34%;background:#101010;color:#faf8f7;padding:3%;border-radius:14px;font:600 12px Helvetica,Arial,sans-serif}
    </style></head><body><article>Bitcoin ↓<br>Cloudflare ↑</article><script>
      window.scarletSeek = t => document.querySelectorAll('div').forEach(e => e.style.opacity = String(Math.min(1, Math.max(0, t - 13))));
    </script></body></html>`);
    expect(bareArrows.bareArrowTextCards.length).toBeGreaterThan(0);
    expect(bareArrows.flatDarkCards.length).toBeGreaterThan(0);
    expect(bareArrows.plainTextCards).toContainEqual(expect.objectContaining({ reason: "arrow-box" }));
    expect(bareArrows.res.hasAnimationHook).toBe(true);
    expect(bareArrows.res.identicalFrames).toBe(true);

    // 11. Flat unseparated dark text rectangle without arrows -> caught by flatDarkCards and plainTextCards.
    const flatDark = await inspectCraft("flat-dark", `<!doctype html><html><head><style>
      body{margin:0;width:320px;height:180px;background:transparent}
      article{position:absolute;right:5%;top:50%;transform:translateY(-50%);width:34%;background:#101010;color:#faf8f7;padding:4%;border-radius:14px;font:600 12px Helvetica,Arial,sans-serif}
    </style></head><body><article>Bitcoin dropped<br>Cloudflare jumped</article></body></html>`);
    expect(flatDark.bareArrowTextCards).toEqual([]);
    expect(flatDark.flatDarkCards.length).toBeGreaterThan(0);
    expect(flatDark.plainTextCards).toContainEqual(expect.objectContaining({ reason: "text-only-card" }));

    // 12. Crafted two-row market card with inline SVG sparklines, 1px rim, soft shadow, edge scrim, and working animation -> clean!
    const crafted = await inspectCraft("crafted-markets", `<!doctype html><html><head><style>
      body{margin:0;width:320px;height:180px;background:transparent;font-family:Helvetica,Arial,sans-serif}
      .scrim{position:absolute;inset:0;background:linear-gradient(90deg,rgba(8,8,10,0) 50%,rgba(8,8,10,0.8) 100%)}
      .card{position:absolute;right:16px;top:40px;width:128px;padding:10px 12px;border-radius:10px;background:rgba(16,16,18,0.92);border:1px solid rgba(255,255,255,0.14);box-shadow:0 10px 24px rgba(0,0,0,0.55);color:#faf8f7}
      .row{display:flex;align-items:center;justify-content:space-between;font-size:11px;font-weight:600;margin:4px 0}
    </style></head><body>
      <div class="scrim"></div>
      <div class="card" id="card">
        <div class="row" id="r1"><span>Bitcoin</span><svg width="28" height="16" viewBox="0 0 28 16"><polyline points="2,4 12,8 26,14" fill="none" stroke="#ff5033" stroke-width="2"/></svg></div>
        <div class="row" id="r2"><span>Cloudflare</span><svg width="28" height="16" viewBox="0 0 28 16"><polyline points="2,14 14,9 26,3" fill="none" stroke="#4ade80" stroke-width="2"/></svg></div>
      </div>
      <script>
        window.scarletSeek = t => {
          document.getElementById("r1").style.opacity = String(Math.min(1, t / 0.2));
          document.getElementById("r2").style.opacity = String(Math.min(1, Math.max(0, (t - 0.2) / 0.2)));
        };
      </script>
    </body></html>`);
    expect(crafted.bareArrowTextCards).toEqual([]);
    expect(crafted.flatDarkCards).toEqual([]);
    expect(crafted.plainTextCards).toEqual([]);
    expect(crafted.res.hasAnimationHook).toBe(true);
    expect(crafted.res.identicalFrames).toBe(false);
  });

  it("flags plain floating text cards while allowing titles, lower thirds and illustrations", async () => {
    // 13. Floating dark quote box with typed-out text and no screenshot/picture -> caught as quote-box!
    const quoteBox = await inspect("quote-box", `<!doctype html><html><body style="margin:0;width:320px;height:180px;background:transparent">
      <article style="position:absolute;right:5%;top:50%;transform:translateY(-50%);width:42%;background:#101010;color:#faf8f7;padding:10px;border-radius:8px;border:1px solid rgba(255,255,255,0.2);box-shadow:0 8px 20px rgba(0,0,0,0.6);font:600 11px Helvetica,Arial,sans-serif">
        Elon Musk
        <section style="font:400 8px Helvetica,Arial,sans-serif;margin-top:6px">“I’ve heard this from a few people.”</section>
      </article>
    </body></html>`);
    expect(quoteBox.plainTextCards).toContainEqual(expect.objectContaining({ reason: "quote-box" }));

    // 14. Floating plain text summary box with no visual media -> caught as text-only-card!
    const textOnlyBox = await inspect("text-only-box", `<!doctype html><html><body style="margin:0;width:320px;height:180px;background:transparent">
      <article style="position:absolute;right:5%;top:50%;transform:translateY(-50%);width:42%;background:#101010;color:#faf8f7;padding:10px;border-radius:8px;border:1px solid rgba(255,255,255,0.2);box-shadow:0 8px 20px rgba(0,0,0,0.6);font:600 11px Helvetica,Arial,sans-serif">
        RSA-2048
        <section style="font:400 8px Helvetica,Arial,sans-serif;margin-top:6px">Rumor of an Anthropic breakthrough</section>
      </article>
    </body></html>`);
    expect(textOnlyBox.plainTextCards).toContainEqual(expect.objectContaining({ reason: "text-only-card" }));

    // 15. Bottom lower third (name + role) -> clean!
    const lowerThird = await inspect("lower-third", `<!doctype html><html><body style="margin:0;width:320px;height:180px;background:transparent">
      <div style="position:absolute;left:16px;bottom:14px;padding:6px 10px;background:#101010;color:#faf8f7;border-radius:6px;font:600 10px Helvetica,Arial,sans-serif">
        <div>Daniel Chen</div>
        <div style="font:400 8px Helvetica,Arial,sans-serif;opacity:.75">Chief Scientist</div>
      </div>
    </body></html>`);
    expect(lowerThird.plainTextCards).toEqual([]);

    // 16. Single big hero number callout -> clean!
    const heroStat = await inspect("hero-stat", `<!doctype html><html><body style="margin:0;width:320px;height:180px;background:transparent">
      <div style="position:absolute;right:16px;top:52px;padding:10px 14px;background:#101010;color:#faf8f7;border-radius:8px;font-family:Helvetica,Arial,sans-serif">
        <div style="font-size:20px;font-weight:700;line-height:1">$4.2B</div>
        <div style="font-size:8px;margin-top:4px;opacity:.8">Annual revenue</div>
      </div>
    </body></html>`);
    expect(heroStat.plainTextCards).toEqual([]);

    // 17. Floating card with a drawn SVG illustration (even while fading in on a later beat) -> clean!
    const svgDiagram = await inspect("svg-diagram", `<!doctype html><html><body style="margin:0;width:320px;height:180px;background:transparent">
      <main style="position:absolute;right:14px;top:28px;width:120px;padding:10px;background:#101010;color:#faf8f7;border-radius:8px;font:600 10px Helvetica,Arial,sans-serif">
        <div>How encryption works</div>
        <svg id="icon" viewBox="0 0 100 120" style="width:36px;height:42px;margin-top:6px;opacity:0">
          <path d="M24 50V34a26 26 0 0 1 52 0v16" fill="none" stroke="#fff" stroke-width="8"/>
          <rect x="6" y="46" width="88" height="67" rx="11" fill="#ff5033"/>
        </svg>
      </main>
      <script>window.scarletSeek = (t) => { document.getElementById("icon").style.opacity = t >= 0.2 ? "1" : "0"; };</script>
    </body></html>`);
    expect(svgDiagram.plainTextCards).toEqual([]);

    // 18. Full-screen opaque chapter card -> clean!
    const fullScreenTitle = await inspect("fullscreen-title", `<!doctype html><html><body style="margin:0;width:320px;height:180px;background:#101010;display:flex;align-items:center;justify-content:center;color:#faf8f7;font:700 14px Helvetica,Arial,sans-serif">
      <div>Chapter 2<div style="font:400 10px Helvetica,Arial,sans-serif;margin-top:4px">How the rumor spread</div></div>
    </body></html>`);
    expect(fullScreenTitle.plainTextCards).toEqual([]);

    // 19. SVG backdrop-only text wrapper with no real illustration -> still caught!
    const svgTextOnly = await inspect("svg-text-only", `<!doctype html><html><body style="margin:0;width:320px;height:180px;background:transparent">
      <svg style="position:absolute;right:12px;top:44px;width:140px;height:72px" viewBox="0 0 140 72">
        <rect x="0" y="0" width="140" height="72" rx="8" fill="#101010"/>
        <text x="12" y="24" fill="#fff" font-family="Helvetica,Arial,sans-serif" font-size="11" font-weight="700">Elon Musk</text>
        <text x="12" y="44" fill="#ddd" font-family="Helvetica,Arial,sans-serif" font-size="8">“I’ve heard this from people.”</text>
      </svg>
    </body></html>`);
    expect(svgTextOnly.plainTextCards).toContainEqual(expect.objectContaining({ reason: "quote-box" }));
  });

  it("flags screenshots with unreadably small text while allowing readable crops and photos", async () => {
    // 20. Wide desktop article screenshot squeezed into a small floating card -> caught by smallTextImages!
    // Same screenshot shown full-screen, or a photo, stays clean.
    const pressHtml = path.join(dir, "press-source.html");
    const pressPng = path.join(dir, "press-wide.png");
    await fs.writeFile(pressHtml, `<!doctype html><html><body style="margin:0;padding-top:240px;box-sizing:border-box;width:1920px;height:1080px;background:#141414;color:#d0d0d0;font-family:Helvetica,Arial,sans-serif">
      <div style="width:1180px;margin:0 auto">
        <div style="text-align:center;font-size:13px;letter-spacing:0.04em;color:#b8b8b8">PRESS RELEASE | Dec. 2, 2026</div>
        <h1 style="text-align:center;font-size:34px;line-height:1.2;margin:10px 0 18px;color:#eee">NSA Advises Immediate Transition to Post-Quantum Cryptography to Protect National Security Systems</h1>
        <p style="font-size:16px;line-height:1.5;margin:0 0 18px">FORT MEADE, Md. — NSA advises National Security Systems owners, operators, and vendors to immediately accelerate the transition to post-quantum cryptography. Delaying modernization exposes sensitive information, increases costs, and disrupts critical mission systems.</p>
        <p style="font-size:16px;line-height:1.5;margin:0">Frontier AI companies have engaged with the government to responsibly disclose recent discoveries that impact the security of some cryptographic systems currently in use. This threat alongside quantum computing presents a significant threat to sensitive systems.</p>
      </div>
    </body></html>`);
    const pressShot = await renderGraphicStill({ htmlFile: pressHtml, width: 1920, height: 1080, time: 0, outputWidth: 3840 });
    await fs.writeFile(pressPng, pressShot.png);

    const inspectSmall = async (name: string, html: string) => {
      const file = path.join(dir, `${name}.html`);
      await fs.writeFile(file, html);
      const seen: GraphicLegibilitySample[] = [];
      await renderGraphic({
        htmlFile: file, width: 1920, height: 1080, fps: 5, duration: 0.2,
        output: path.join(dir, `${name}.mov`), autoFormat: true, pages: 1,
        checkLegibility: s => seen.push(s),
      });
      return seen.flatMap(s => s.smallTextImages ?? []);
    };

    const tinyFloat = await inspectSmall("tiny-press-float", `<!doctype html><html><body style="margin:0;width:1920px;height:1080px;background:transparent">
      <div style="position:absolute;left:1084px;top:350px;width:780px;height:290px;overflow:hidden;border-radius:12px">
        <img src="press-wide.png" style="position:absolute;left:-240px;top:-150px;width:1260px;height:709px">
      </div>
    </body></html>`);
    expect(tinyFloat.length).toBeGreaterThan(0);
    expect(tinyFloat[0]!.medianLinePx).toBeLessThanOrEqual(14);

    const readableFull = await inspectSmall("readable-press-full", `<!doctype html><html><body style="margin:0;width:1920px;height:1080px;background:#101010">
      <div style="position:absolute;left:128px;top:210px;width:1664px;height:620px;overflow:hidden;border-radius:12px">
        <img src="press-wide.png" style="position:absolute;left:-512px;top:-320px;width:2688px;height:1512px">
      </div>
    </body></html>`);
    expect(readableFull).toEqual([]);

    const photoPng = path.join(dir, "natural-photo.png");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=800x800", "-frames:v", "1", photoPng]);
    const photoFloat = await inspectSmall("photo-float", `<!doctype html><html><body style="margin:0;width:1920px;height:1080px;background:transparent">
      <div style="position:absolute;left:1100px;top:140px;width:760px;height:760px;overflow:hidden;border-radius:12px">
        <img src="natural-photo.png" style="width:760px;height:760px">
      </div>
    </body></html>`);
    expect(photoFloat).toEqual([]);
  });
});
