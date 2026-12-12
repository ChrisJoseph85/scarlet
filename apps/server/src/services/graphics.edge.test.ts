import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProject, timelineFromKeepRanges, type Project } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken } from "../auth.js";
import { storeVersion } from "./timeline.js";
import { cancelTask, createTask } from "./tasks.js";
import {
  adoptLinkedFiles, assetPath, checkAttachments, findAttachment, graphicMedia, graphicSource, MAX_ATTACHMENT_BYTES, readDocument, readFileDocument,
  renderProjectGraphic, saveAttachment, saveStyleGuide, startGraphicRenderJob, styleGuidePath, swapInFolder, waitGraphicRenderJob,
} from "./graphics.js";

// Chrome, FFmpeg and PDFium draw, measure and read pages: the test says what they give back.
const drawing = vi.hoisted(() => ({
  renderGraphic: vi.fn(), graphicCoverage: vi.fn(), graphicOver: vi.fn(), renderTimelineFrame: vi.fn(), renderPdfDocument: vi.fn(),
}));
vi.mock("@scarlet/render", async real => ({ ...await real<typeof import("@scarlet/render")>(), ...drawing }));

let directory: string;
let workspace: ScarletApp;
let project: Project;
let logs: string[];

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "scarlet-graphics-edge-test-"));
  logs = [];
  // Drawing is mocked, but a browser must still be found: a stand-in file, so no installed Chrome is needed.
  const chrome = join(directory, "chrome");
  writeFileSync(chrome, "");
  workspace = createApp({ dataDir: join(directory, "data"), skillsSeedDir: join(directory, "empty-seed"), env: { SCARLET_CHROME: chrome }, log: line => { logs.push(line); } });
  project = workspace.ctx.repos.projects.insert(createProject("Graphics"));
  workspace.ctx.paths.ensureProject(project.id);
  for (const mock of Object.values(drawing)) mock.mockReset();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await workspace.ctx.close();
  rmSync(directory, { recursive: true, force: true });
});

async function* chunks(...parts: Array<string | Uint8Array>) {
  for (const part of parts) yield typeof part === "string" ? new TextEncoder().encode(part) : part;
}
/** An attachment folder as the editor's drop leaves it. */
function attach(id: string, files: Record<string, string | Buffer>) {
  const folder = join(workspace.ctx.paths.attachments(project.id), id);
  mkdirSync(folder, { recursive: true });
  for (const [name, data] of Object.entries(files)) writeFileSync(join(folder, name), data);
  return folder;
}
const graphicsFolder = () => existsSync(workspace.ctx.paths.graphics(project.id)) ? readdirSync(workspace.ctx.paths.graphics(project.id)) : [];

describe("attachments", () => {
  it("keeps a dropped file under its own name, counting its size and keeping a type that says something", async () => {
    const saved = await saveAttachment(workspace.ctx, project.id, "../Brand guide.pdf", chunks("%PDF", "-1.7"), "application/pdf");
    expect(saved).toMatchObject({ name: "Brand guide.pdf", size: 8, mime: "application/pdf" });
    expect(saved.id).toMatch(/^att_/);
    expect(await findAttachment(workspace.ctx, project.id, saved.id)).toEqual({
      attachment: { id: saved.id, name: "Brand guide.pdf", size: 8, mime: "application/pdf" },
      path: join(workspace.ctx.paths.attachments(project.id), saved.id, "Brand guide.pdf"),
    });
    const plain = await saveAttachment(workspace.ctx, project.id, "notes.bin", chunks("x"), "application/octet-stream");
    expect(plain.mime).toBeUndefined();
    const long = await saveAttachment(workspace.ctx, project.id, "a.txt", chunks("x"), `text/plain; ${"x".repeat(300)}`);
    expect(long.mime).toHaveLength(200);
    expect((await saveAttachment(workspace.ctx, project.id, "a.txt", chunks())).mime).toBeUndefined();
  });

  it("refuses a file over the limit and leaves nothing of it behind", async () => {
    // A chunk that says it is over the limit is refused before anything is written.
    const huge = { byteLength: MAX_ATTACHMENT_BYTES + 1 } as Uint8Array;
    await expect(saveAttachment(workspace.ctx, project.id, "footage.mov", chunks("ok", huge))).rejects.toMatchObject({ status: 413, code: "attachment_too_large" });
    expect(readdirSync(workspace.ctx.paths.attachments(project.id))).toEqual([]);
  });

  it("finds no attachment by an unsafe id, an empty or hidden-only folder, or one whose entry is a folder", async () => {
    attach("att_hidden", { ".DS_Store": "x" });
    mkdirSync(join(attach("att_dir", {}), "inner"));
    attach("att_empty", {});
    for (const id of ["../att_hidden", "att hidden", "att_hidden", "att_dir", "att_empty", "att_none"]) {
      expect(await findAttachment(workspace.ctx, project.id, id)).toBeNull();
    }
    // A file with no known type has none.
    attach("att_raw", { "data.xyz": "1" });
    expect((await findAttachment(workspace.ctx, project.id, "att_raw"))!.attachment).toEqual({ id: "att_raw", name: "data.xyz", size: 1 });
  });

  it("checks a request's attachments are this project's, and names those that aren't", async () => {
    attach("att_logo", { "logo.png": "png" });
    expect(await checkAttachments(workspace.ctx, project.id, undefined)).toBeUndefined();
    expect(await checkAttachments(workspace.ctx, project.id, [])).toBeUndefined();
    // The type the request gave wins over the one from the name.
    expect(await checkAttachments(workspace.ctx, project.id, [{ id: "att_logo", name: "renamed.png", size: 0, mime: "image/x-custom" }]))
      .toEqual([{ id: "att_logo", name: "logo.png", size: 3, mime: "image/x-custom" }]);
    expect(await checkAttachments(workspace.ctx, project.id, [{ id: "att_logo", name: "logo.png", size: 0 }])).toEqual([{ id: "att_logo", name: "logo.png", size: 3, mime: "image/png" }]);
    await expect(checkAttachments(workspace.ctx, project.id, [{ id: "att_gone", name: "gone.pdf", size: 1 }]))
      .rejects.toMatchObject({ status: 400, code: "unknown_attachment", message: "“gone.pdf” isn't a file attached in this project. Attach it again." });
    await expect(checkAttachments(workspace.ctx, project.id, [{ id: "att_a", name: "a.pdf", size: 1 }, { id: "att_logo", name: "logo.png", size: 1 }, { id: "att_b", name: "b.pdf", size: 1 }]))
      .rejects.toMatchObject({ message: "“a.pdf”, “b.pdf” aren't files attached in this project. Attach them again." });
  });
});

describe("the style guide", () => {
  it("refuses a guide from an attachment that isn't there, and keeps one of words alone with no file", async () => {
    await expect(saveStyleGuide(workspace.ctx, project.id, { name: "House", attachmentId: "att_none" }, null)).rejects.toMatchObject({ status: 400, code: "unknown_attachment" });
    const guide = await saveStyleGuide(workspace.ctx, project.id, { name: "House", text: "Use bold sans titles." }, null);
    expect(guide).toMatchObject({ name: "House", text: "Use bold sans titles." });
    expect(guide.file).toBeUndefined();
    // Blank words are none.
    expect((await saveStyleGuide(workspace.ctx, project.id, { name: "Bare", text: "   " }, null)).text).toBeUndefined();
  });

  it("finds a guide's file only inside the project", () => {
    const { ctx } = workspace;
    expect(styleGuidePath(ctx, project.id, undefined)).toBeUndefined();
    expect(styleGuidePath(ctx, project.id, { name: "Words", savedAt: "2026-01-01T00:00:00.000Z" })).toBeUndefined();
    expect(styleGuidePath(ctx, project.id, { name: "Out", file: "../../etc/passwd", savedAt: "2026-01-01T00:00:00.000Z" })).toBeUndefined();
    expect(styleGuidePath(ctx, project.id, { name: "In", file: "style-guide/guide.pdf", savedAt: "2026-01-01T00:00:00.000Z" }))
      .toBe(join(ctx.paths.project(project.id), "style-guide", "guide.pdf"));
  });

  it("refuses to swap a folder in where its parent isn't a folder", async () => {
    writeFileSync(join(directory, "plain"), "file");
    mkdirSync(join(directory, "staging"));
    await expect(swapInFolder(join(directory, "staging"), join(directory, "plain", "guide"))).rejects.toMatchObject({ code: process.platform === "win32" ? "EINVAL" : "ENOTDIR" });
    expect(existsSync(join(directory, "staging"))).toBe(true);
  });

  it("reads the guide's words when it has no file, its file when it has one, and says when there is none", async () => {
    const { ctx } = workspace;
    await expect(readDocument(ctx, project.id, { styleGuide: true })).rejects.toMatchObject({ status: 404 });
    await saveStyleGuide(ctx, project.id, { name: "House", text: "Titles in white." }, null);
    expect(await readDocument(ctx, project.id, { styleGuide: true })).toEqual({ name: "House", path: "", size: 16, mime: "text/plain", text: "Titles in white." });
    await saveStyleGuide(ctx, project.id, { name: "Empty" }, null);
    expect(await readDocument(ctx, project.id, { styleGuide: true })).toEqual({ name: "Empty", path: "", size: 0, mime: "text/plain", text: "" });
    attach("att_guide", { "guide.md": "# Brand" });
    await saveStyleGuide(ctx, project.id, { name: "Brand", attachmentId: "att_guide" }, null);
    expect(await readDocument(ctx, project.id, { styleGuide: true })).toMatchObject({ name: "guide.md", mime: "text/markdown", text: "# Brand" });
  });
});

describe("reading a document", () => {
  it("reads text as text, a small picture as itself, and something else as where it is", async () => {
    const folder = attach("att_docs", {});
    writeFileSync(join(folder, "notes.json"), '{"a":1}');
    const read = (name: string) => readFileDocument(workspace.ctx, join(folder, name), name);
    expect(await read("notes.json")).toEqual({ name: "notes.json", path: join(folder, "notes.json"), size: 7, mime: "application/json", text: '{"a":1}' });
    writeFileSync(join(folder, "logo.png"), Buffer.from([1, 2, 3]));
    expect((await read("logo.png")).image).toEqual({ mime: "image/png", data: "AQID" });
    writeFileSync(join(folder, "font.woff2"), "font");
    expect(await read("font.woff2")).toEqual({ name: "font.woff2", path: join(folder, "font.woff2"), size: 4, mime: "font/woff2" });
    writeFileSync(join(folder, "model.bin"), "?");
    expect(await read("model.bin")).toEqual({ name: "model.bin", path: join(folder, "model.bin"), size: 1 });
  });

  it("shrinks a large picture to a JPEG before handing it over", async () => {
    const folder = attach("att_big", { "poster.webp": Buffer.alloc(4 * 1024 * 1024 + 1) });
    const extract = vi.spyOn(workspace.ctx.render, "extractFrame").mockResolvedValue(Buffer.from("jpeg"));
    const read = await readFileDocument(workspace.ctx, join(folder, "poster.webp"), "poster.webp");
    expect(read.image).toEqual({ mime: "image/jpeg", data: Buffer.from("jpeg").toString("base64") });
    expect(extract).toHaveBeenCalledWith(join(folder, "poster.webp"), 0, expect.objectContaining({ width: 1600 }));
  });

  it("draws a PDF's first six pages, or the whole-numbered pages asked for, up to eight", async () => {
    attach("att_pdf", { "deck.pdf": "%PDF" });
    drawing.renderPdfDocument.mockImplementation(async (_file: string, pages: number[]) => ({ pageCount: 12, pages: pages.map(page => ({ page, jpeg: Buffer.from(`p${page}`) })) }));
    const whole = await readDocument(workspace.ctx, project.id, { attachmentId: "att_pdf" });
    expect(whole).toMatchObject({ name: "deck.pdf", mime: "application/pdf", pageCount: 12 });
    expect(whole.pages!.map(p => p.page)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(whole.pages![0]!.jpeg).toBe(Buffer.from("p1").toString("base64"));
    await readDocument(workspace.ctx, project.id, { attachmentId: "att_pdf", pages: [0, 2, 2.5, -1, 3, 4, 5, 6, 7, 8, 9, 10, 11] });
    expect(drawing.renderPdfDocument.mock.calls[1]![1]).toEqual([2, 3, 4, 5, 6, 7, 8, 9]);
    await readDocument(workspace.ctx, project.id, { attachmentId: "att_pdf", pages: [] });
    expect(drawing.renderPdfDocument.mock.calls[2]![1]).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("says an attachment isn't there when none is named or it is gone", async () => {
    await expect(readDocument(workspace.ctx, project.id, {})).rejects.toMatchObject({ status: 404 });
    await expect(readDocument(workspace.ctx, project.id, { attachmentId: "att_gone" })).rejects.toMatchObject({ status: 404 });
  });
});

describe("a graphic's page and files", () => {
  it("keeps every linked path inside the graphic's folder, and the page as the page", () => {
    expect(assetPath("img\\logo.png")).toBe("img/logo.png");
    expect(assetPath("./fonts//Brand.woff2")).toBe("fonts/Brand.woff2");
    for (const bad of ["", "/", "/etc/passwd", "../secret.png", "img/../../x", ".env", "img/.hidden", "C:/logo.png", "a\u0001b.png"]) {
      expect(() => assetPath(bad), bad).toThrow(expect.objectContaining({ status: 400, code: "bad_asset" }));
    }
    expect(() => assetPath("./index.html")).toThrow("index.html is the page itself.");
  });

  it("brings each linked file in once, leaves links outside the library and folders alone, and reads a bad file URL as no file", async () => {
    const root = workspace.ctx.paths.project(project.id);
    const files = attach("att_page", { "logo.png": "logo" });
    mkdirSync(join(files, "folder.png"));
    const folder = join(directory, "page");
    mkdirSync(folder);
    const outside = join(directory, "outside.png");
    writeFileSync(outside, "outside");
    const logo = join(files, "logo.png");
    const html = [
      `<img src="${logo}">`, `<img src=${logo}>`, `<img src="${join(files, "folder.png")}">`, `<img src="${outside}">`,
      `<img src="file://elsewhere/share/logo.png">`, `<img src="//cdn.example.com/logo.png">`, `<img src="">`,
    ].join("\n");
    const out = await adoptLinkedFiles(html, folder, [root]);
    expect(readdirSync(join(folder, "linked"))).toHaveLength(1);
    const lines = out.split("\n");
    expect(lines[0]).toMatch(/^<img src="linked\/[0-9a-f]{8}-logo\.png">$/);
    expect(lines[1]).toMatch(/^<img src=linked\/[0-9a-f]{8}-logo\.png>$/);
    expect(lines.slice(2)).toEqual(html.split("\n").slice(2));
  });

  it("names a drawn graphic's page, and refuses media of another project, not drawn by Scarlet, or with a page outside it", () => {
    const { ctx } = workspace;
    ctx.repos.projects.putMedia(project.id, { id: "gfx", name: "Title.mov", path: "title.mov", kind: "graphic", duration: 4, graphic: { source: "graphics/gfx_1/index.html" } }, "ready");
    ctx.repos.projects.putMedia(project.id, { id: "clip", name: "Clip.mov", path: "clip.mov", kind: "video" }, "ready");
    ctx.repos.projects.putMedia(project.id, { id: "escaped", name: "Escaped.mov", path: "e.mov", kind: "graphic", graphic: { source: "../../outside/index.html" } }, "ready");
    expect(graphicMedia(ctx, project.id, "gfx").page).toBe(join(ctx.paths.project(project.id), "graphics", "gfx_1", "index.html"));
    expect(() => graphicMedia(ctx, project.id, "nothing")).toThrow(expect.objectContaining({ status: 404 }));
    expect(() => graphicMedia(ctx, "prj_other", "gfx")).toThrow(expect.objectContaining({ status: 404 }));
    expect(() => graphicMedia(ctx, project.id, "clip")).toThrow(expect.objectContaining({ status: 400, code: "not_a_drawn_graphic" }));
    expect(() => graphicMedia(ctx, project.id, "escaped")).toThrow(expect.objectContaining({ status: 404 }));
  });

  it("reads a graphic's page and lists its files, nested ones too and hidden ones not", async () => {
    const { ctx } = workspace;
    ctx.repos.projects.putMedia(project.id, { id: "gfx", name: "Title.mov", path: "title.mov", kind: "graphic", duration: 4, width: 1920, height: 1080, fps: 30,
      graphic: { source: "graphics/gfx_1/index.html" } }, "ready");
    await expect(graphicSource(ctx, project.id, "gfx")).rejects.toMatchObject({ status: 404 });
    const folder = join(ctx.paths.graphics(project.id), "gfx_1");
    mkdirSync(join(folder, "fonts"), { recursive: true });
    writeFileSync(join(folder, "index.html"), "<h1>Hi</h1>");
    writeFileSync(join(folder, "logo.png"), "png");
    writeFileSync(join(folder, ".DS_Store"), "x");
    writeFileSync(join(folder, "fonts", "Brand.woff2"), "font");
    const source = await graphicSource(ctx, project.id, "gfx");
    expect(source).toMatchObject({ mediaId: "gfx", name: "Title.mov", html: "<h1>Hi</h1>", source: join(folder, "index.html"), duration: 4, width: 1920, height: 1080, fps: 30 });
    expect(source.files.sort()).toEqual(["fonts/Brand.woff2", "logo.png"]);
  });
});

describe("drawing a graphic", () => {
  const signal = () => new AbortController().signal;
  const draw = (input: Partial<Parameters<typeof renderProjectGraphic>[2]>, over: Partial<Project> = {}, stop = signal()) =>
    renderProjectGraphic(workspace.ctx, { ...workspace.ctx.repos.projects.get(project.id)!, ...over }, { options: {}, html: "<h1>Title</h1>", assets: new Map(), ...input }, null, () => {}, stop);
  /** Chrome draws the page, but a font it asks for isn't there, so the graphic is checked and not added. */
  function missingFont() {
    drawing.renderGraphic.mockImplementation(async (opts: { htmlFile: string }) => ({ output: "", frames: 1, missingFonts: [{ family: "Brand Sans", sample: "Title" }], installedFonts: ["Helvetica"],
      problems: [], elapsedMs: 12, page: readFileSync(opts.htmlFile, "utf8") }));
    drawing.graphicCoverage.mockImplementation(async (_movie: string, times: number[]) => times.map(time => ({ time, box: { left: 0.1, top: 0.7, right: 0.6, bottom: 0.9 } })));
  }

  it("asks for the page and how long it lasts before drawing anything", async () => {
    await expect(draw({ html: undefined, options: { duration: 4 } })).rejects.toMatchObject({ status: 400, code: "missing_page" });
    await expect(draw({})).rejects.toMatchObject({ status: 400, code: "missing_duration" });
    expect(drawing.renderGraphic).not.toHaveBeenCalled();
  });

  it("refuses too many files, files too large together, or a file outside its folder, and keeps no folder", async () => {
    const many = new Map(Array.from({ length: 65 }, (_, i) => [`f${i}.png`, Buffer.from("x")] as const));
    await expect(draw({ options: { duration: 2 }, assets: many })).rejects.toMatchObject({ status: 400, code: "too_many_assets" });
    const big = new Map([["a.png", Buffer.from("a")], ["b.png", { length: 256 * 1024 * 1024 } as Buffer]]);
    await expect(draw({ options: { duration: 2 }, assets: big })).rejects.toMatchObject({ status: 413, code: "assets_too_large" });
    await expect(draw({ options: { duration: 2 }, assets: new Map([["../x.png", Buffer.from("x")]]) })).rejects.toMatchObject({ status: 400, code: "bad_asset" });
    expect(graphicsFolder()).toEqual([]);
    expect(drawing.renderGraphic).not.toHaveBeenCalled();
  });

  it("checks a graphic whose font is missing at three moments, at the project's size, and doesn't add it", async () => {
    missingFont();
    const result = await draw({ options: { duration: 3 } });
    expect(result).toEqual({ missingFonts: [{ family: "Brand Sans", sample: "Title" }], installedFonts: ["Helvetica"], problems: [],
      checks: [0.43, 1.5, 2.57].map(time => ({ time: expect.closeTo(time, 2), box: { left: 0.1, top: 0.7, right: 0.6, bottom: 0.9 } })),
      width: 1920, height: 1080, fps: 30, duration: 3, renderMs: 12 });
    expect(drawing.renderGraphic.mock.calls[0]![0]).toMatchObject({ width: 1920, height: 1080, fps: 30, duration: 3 });
    expect(drawing.graphicOver).not.toHaveBeenCalled();
    expect(graphicsFolder()).toEqual([]);
    expect(workspace.ctx.repos.projects.get(project.id)!.media).toEqual([]);
  });

  it("previews both camera glides around a long hold and reports a late entrance or early end without moving either", async () => {
    missingFont();
    const { ctx } = workspace;
    ctx.repos.projects.putMedia(project.id, { id: "camera", name: "camera.mov", path: "camera.mov", kind: "video", duration: 60 }, "ready");
    const tl = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 60 }]);
    const v = storeVersion(ctx, project.id, tl, { parent: null });
    ctx.repos.projects.update(project.id, { head: v.version });
    const checkOps = [{ op: "updateClip", clipId: tl.tracks[0]!.clips[0]!.id, patch: { keyframes: [
      { time: 5, transform: { scale: 1 } }, { time: 5.8, transform: { scale: 1.4 }, ease: "hold" },
      { time: 24.2, transform: { scale: 1.4 } }, { time: 25, transform: { scale: 1 } },
    ] } }];
    const together = await draw({ options: { checkAt: 5, duration: 20, checkOps } });
    expect(together.problems).toEqual([]);
    expect(together.checks.map(c => c.time)).toEqual([0.4, 3, 10, 17, 19.6]);

    const late = await draw({ options: { checkAt: 5.6, duration: 18.6, checkOps, checkTimes: [2, 4] } });
    expect(late.problems).toEqual([expect.stringContaining("starts at 5.600 s"), expect.stringContaining("ends at 24.200 s")]);
    expect(late.checks.map(c => c.time)).toEqual([2, 4]);
    expect(late.duration).toBe(18.6);

    const heldOnly = await draw({ options: { checkAt: 5.8, duration: 18.4, checkOps } });
    expect(heldOnly.problems).toHaveLength(2);
    expect(heldOnly.checks).toHaveLength(3);
  });

  it("checks a portrait graphic on the video canvas and stops at the last frame", async () => {
    missingFont();
    drawing.renderGraphic.mockResolvedValue({ output: "", frames: 1, missingFonts: [{ family: "Brand Sans", sample: "T" }], installedFonts: [], problems: ["404 logo.png"], elapsedMs: 3 });
    drawing.graphicOver.mockResolvedValue(Buffer.from("fitted"));
    const result = await draw({ options: { duration: 2, fps: 25, width: 1080, height: 1920, checkTimes: [0, 1, 5], pictures: true } });
    expect(drawing.graphicCoverage.mock.calls[0]![1]).toEqual([0, 1, 1.96]);
    expect(drawing.graphicCoverage.mock.calls[0]![2]).toEqual({ width: project.settings.width, height: project.settings.height });
    expect(drawing.graphicOver.mock.calls[0]![3]).toEqual({ width: 960, height: 540 });
    expect(result).toMatchObject({ problems: ["404 logo.png"], width: 1080, height: 1920, fps: 25 });
    expect(result).not.toHaveProperty("installedFonts");
  });

  it("lays each check picture over the edit at the time asked, falling back from the preview pictures to the source", async () => {
    missingFont();
    const { ctx } = workspace;
    ctx.repos.projects.putMedia(project.id, { id: "camera", name: "camera.mov", path: "camera.mov", kind: "video", duration: 60 }, "ready");
    const v = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 60 }]), { parent: null });
    ctx.repos.projects.update(project.id, { head: v.version });
    drawing.renderTimelineFrame.mockImplementation(async (_p: Project, _t: unknown, _r: unknown, _root: string, _s: AbortSignal, _w: number, inputs: { pictureSource?: unknown }) => {
      if (inputs.pictureSource) throw new Error("no preview yet");
      return Buffer.from("frame");
    });
    drawing.graphicOver.mockResolvedValue(Buffer.from("over"));
    const keepClear = [[25, 5, 55, 95]];
    const opaqueBox = { left: 0.15, top: 0.75, right: 0.55, bottom: 0.85 };
    drawing.graphicCoverage.mockResolvedValueOnce([{ time: 0.5, box: opaqueBox, opaqueBox, coveredPercent: [11] }]);
    const result = await draw({ options: { duration: 2, checkTimes: [0.5], checkAt: 10, pictures: true, keepClear } });
    expect(drawing.graphicCoverage.mock.calls[0]![3]).toMatchObject({ keepClear });
    expect(result).toMatchObject({ keepClear, checks: [{ opaqueBox, coveredPercent: [11], backgroundJpeg: Buffer.from("frame").toString("base64") }] });
    expect(result).toMatchObject({ checkAt: 10, checkVersion: v.version, checks: [{ time: 0.5, jpeg: Buffer.from("over").toString("base64") }] });
    expect(drawing.renderTimelineFrame).toHaveBeenCalledTimes(2);
    expect(drawing.renderTimelineFrame.mock.calls[0]![2]).toEqual({ start: 10.5, end: 10.5 + 1 / 30 });
    expect(drawing.graphicOver.mock.calls[0]!.slice(1, 4)).toEqual([0.5, Buffer.from("frame"), { width: 960, height: 540 }]);

    // Without preview pictures, the version behind checkAt is still returned so callers can pair narration with it.
    drawing.renderTimelineFrame.mockClear();
    drawing.graphicOver.mockClear();
    const noPictures = await draw({ options: { duration: 2, checkTimes: [0.5], checkAt: 10, pictures: false } });
    expect(noPictures).toMatchObject({ checkAt: 10, checkVersion: v.version, checks: [{ time: 0.5 }] });
    expect(drawing.renderTimelineFrame).not.toHaveBeenCalled();
    expect(drawing.graphicOver).not.toHaveBeenCalled();
  });

  it("previews a revision over the camera without stacking it on the graphic it replaces", async () => {
    missingFont();
    const { ctx } = workspace;
    const folder = join(ctx.paths.graphics(project.id), "gfx_old");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "index.html"), "<p>Post</p>");
    ctx.repos.projects.putMedia(project.id, { id: "gfx", name: "Post", path: "post.mov", kind: "graphic", duration: 5, graphic: { source: "graphics/gfx_old/index.html" } }, "ready");
    ctx.repos.projects.putMedia(project.id, { id: "camera", name: "Camera", path: "cam.mov", kind: "video", duration: 20 }, "ready");
    const tl = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 20 }]);
    const card = timelineFromKeepRanges(project.id, "gfx", [{ start: 0, end: 5 }]).tracks[0]!;
    card.id = "cards";
    card.clips[0]!.id = "first";
    card.clips.push({ ...card.clips[0]!, id: "again", timelineIn: 10 });
    tl.tracks.push(card);
    const v = storeVersion(ctx, project.id, tl, { parent: null });
    ctx.repos.projects.update(project.id, { head: v.version });
    drawing.renderTimelineFrame.mockResolvedValue(Buffer.from("camera"));
    drawing.graphicOver.mockResolvedValue(Buffer.from("revised"));
    await draw({ options: { basedOn: "gfx", checkAt: 0, checkTimes: [1], pictures: true } });
    const rendered = drawing.renderTimelineFrame.mock.calls[0]![1];
    expect(rendered.tracks.at(-1).clips[0].enabled).toBe(false);
    expect(rendered.tracks.at(-1).clips[1].enabled).not.toBe(false);
    expect(ctx.repos.versions.get(project.id, v.version)!.timeline.tracks.at(-1)!.clips[0]!.enabled).not.toBe(false);
  });

  it("applies checkOps strictly in memory for preview backgrounds without modifying project head, and fails fast on invalid checkOps", async () => {
    missingFont();
    const { ctx } = workspace;
    ctx.repos.projects.putMedia(project.id, { id: "camera", name: "camera.mov", path: "camera.mov", kind: "video", duration: 60 }, "ready");
    const tl = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 60 }]);
    const clipId = tl.tracks[0]!.clips[0]!.id;
    const v = storeVersion(ctx, project.id, tl, { parent: null });
    ctx.repos.projects.update(project.id, { head: v.version });

    const seenTimelines: Timeline[] = [];
    drawing.renderTimelineFrame.mockImplementation(async (_p: Project, renderedTl: Timeline) => {
      seenTimelines.push(renderedTl);
      return Buffer.from("framed");
    });
    drawing.graphicOver.mockResolvedValue(Buffer.from("over-framed"));

    const result = await draw({
      options: {
        duration: 2,
        checkTimes: [0.5],
        checkAt: 10,
        checkVersion: v.version,
        checkOps: [{ op: "updateClip", clipId, patch: { transform: { x: -0.22, y: 0.27, scale: 1.62 } } }],
        pictures: true,
      },
    });
    expect(result).toMatchObject({ checkAt: 10, checkVersion: v.version, checks: [{ time: 0.5, jpeg: Buffer.from("over-framed").toString("base64") }] });
    // Preview frame saw the shifted camera transform...
    expect(seenTimelines[0]!.tracks[0]!.clips[0]).toMatchObject({ transform: { x: -0.22, y: 0.27, scale: 1.62 } });
    // ...while the saved project head and stored version stayed untouched.
    expect(ctx.repos.projects.get(project.id)!.head).toBe(v.version);
    expect((ctx.repos.versions.get(project.id, v.version)!.timeline.tracks[0]!.clips[0] as { transform?: unknown }).transform).toBeUndefined();

    // Invalid checkOps fail fast before launching Chrome / renderGraphic.
    drawing.renderGraphic.mockClear();
    await expect(draw({
      options: {
        duration: 2,
        checkAt: 10,
        checkOps: [{ op: "updateClip", clipId: "missing_clip", patch: { transform: { scale: 1.5 } } }],
        pictures: true,
      },
    })).rejects.toMatchObject({ code: "bad_check_ops" });
    expect(drawing.renderGraphic).not.toHaveBeenCalled();
  });

  it("goes on without a check picture it couldn't make, saying why, and quietly once the caller has gone", async () => {
    missingFont();
    const { ctx } = workspace;
    ctx.repos.projects.putMedia(project.id, { id: "camera", name: "camera.mov", path: "camera.mov", kind: "video", duration: 60 }, "ready");
    const v = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 60 }]), { parent: null });
    ctx.repos.projects.update(project.id, { head: v.version });
    drawing.renderTimelineFrame.mockRejectedValue(new Error("decoder failed"));
    drawing.graphicOver.mockRejectedValue(new Error("overlay failed"));
    const result = await draw({ taskId: "tsk_abcdefghijkl", options: { duration: 2, checkTimes: [1], checkAt: 0, pictures: true } });
    expect(result.checks).toEqual([{ time: 1, box: expect.any(Object) }]);
    expect(logs).toContain(`[graphics] check-picture-failed stage=background task=tsk_abcdefghijkl project=${project.id} at=1.00 decoder failed`);
    expect(logs).toContain(`[graphics] check-picture-failed stage=overlay task=tsk_abcdefghijkl project=${project.id} at=1.00 overlay failed`);
    // With no edit to lay it over, a picture is drawn over grey; without a task, the log says none.
    logs.length = 0;
    ctx.repos.projects.update(project.id, { head: undefined as never });
    await draw({ options: { duration: 2, checkTimes: [1], checkAt: 3, pictures: true } }, { head: undefined });
    expect(drawing.graphicOver.mock.calls.at(-1)![2]).toBeNull();
    expect(logs.filter(l => l.includes("check-picture-failed"))).toEqual([`[graphics] check-picture-failed stage=overlay task=none project=${project.id} at=1.00 overlay failed`]);
    logs.length = 0;
    const gone = new AbortController();
    drawing.renderTimelineFrame.mockImplementationOnce(async () => {
      gone.abort();
      throw gone.signal.reason;
    });
    await draw({ options: { duration: 2, checkTimes: [1], checkAt: 0, pictures: true } }, {}, gone.signal);
    expect(logs.filter(l => l.includes("check-picture-failed"))).toEqual([]);
  });

  it("brings the files of the graphic it revises, but not its page, previews or hidden files, and lasts as long by default", async () => {
    missingFont();
    const { ctx } = workspace;
    const old = join(ctx.paths.graphics(project.id), "gfx_old");
    mkdirSync(join(old, "img"), { recursive: true });
    for (const name of ["index.html", "template.html", ".hidden", "preview-1.png", "logo.png", "img/bg.png"]) writeFileSync(join(old, name), name);
    ctx.repos.projects.putMedia(project.id, { id: "gfx", name: "Title.mov", path: "title.mov", kind: "graphic", duration: 5, graphic: { source: "graphics/gfx_old/index.html" } }, "ready");
    let copied: string[] = [];
    drawing.renderGraphic.mockImplementation(async (opts: { htmlFile: string }) => {
      const folder = join(opts.htmlFile, "..");
      copied = readdirSync(folder, { recursive: true }).map(name => String(name).replaceAll("\\", "/")).sort();
      return { output: "", frames: 1, missingFonts: [{ family: "Brand Sans", sample: "T" }], installedFonts: [], problems: [], elapsedMs: 1 };
    });
    const result = await draw({ options: { basedOn: "gfx" }, assets: new Map([["fonts/new.woff2", Buffer.from("font")]]) });
    expect(result.duration).toBe(5);
    expect(copied).toEqual(["fonts", "fonts/new.woff2", "img", "img/bg.png", "index.html", "logo.png"]);
    // The revised graphic's own folder is untouched.
    expect(statSync(join(old, "index.html")).isFile()).toBe(true);
  });

  it("draws a page laid out smaller than the video at the video's resolution, and keeps its layout size for revisions", async () => {
    const { ctx } = workspace;
    const fourK = { settings: { ...ctx.repos.projects.get(project.id)!.settings, width: 3840, height: 2160 } };
    const origHash = ctx.render.hashFile, origProbe = ctx.render.probeMedia;
    ctx.render.hashFile = async () => `hash_${Math.random()}`;
    ctx.render.probeMedia = async () => ({ kind: "video", duration: 3, fps: 30, width: 3840, height: 2160, hasAudio: false, hasAlpha: true } as never);
    drawing.renderGraphic.mockImplementation(async (opts: { output: string }) => {
      writeFileSync(opts.output, "fake-mov");
      return { output: opts.output, frames: 90, missingFonts: [], installedFonts: [], problems: [], elapsedMs: 5 };
    });
    drawing.graphicCoverage.mockImplementation(async (_movie: string, times: number[]) => times.map(time => ({ time, box: { left: 0.05, top: 0.1, right: 0.4, bottom: 0.3 }, opaqueShare: 0.1 })));
    try {
      const card = await draw({ options: { duration: 3, width: 1920, height: 1080, name: "Card" } }, fourK);
      expect(drawing.renderGraphic.mock.calls[0]![0]).toMatchObject({ width: 1920, height: 1080, scale: 2 });
      const media = card.media as { id: string; graphic?: { page?: unknown } };
      expect(media.graphic?.page).toEqual({ width: 1920, height: 1080 });
      expect(await graphicSource(ctx, project.id, media.id)).toMatchObject({ width: 1920, height: 1080 });

      // Revised without a size, it is laid out as before, and drawn at 4K again.
      await draw({ options: { basedOn: media.id } }, fourK);
      expect(drawing.renderGraphic.mock.calls[1]![0]).toMatchObject({ width: 1920, height: 1080, scale: 2, duration: 3 });

      // A page laid out at the video's size, or a graphic drawn before pages kept their size, is drawn as it is laid out.
      await draw({ options: { duration: 3 } }, fourK);
      expect(drawing.renderGraphic.mock.calls[2]![0]).toMatchObject({ width: 3840, height: 2160, scale: 1 });
      ctx.repos.projects.putMedia(project.id, { id: "old", name: "Old.mov", path: "old.mov", kind: "graphic", duration: 2, width: 1280, height: 720,
        graphic: { source: "graphics/gfx_old/index.html" } }, "ready");
      mkdirSync(join(ctx.paths.graphics(project.id), "gfx_old"), { recursive: true });
      await draw({ options: { basedOn: "old" } }, fourK);
      expect(drawing.renderGraphic.mock.calls[3]![0]).toMatchObject({ width: 1280, height: 720, scale: 3 });
    } finally {
      ctx.render.hashFile = origHash;
      ctx.render.probeMedia = origProbe;
    }
  });

  it("measures the opaque area and both animated edges of full-screen graphics and overlays", async () => {
    const mockMovie = async (opts: { output: string }) => {
      writeFileSync(opts.output, "fake-mov");
      return { output: opts.output, frames: 90, missingFonts: [], installedFonts: [], problems: [], elapsedMs: 5 };
    };
    const origHash = workspace.ctx.render.hashFile;
    const origProbe = workspace.ctx.render.probeMedia;
    workspace.ctx.render.hashFile = async () => `hash_${Math.random()}`;
    workspace.ctx.render.probeMedia = async () => ({ kind: "video", duration: 3, fps: 30, width: 1920, height: 1080, hasAudio: false, hasAlpha: true } as never);
    try {
      // Full-screen graphic with CSS fade-in at 0 and CSS fade-out at the last frame.
      drawing.renderGraphic.mockImplementation(mockMovie);
      drawing.graphicCoverage.mockImplementation(async (_movie: string, times: number[]) =>
        times.map(time => time <= 0.01 || time >= 2.95
          ? { time, box: null }
          : { time, box: { left: 0, top: 0, right: 1, bottom: 1 }, opaqueShare: 1 }));
      const full = await draw({ options: { duration: 3, name: "Explainer" } });
      expect((full.media as { graphic?: unknown })?.graphic).toEqual({
        source: expect.stringMatching(/^graphics\/gfx_.*\/index\.html$/),
        fullFrame: true,
        fadesIn: true,
        fadesOut: true,
      });

      // Transparent lower third: low opaqueShare, steady through the end, so none of fullFrame/fadesIn/fadesOut are set.
      drawing.graphicCoverage.mockImplementation(async (_movie: string, times: number[]) =>
        times.map(time => ({ time, box: { left: 0.05, top: 0.75, right: 0.55, bottom: 0.92 }, opaqueShare: 0.1, alphaShare: 0.12 })));
      const overlay = await draw({ options: { duration: 3, name: "Lower third" } });
      expect((overlay.media as { graphic?: unknown })?.graphic).toEqual({
        source: expect.stringMatching(/^graphics\/gfx_.*\/index\.html$/),
        opaqueShare: 0.1,
      });

      // A partly visible entrance is still a fade, even when the requested checks skip both ends.
      drawing.graphicCoverage.mockImplementation(async (_movie: string, times: number[]) =>
        times.map(time => ({ time, box: { left: 0, top: 0, right: 0.5, bottom: 1 },
          opaqueShare: time === 0 ? 0.02 : 0.47, alphaShare: time === 0 ? 0.05 : 0.48 })));
      const entering = await draw({ options: { duration: 3, name: "Report", checkTimes: [1.5] } });
      expect((entering.media as { graphic?: unknown })?.graphic).toEqual({
        source: expect.stringMatching(/^graphics\/gfx_.*\/index\.html$/),
        opaqueShare: 0.47,
        fadesIn: true,
      });

      // Transparent lower third that fades out at the final frame: records fadesOut without fullFrame or fadesIn.
      drawing.graphicCoverage.mockImplementation(async (_movie: string, times: number[]) =>
        times.map(time => time >= 2.95
          ? { time, box: null }
          : { time, box: { left: 0.05, top: 0.75, right: 0.55, bottom: 0.92 }, opaqueShare: 0.1, alphaShare: 0.12 }));
      const fadingOverlay = await draw({ options: { duration: 3, name: "Fading lower third" } });
      expect((fadingOverlay.media as { graphic?: unknown })?.graphic).toEqual({
        source: expect.stringMatching(/^graphics\/gfx_.*\/index\.html$/),
        opaqueShare: 0.1,
        fadesOut: true,
      });

      // The first and last beats are smaller than the middle one, but each holds steady through its edge.
      drawing.graphicCoverage.mockImplementation(async (_movie: string, times: number[]) =>
        times.map(time => time > 1.0 && time < 2.0
          ? { time, box: { left: 0.1, top: 0.2, right: 0.9, bottom: 0.8 }, opaqueShare: 0.35, alphaShare: 0.4 }
          : { time, box: { left: 0.05, top: 0.75, right: 0.45, bottom: 0.9 }, opaqueShare: 0.06, alphaShare: 0.07 }));
      const multiBeat = await draw({ options: { duration: 3, name: "Multi-beat" } });
      expect((multiBeat.media as { graphic?: unknown })?.graphic).toEqual({
        source: expect.stringMatching(/^graphics\/gfx_.*\/index\.html$/),
        opaqueShare: 0.35,
      });

      // Only the translucent backdrop fades in and out. The solid screenshot stays opaque.
      drawing.graphicCoverage.mockImplementation(async (_movie: string, times: number[]) =>
        times.map(time => time === 0 || time >= 2.95
          ? { time, box: { left: 0.55, top: 0.15, right: 0.95, bottom: 0.85 }, opaqueShare: 0.15, alphaShare: 0.16 }
          : { time, box: { left: 0.5, top: 0, right: 1, bottom: 1 }, opaqueShare: 0.15, alphaShare: 0.52 }));
      const backdropOnlyFade = await draw({ options: { duration: 3, name: "Staggered side card" } });
      expect((backdropOnlyFade.media as { graphic?: unknown })?.graphic).toEqual({
        source: expect.stringMatching(/^graphics\/gfx_.*\/index\.html$/),
        opaqueShare: 0.15,
      });

      // The entire overlay is translucent, with clear frames at both ends.
      drawing.graphicCoverage.mockImplementation(async (_movie: string, times: number[]) =>
        times.map(time => time === 0 || time >= 2.95
          ? { time, box: null }
          : { time, box: { left: 0, top: 0, right: 0.5, bottom: 1 }, opaqueShare: 0, alphaShare: 0.25 }));
      const translucent = await draw({ options: { duration: 3, name: "Translucent chart" } });
      expect((translucent.media as { graphic?: unknown })?.graphic).toEqual({
        source: expect.stringMatching(/^graphics\/gfx_.*\/index\.html$/),
        opaqueShare: 0,
        fadesIn: true,
        fadesOut: true,
      });

      // Full-screen opaque MP4 template with legacy `const exitDur = 0.30;` marks fadesOut even over an opaque backdrop;
      // the same template with `const EXIT_DUR = 0;` does not.
      drawing.renderGraphic.mockImplementation(async (opts: { output: string }) => {
        const mp4 = opts.output.replace(/\.mov$/, ".mp4");
        writeFileSync(mp4, "fake-mp4");
        return { output: mp4, format: "mp4", frames: 90, missingFonts: [], installedFonts: [], problems: [], elapsedMs: 5 };
      });
      drawing.graphicCoverage.mockImplementation(async (_movie: string, times: number[]) =>
        times.map(time => ({ time, box: { left: 0, top: 0, right: 1, bottom: 1 }, opaqueShare: 1, alphaShare: 1 })));
      const legacyMp4 = await draw({
        html: "<!doctype html><html><body><script>const DURATION = 3; const exitDur = 0.30;</script></body></html>",
        options: { duration: 3, name: "Legacy full card" },
      });
      expect((legacyMp4.media as { graphic?: unknown })?.graphic).toEqual({
        source: expect.stringMatching(/^graphics\/gfx_.*\/index\.html$/),
        fullFrame: true,
        fadesOut: true,
      });
      const heldMp4 = await draw({
        html: "<!doctype html><html><body><script>const DURATION = 3; const EXIT_DUR = 0;</script></body></html>",
        options: { duration: 3, name: "Held full card" },
      });
      expect((heldMp4.media as { graphic?: unknown })?.graphic).toEqual({
        source: expect.stringMatching(/^graphics\/gfx_.*\/index\.html$/),
        fullFrame: true,
      });
      drawing.graphicCoverage.mockImplementation(async (_movie: string, times: number[]) =>
        times.map(time => ({ time, box: { left: 0.219, top: 0, right: 0.781, bottom: 1 }, opaqueShare: 0.5625, alphaShare: 0.5625 })));
      const square = await draw({ options: { duration: 3, width: 1080, height: 1080, name: "Square card" } });
      expect(square.media).toHaveProperty("graphic.source");
      expect(square.media).not.toHaveProperty("graphic.fullFrame");
    } finally {
      workspace.ctx.render.hashFile = origHash;
      workspace.ctx.render.probeMedia = origProbe;
    }
  });

  it("returns HTTP 507 insufficient_space when ffmpeg runs out of disk space, and serializes overlapping graphic renders", async () => {
    drawing.renderGraphic.mockRejectedValueOnce(
      new Error("ffmpeg couldn't write the graphic (exit 4294967268): Terminating thread with return code -28 (No space left on device)"),
    );
    await expect(draw({ options: { duration: 3, name: "FullDisk" } })).rejects.toMatchObject({
      status: 507,
      code: "insufficient_space",
      message: expect.stringContaining("render this graphic"),
    });

    // Two concurrent graphic renders take turns in the graphic lane rather than running Chrome+ffmpeg at the same time.
    let active = 0;
    let peakActive = 0;
    drawing.renderGraphic.mockImplementation(async () => {
      active++;
      peakActive = Math.max(peakActive, active);
      await new Promise(resolve => setTimeout(resolve, 25));
      active--;
      return { output: "", frames: 1, missingFonts: [{ family: "Missing", sample: "X" }], installedFonts: [], problems: [], elapsedMs: 1 };
    });
    drawing.graphicCoverage.mockResolvedValue([]);
    await Promise.all([
      draw({ options: { duration: 2, name: "First" } }),
      draw({ options: { duration: 2, name: "Second" } }),
    ]);
    expect(peakActive).toBe(1);
  });

  it("keeps queued and slow graphic renders running past bounded HTTP waits and collects them via jobId", async () => {
    const deferred = () => {
      let resolve!: () => void;
      const promise = new Promise<void>(r => { resolve = r; });
      return { promise, resolve };
    };
    const firstRendering = deferred();
    const firstGate = deferred();
    const secondGate = deferred();
    let callNum = 0;
    drawing.graphicCoverage.mockResolvedValue([]);
    drawing.renderGraphic.mockImplementation(async (opts: { onProgress?: (f: number) => void }) => {
      const n = ++callNum;
      if (n === 1) {
        opts.onProgress?.(0.45);
        firstRendering.resolve();
        await firstGate.promise;
        return { output: "", frames: 1, missingFonts: [{ family: "FirstFont", sample: "1" }], installedFonts: [], problems: [], elapsedMs: 12 };
      }
      opts.onProgress?.(0.75);
      await secondGate.promise;
      return { output: "", frames: 1, missingFonts: [{ family: "SecondFont", sample: "2" }], installedFonts: [], problems: [], elapsedMs: 18 };
    });

    const postForm = (name: string) => {
      const fd = new FormData();
      fd.append("options", JSON.stringify({ duration: 4, name }));
      fd.append("html", new Blob([`<p>${name}</p>`], { type: "text/html" }), "index.html");
      return fd;
    };

    const authHeaders = () => ({ Authorization: `Bearer ${accessToken(workspace.ctx)}` });

    try {
      const req1 = await workspace.app.request(`/api/projects/${project.id}/graphics?wait=0`, { method: "POST", headers: authHeaders(), body: postForm("First") });
      expect(req1.status).toBe(202);
      const pending1 = await req1.json() as { status: string; jobId: string; queuePosition: number; progress?: number };
      expect(pending1).toMatchObject({ status: "rendering", queuePosition: 0 });

      await firstRendering.promise;
      const poll1 = await workspace.app.request(`/api/projects/${project.id}/graphics/jobs/${pending1.jobId}?wait=0`, { headers: authHeaders() });
      expect(poll1.status).toBe(202);
      expect(await poll1.json()).toMatchObject({ status: "rendering", queuePosition: 0, progress: 0.45 });

      // Second render enters the queue behind the first and returns 202 queued without aborting.
      const req2 = await workspace.app.request(`/api/projects/${project.id}/graphics?wait=0`, { method: "POST", headers: authHeaders(), body: postForm("Second") });
      expect(req2.status).toBe(202);
      const pending2 = await req2.json() as { status: string; jobId: string; queuePosition: number };
      expect(pending2).toMatchObject({ status: "queued", queuePosition: 1 });

      // Cross-project isolation: another project cannot inspect this job.
      const other = workspace.ctx.repos.projects.insert(createProject("Other"));
      const wrongProject = await workspace.app.request(`/api/projects/${other.id}/graphics/jobs/${pending1.jobId}?wait=0`, { headers: authHeaders() });
      expect(wrongProject.status).toBe(404);

      // Release the first render; the waiter collects it while the second automatically advances to rendering.
      firstGate.resolve();
      const res1 = await workspace.app.request(`/api/projects/${project.id}/graphics/jobs/${pending1.jobId}?wait=5`, { headers: authHeaders() });
      expect(res1.status).toBe(200);
      expect(await res1.json()).toMatchObject({ missingFonts: [{ family: "FirstFont", sample: "1" }] });

      secondGate.resolve();
      const res2 = await workspace.app.request(`/api/projects/${project.id}/graphics/jobs/${pending2.jobId}?wait=5`, { headers: authHeaders() });
      expect(res2.status).toBe(200);
      expect(await res2.json()).toMatchObject({ missingFonts: [{ family: "SecondFont", sample: "2" }] });
      expect(callNum).toBe(2);
    } finally {
      firstGate.resolve();
      secondGate.resolve();
    }
  });

  it("does not abort a background graphic job when the HTTP wait signal aborts, and propagates validation errors", async () => {
    const deferred = () => {
      let resolve!: () => void;
      const promise = new Promise<void>(r => { resolve = r; });
      return { promise, resolve };
    };
    const gate = deferred();
    let abortedInRender = false;
    drawing.graphicCoverage.mockResolvedValue([]);
    drawing.renderGraphic.mockImplementationOnce(async (opts: { signal?: AbortSignal }) => {
      opts.signal?.addEventListener("abort", () => { abortedInRender = true; });
      await gate.promise;
      return { output: "", frames: 1, missingFonts: [{ family: "KeptFont", sample: "K" }], installedFonts: [], problems: [], elapsedMs: 9 };
    });

    const disconnect = new AbortController();
    const started = startGraphicRenderJob(
      workspace.ctx,
      project,
      { options: { duration: 3, name: "SurviveDisconnect" }, html: "<p>Hi</p>", assets: new Map() },
      null,
      () => {},
      0,
      new AbortController().signal,
    );
    const out = await started;
    expect(out.done).toBe(false);
    const jobId = out.done ? "" : out.pending.jobId;

    // A caller disconnecting while polling stops its own wait without killing the render.
    const poll = waitGraphicRenderJob(workspace.ctx, project.id, jobId, 5_000, disconnect.signal);
    disconnect.abort(new Error("client closed"));
    await expect(poll).rejects.toThrow("client closed");
    expect(abortedInRender).toBe(false);

    gate.resolve();
    const collected = await waitGraphicRenderJob(workspace.ctx, project.id, jobId, 5_000, new AbortController().signal);
    expect(collected).toMatchObject({ done: true, result: { missingFonts: [{ family: "KeptFont", sample: "K" }] } });

    // Background render errors surface cleanly with their HTTP status when collected.
    const errGate = deferred();
    drawing.renderGraphic.mockImplementationOnce(async () => {
      await errGate.promise;
      throw new Error("ffmpeg couldn't write the graphic: No space left on device");
    });
    const failedStart = await startGraphicRenderJob(
      workspace.ctx,
      project,
      { options: { duration: 3, name: "FailBg" }, html: "<p>Hi</p>", assets: new Map() },
      null,
      () => {},
      0,
      new AbortController().signal,
    );
    expect(failedStart.done).toBe(false);
    errGate.resolve();
    const failedJobId = failedStart.done ? "" : failedStart.pending.jobId;
    await expect(waitGraphicRenderJob(workspace.ctx, project.id, failedJobId, 5_000, new AbortController().signal))
      .rejects.toMatchObject({ status: 507, code: "insufficient_space" });

    // Cancelling the owning task aborts its in-flight background graphic render so stopped requests don't keep Chrome busy.
    const task = createTask(workspace.ctx, {
      projectId: project.id,
      kind: "edit",
      agent: "claude",
      instruction: "Draw a card",
      createdBy: { type: "human", id: "u1", name: "Editor" },
    });
    const startedAt = new Date().toISOString();
    const runningTask = workspace.ctx.repos.tasks.put({ ...task, state: "running", startedAt });
    let taskRenderAborted = false;
    drawing.renderGraphic.mockImplementationOnce(async (opts: { signal?: AbortSignal }) => {
      await new Promise<void>((_resolve, reject) => {
        const onAbort = () => { taskRenderAborted = true; reject(opts.signal?.reason ?? new Error("aborted")); };
        if (opts.signal?.aborted) onAbort();
        else opts.signal?.addEventListener("abort", onAbort, { once: true });
      });
      return { output: "", frames: 1, missingFonts: [], installedFonts: [], problems: [], elapsedMs: 1 };
    });
    const taskStart = await startGraphicRenderJob(
      workspace.ctx,
      project,
      { options: { duration: 3, name: "CancelWithTask" }, html: "<p>Cancel me</p>", assets: new Map(), taskId: runningTask.id },
      null,
      () => {},
      0,
      new AbortController().signal,
      { taskId: runningTask.id, startedAt },
    );
    expect(taskStart.done).toBe(false);
    cancelTask(workspace.ctx, runningTask);
    const taskJobId = taskStart.done ? "" : taskStart.pending.jobId;
    await expect(waitGraphicRenderJob(workspace.ctx, project.id, taskJobId, 5_000, new AbortController().signal))
      .rejects.toThrow(/ended while rendering graphic/i);
    expect(taskRenderAborted).toBe(true);
  });
});
