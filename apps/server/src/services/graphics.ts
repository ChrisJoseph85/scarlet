/**
 * Motion graphics: pages Scarlet draws into movies with alpha, the files an editor attaches to a message, and a
 * project's style guide.
 *
 * A graphic's page and every file it links to are kept in one folder of the project (`graphics/<id>/index.html`), so
 * any later request, by any model, can read and revise it.
 */
import { createHash, randomUUID } from "node:crypto";
import { cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  fileInDirectoryAsync,
  findChrome,
  graphicCoverage,
  graphicOver,
  readCaptureMeta,
  readMediaMeta,
  resolveMediaFileAsync,
  renderGraphic,
  renderPdfDocument,
  renderTimelineFrame,
  type GraphicCoverage,
  type GraphicImageSample,
  type GraphicLegibilitySample,
  type ScarletCaptureMeta,
  type ScarletMediaMeta,
} from "@scarlet/render";
import {
  extractGraphicSlots,
  graphicEdgeMoves,
  instantiateGraphicTemplate,
  type GraphicRenderPending,
  type GraphicRenderRequest,
  type GraphicRenderResponse,
  type SaveStyleGuideRequest,
  type StyleGuideGraphic,
  type StyleGuideRecord,
  type TaskAttachment,
  type TaskAttempt,
  type User,
} from "@scarlet/shared";
import { applyOps, newId, OpError, TimelineOp, type MediaAsset, type Project, type StyleGuide } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { now } from "../db.js";
import { badRequest, conflict, HttpError, notFound } from "../errors.js";
import { actorFor, logActivity, quote } from "./activity.js";
import { clip, humanDuration, logId } from "../logText.js";
import { errorMessage } from "../util.js";
import { assertDiskSpace, isOutOfDiskError, outOfDiskError } from "./diskSpace.js";
import { ingestMedia } from "./ingest.js";
import { safeFileName } from "./fileName.js";
import { previewPictures } from "./previewPictures.js";
import { cachedScreenTextAt, type ScreenTextSpan } from "./screenText.js";
import { relieveDiskSpaceIfLow } from "./storage.js";
import { prepareGraphicMovie } from "./graphicStorage.js";
import { resolveTimeline } from "./timeline.js";

/** An attachment is a file dropped or pasted into chat: an image, sound, clip, font, or document. */
export const MAX_ATTACHMENT_BYTES = 200 * 1024 * 1024;
/** The files a page links to that come with it in one request (large enough for 8K lossless PNG web captures). */
const MAX_ASSET_BYTES = 256 * 1024 * 1024;
const MAX_ASSETS = 64;
const SAFE_ID = /^[a-zA-Z0-9_-]+$/;

// ---------------------------------------------------------------------------
// Attachments
// ---------------------------------------------------------------------------

/** A file name kept as the editor gave it, minus anything that could leave its folder or hide it. */
export function attachmentName(name: string): string {
  const base = safeFileName(basename(name.replace(/\\/g, "/")), "_").replace(/^\.+/, "").trim().slice(0, 200);
  return base || "attachment";
}

/** Store a file the editor attached to a message under the project's folder. */
export async function saveAttachment(ctx: Ctx, projectId: string, name: string, data: AsyncIterable<Uint8Array>, mime?: string, signal?: AbortSignal): Promise<TaskAttachment> {
  const id = newId("att");
  const folder = join(ctx.paths.attachments(projectId), id);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const file = join(folder, attachmentName(name));
  let size = 0;
  try {
    async function* counted() {
      for await (const chunk of data) {
        size += chunk.byteLength;
        if (size > MAX_ATTACHMENT_BYTES) throw new HttpError(413, "attachment_too_large", `An attachment can be up to ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB. Add footage to the project as media instead.`);
        yield chunk;
      }
    }
    await writeFile(file, counted(), { flag: "wx", mode: 0o600, signal });
  } catch (error) {
    await rm(folder, { recursive: true, force: true });
    throw error;
  }
  return { id, name: basename(file), size, ...(mime && mime !== "application/octet-stream" && { mime: mime.slice(0, 200) }) };
}

/** An attachment of this project and where it is, or null. */
export async function findAttachment(ctx: Ctx, projectId: string, id: string): Promise<{ attachment: TaskAttachment; path: string } | null> {
  if (!SAFE_ID.test(id)) return null;
  const folder = join(ctx.paths.attachments(projectId), id);
  const names = await readdir(folder).catch(() => [] as string[]);
  const name = names.find(n => !n.startsWith("."));
  if (!name) return null;
  const path = join(folder, name);
  const info = await stat(path).catch(() => null);
  if (!info?.isFile()) return null;
  return { attachment: { id, name, size: info.size, ...(mimeFor(name) && { mime: mimeFor(name) }) }, path };
}

/** The attachments a request names, as they are stored: each must be a file attached in this project. */
export async function checkAttachments(ctx: Ctx, projectId: string, attachments: TaskAttachment[] | undefined): Promise<TaskAttachment[] | undefined> {
  if (!attachments?.length) return undefined;
  const found = await Promise.all(attachments.map(a => findAttachment(ctx, projectId, a.id)));
  const missing = attachments.filter((_, i) => !found[i]);
  if (missing.length) throw badRequest("unknown_attachment", `${missing.map(a => quote(a.name)).join(", ")} ${missing.length === 1 ? "isn't a file" : "aren't files"} attached in this project. Attach ${missing.length === 1 ? "it" : "them"} again.`);
  return found.map((f, i) => ({ ...f!.attachment, ...(attachments[i]!.mime && { mime: attachments[i]!.mime }) }));
}

const MIME: Record<string, string> = {
  ".pdf": "application/pdf", ".txt": "text/plain", ".md": "text/markdown", ".html": "text/html", ".htm": "text/html", ".css": "text/css",
  ".json": "application/json", ".yaml": "text/yaml", ".yml": "text/yaml", ".toml": "text/plain", ".xml": "text/xml", ".csv": "text/csv",
  ".srt": "text/plain", ".vtt": "text/vtt", ".ass": "text/plain", ".ssa": "text/plain", ".lrc": "text/plain",
  ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp",
  ".gif": "image/gif", ".heic": "image/heic", ".heif": "image/heif", ".avif": "image/avif", ".bmp": "image/bmp",
  ".tif": "image/tiff", ".tiff": "image/tiff", ".ico": "image/x-icon",
  ".ttf": "font/ttf", ".otf": "font/otf", ".woff": "font/woff", ".woff2": "font/woff2",
  ".wav": "audio/wav", ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".aac": "audio/aac", ".ogg": "audio/ogg", ".oga": "audio/ogg",
  ".flac": "audio/flac", ".aif": "audio/aiff", ".aiff": "audio/aiff", ".opus": "audio/opus", ".caf": "audio/x-caf", ".wma": "audio/x-ms-wma", ".weba": "audio/webm",
  ".mp4": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm", ".mkv": "video/x-matroska", ".m4v": "video/x-m4v",
  ".avi": "video/x-msvideo", ".mts": "video/mp2t", ".mxf": "application/mxf",
  ".cube": "text/plain", ".3dl": "text/plain",
};
export const mimeFor = (name: string): string | undefined => MIME[extname(name).toLowerCase()];

// ---------------------------------------------------------------------------
// Style guide
// ---------------------------------------------------------------------------

/** Save the project's one style guide, replacing any before it. A file is copied out of its attachment, so it outlives it. */
export async function saveStyleGuide(ctx: Ctx, projectId: string, body: SaveStyleGuideRequest, user: User | null): Promise<StyleGuide> {
  const folder = ctx.paths.styleGuides(projectId);
  let file: string | undefined;
  if (body.attachmentId) {
    const found = await findAttachment(ctx, projectId, body.attachmentId);
    if (!found) throw badRequest("unknown_attachment", "That attachment isn't in this project. Ask the editor to attach the guide again.");
    const staging = `${folder}.${randomUUID()}`;
    try {
      await mkdir(staging, { recursive: true, mode: 0o700 });
      await cp(found.path, join(staging, found.attachment.name));
      await swapInFolder(staging, folder, line => ctx.log(`[graphics] style guide of ${logId(projectId)}: ${line}`));
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
    file = relative(ctx.paths.project(projectId), join(folder, found.attachment.name)).split(sep).join("/");
  } else await rm(folder, { recursive: true, force: true });
  const guide: StyleGuide = { name: body.name, ...(body.text?.trim() && { text: body.text }), ...(file && { file }), savedAt: now() };
  ctx.repos.projects.saveStyleGuide(projectId, guide);
  const project = ctx.repos.projects.get(projectId);
  if (project) ctx.bus.publish({ type: "project.updated", projectId, project });
  logActivity(ctx, { projectId, actor: actorFor(user), type: "project.style_guide", summary: `The style guide is now ${quote(guide.name)}`, data: { name: guide.name } });
  return guide;
}

export async function removeStyleGuide(ctx: Ctx, projectId: string, user: User | null) {
  await rm(ctx.paths.styleGuides(projectId), { recursive: true, force: true });
  ctx.repos.projects.saveStyleGuide(projectId, undefined);
  const project = ctx.repos.projects.get(projectId);
  if (project) ctx.bus.publish({ type: "project.updated", projectId, project });
  logActivity(ctx, { projectId, actor: actorFor(user), type: "project.style_guide", summary: "The style guide was removed" });
}

/**
 * Put a folder made beside `folder` in its place. The folder there before is moved aside first and put back if the new
 * one can't go in, so `folder` is never left missing while the database points at it. The one aside is then removed.
 */
export async function swapInFolder(staging: string, folder: string, log?: (line: string) => void) {
  const aside = `${folder}.old-${randomUUID()}`;
  const hadOld = await rename(folder, aside).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return false;
    throw error;
  });
  try {
    await rename(staging, folder);
  } catch (error) {
    log?.(`the new ${basename(folder)} folder couldn’t go in${hadOld ? ", the old one is put back" : ""}: ${clip(errorMessage(error))}`);
    if (hadOld) {
      await rename(aside, folder).catch((undo: unknown) => {
        // The database points at a folder that is now missing: the old one is kept aside, not removed.
        log?.(`the old ${basename(folder)} folder couldn’t be put back and is left at ${basename(aside)}: ${clip(errorMessage(undo))}`);
      });
    }
    throw error;
  }
  if (hadOld) await rm(aside, { recursive: true, force: true }).catch(() => undefined);
}

/** Where the guide's file is, when it is a file. */
export function styleGuidePath(ctx: Ctx, projectId: string, guide: StyleGuide | undefined): string | undefined {
  if (!guide?.file) return undefined;
  const path = resolve(ctx.paths.project(projectId), guide.file);
  return inside(ctx.paths.project(projectId), path) ? path : undefined;
}

// ---------------------------------------------------------------------------
// Pages and the files they link to
// ---------------------------------------------------------------------------

function inside(root: string, path: string) {
  const rel = relative(root, path);
  return !!rel && !rel.startsWith("..") && !isAbsolute(rel);
}

/** A relative path a page links to, checked so it stays in the page's folder. */
export function assetPath(name: string): string {
  const parts = name.replace(/\\/g, "/").split("/").filter(p => p && p !== ".");
  if (!parts.length || parts.some(p => p === ".." || p.startsWith(".") || /[\u0000-\u001f:]/.test(p)) || name.startsWith("/")) {
    throw badRequest("bad_asset", `${quote(name)} isn't a path inside the graphic's folder. Link files by a path relative to the page.`);
  }
  if (parts.join("/") === "index.html") throw badRequest("bad_asset", "index.html is the page itself.");
  return parts.join("/");
}

/** A link in a page: a quoted attribute or `url()` up to its closing quote (spaces and all), or an unquoted one. */
const LINKS = /(\b(?:src|href)\s*=\s*|url\(\s*)(?:"([^"]*)"|'([^']*)'|([^"')\s>]+))/gi;

/** The files a link can mean, when it names one by absolute path or file URL. A file URL is decoded by its parser. */
function linkedFiles(link: string): string[] {
  try {
    if (/^file:/i.test(link)) return [resolve(fileURLToPath(link))];
  } catch { return []; }
  if (!isAbsolute(link) || link.startsWith("//")) return [];
  // The page reads a plain path as a URL, so `%20` is a space. A path with a literal `%` (`100%.png`) is the file as written.
  try { return [resolve(decodeURIComponent(link)), resolve(link)]; } catch { return [resolve(link)]; }
}

/**
 * Bring the files of this library that a page links to by absolute path or file URL (an attachment, a style guide's
 * font, another graphic's picture) into its folder, and link them there. A graphic keeps working when the attachment
 * or the project it came from is gone.
 */
export async function adoptLinkedFiles(html: string, folder: string, roots: string[], copies = new Map<string, string>()): Promise<string> {
  for (const match of html.matchAll(LINKS)) {
    const link = (match[2] ?? match[3] ?? match[4] ?? "").trim();
    if (!link || copies.has(link)) continue;
    let verified: string | undefined;
    // Only a path inside one of the folders is looked up: on Windows, asking about a file on a server signs in to it.
    for (const file of linkedFiles(link)) for (const root of roots) {
      if (!verified && inside(root, file)) verified = await fileInDirectoryAsync(root, relative(root, file));
    }
    if (!verified) continue;
    const name = `${createHash("sha256").update(verified).digest("hex").slice(0, 8)}-${basename(verified)}`;
    await mkdir(join(folder, "linked"), { recursive: true });
    await cp(verified, join(folder, "linked", name));
    copies.set(link, `linked/${encodeURIComponent(name)}`);
  }
  if (!copies.size) return html;
  return html.replace(LINKS, (all, lead: string, double?: string, single?: string, bare?: string) => {
    const copy = copies.get((double ?? single ?? bare ?? "").trim());
    if (!copy) return all;
    return lead + (double !== undefined ? `"${copy}"` : single !== undefined ? `'${copy}'` : copy);
  });
}

/** Copy a folder's files, except its page, into another. */
async function copyFiles(from: string, to: string) {
  const entries = await readdir(from, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.name === "index.html" || entry.name === "template.html" || entry.name.startsWith(".") || entry.name.startsWith("preview-")) continue;
    await cp(join(from, entry.name), join(to, entry.name), { recursive: true });
  }
}

async function writeAssets(folder: string, assets: Map<string, Buffer>) {
  if (assets.size > MAX_ASSETS) throw badRequest("too_many_assets", `A graphic can bring up to ${MAX_ASSETS} files.`);
  let total = 0;
  for (const [name, data] of assets) {
    total += data.length;
    if (total > MAX_ASSET_BYTES) throw new HttpError(413, "assets_too_large", "The graphic's files are too large together.");
    const path = join(folder, assetPath(name));
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, data);
  }
}

// ---------------------------------------------------------------------------
// Rendering a graphic
// ---------------------------------------------------------------------------

const chrome = (ctx: Ctx) => findChrome(undefined, ctx.options.env ?? process.env);

/** A graphic Scarlet drew in this project, and its page. */
export function graphicMedia(ctx: Ctx, projectId: string, mediaId: string): { media: MediaAsset; page: string } {
  const media = ctx.repos.projects.getMedia(mediaId);
  if (!media || media.projectId !== projectId) throw notFound(`media ${mediaId}`);
  if (!media.graphic) throw badRequest("not_a_drawn_graphic", `${quote(media.name)} wasn't drawn by Scarlet from a page, so it has none to revise.`);
  const page = resolve(ctx.paths.project(projectId), media.graphic.source);
  if (!inside(ctx.paths.project(projectId), page)) throw notFound("graphic page");
  return { media, page };
}

function defaultCheckTimes(duration: number, fps: number, extra: number[] = []) {
  const times = [0.15, 0.5, 0.85].map(f => duration * f).concat(extra);
  const frames = new Set(times.map(t => Math.round(t * fps)));
  return [...frames].sort((a, b) => a - b).map(n => n / fps);
}

/** Compare each end with the nearby settled beat, since a different beat may fill much more of the frame. */
function overlayFadesAt(edge: GraphicCoverage | undefined, settled: GraphicCoverage | undefined, samples: GraphicCoverage[]) {
  if (!edge) return false;
  const others = samples.filter(c => Math.abs(c.time - edge.time) > 1e-3);
  if (!edge.box) return others.some(c => c.box !== null);
  const ref = settled ?? others.sort((a, b) => Math.abs(a.time - edge.time) - Math.abs(b.time - edge.time))[0];
  if (!ref) return false;
  // A translucent backdrop can fade independently while a solid card stays on screen throughout.
  const solid = ref.opaqueShare ?? 0;
  if (solid >= 0.005) return (edge.opaqueShare ?? 0) < solid * 0.45;
  const visible = (c: GraphicCoverage) =>
    c.alphaShare ?? c.opaqueShare ?? (c.box ? (c.box.right - c.box.left) * (c.box.bottom - c.box.top) : 0);
  const level = visible(ref);
  return level > 0.002 && visible(edge) < level * 0.55;
}

/** A long hold can put all three regular samples after the entrance and before the return.
 * Check the moving picture too, and report edges that miss the move without retiming the edit. */
function checkGraphicTiming(start: number, duration: number, fps: number, { entry, exit }: ReturnType<typeof graphicEdgeMoves>, notices: string[]) {
  const end = start + duration;
  const frame = 1 / fps;
  if (entry && start > entry.start + frame) {
    notices.push(`The graphic starts at ${start.toFixed(3)} s. The camera starts moving at ${entry.start.toFixed(3)} s and settles at ${entry.end.toFixed(3)} s. Check the entrance over the move.`);
  }
  if (exit && end < exit.end - frame) {
    notices.push(`The graphic ends at ${end.toFixed(3)} s. The camera moves from ${exit.start.toFixed(3)} to ${exit.end.toFixed(3)} s. Check the exit over the move.`);
  }
  const times: number[] = [];
  for (const move of [entry, exit]) {
    if (!move) continue;
    const from = Math.max(start, move.start), to = Math.min(end, move.end);
    if (to - from > frame) times.push((from + to) / 2 - start);
  }
  return times;
}

export interface GraphicInput {
  /** The run that asked for it. */
  taskId?: string;
  options: GraphicRenderRequest;
  html?: string;
  assets: Map<string, Buffer>;
}

/** Minimum free space required on the library drive before launching Chrome + ProRes graphic encoding. */
const GRAPHIC_MIN_FREE_BYTES = 256 * 1024 * 1024;

/**
 * Serialize heavy motion-graphic renders per engine: each render spins up headless Chrome tabs and a ProRes 4444
 * ffmpeg encode, so running several at once saturates CPU, blocks the event loop, and multiplies peak temp disk usage.
 */
export class GraphicLane {
  private active = false;
  private readonly waiting: Array<{ token?: symbol; start(): void }> = [];

  /** 1-based queue position for a waiting token, or 0 if active/not queued. */
  queuePosition(token: symbol): number {
    const idx = this.waiting.findIndex(entry => entry.token === token);
    return idx >= 0 ? idx + 1 : 0;
  }

  async run<T>(signal: AbortSignal, job: () => Promise<T>, opts?: { token?: symbol; onStart?: () => void }): Promise<T> {
    if (this.active) {
      signal.throwIfAborted();
      await new Promise<void>((resolve, reject) => {
        const entry = {
          token: opts?.token,
          start: () => {
            signal.removeEventListener("abort", cancel);
            resolve();
          },
        };
        const cancel = () => {
          const idx = this.waiting.indexOf(entry);
          if (idx >= 0) this.waiting.splice(idx, 1);
          reject(signal.reason);
        };
        signal.addEventListener("abort", cancel, { once: true });
        this.waiting.push(entry);
      });
    } else {
      this.active = true;
    }
    try {
      signal.throwIfAborted();
      opts?.onStart?.();
      return await job();
    } finally {
      const next = this.waiting.shift();
      if (next) next.start();
      else this.active = false;
    }
  }
}

const graphicLanes = new WeakMap<Ctx, GraphicLane>();
function graphicLane(ctx: Ctx): GraphicLane {
  let lane = graphicLanes.get(ctx);
  if (!lane) {
    lane = new GraphicLane();
    graphicLanes.set(ctx, lane);
  }
  return lane;
}

/** Resolve a saved library style guide and one of its HTML graphics by id or case-insensitive name. */
function resolveStyleGuideHtmlGraphic(
  ctx: Ctx,
  styleGuideRef: string,
  graphicRef: string,
): { guide: StyleGuideRecord; graphic: StyleGuideGraphic } {
  const trimmedGuide = styleGuideRef.trim();
  const slug = trimmedGuide.replace(/^@+/, "");
  const guide = ctx.repos.styleGuides.get(trimmedGuide)
    ?? ctx.repos.styleGuides.select("LOWER(name) = LOWER(?)", [slug])[0];
  if (!guide) throw notFound(`style guide ${quote(styleGuideRef)}`);
  const trimmedGraphic = graphicRef.trim();
  const graphic = guide.graphics.find(g => g.id === trimmedGraphic)
    ?? guide.graphics.find(g => g.name.toLowerCase() === trimmedGraphic.toLowerCase());
  if (!graphic) {
    const known = guide.graphics.map(g => `${g.id} ("${g.name}")`).join(", ");
    throw notFound(`graphic ${quote(graphicRef)} in @${guide.name}${known ? ` (available: ${known})` : ""}`);
  }
  if (!graphic.html?.trim()) {
    throw badRequest(
      "asset_graphic",
      `"${graphic.name}" in @${guide.name} is a file asset, not an HTML graphic template. Import it with style_guide_media_import(styleGuideId="${guide.id}", graphicId="${graphic.id}").`,
    );
  }
  return { guide, graphic };
}

/** Deterministic content hash of a graphic's resolved page, adopted/uploaded assets, dimensions, fps, and duration. */
async function computeGraphicRenderHash(
  folder: string,
  html: string,
  params: { width: number; height: number; scale: number; fps: number; duration: number; outputScale: number; sourcePictures: string[] },
): Promise<string> {
  const hash = createHash("sha256");
  // Earlier renders can have lost brief moments of transparency between opacity samples.
  hash.update("scarlet-graphic-v7\0");
  hash.update(JSON.stringify(params));
  hash.update("\0");
  hash.update(html);
  const files = (await listFiles(folder)).filter(f => f !== "index.html").sort();
  for (const rel of files) {
    hash.update("\0file:");
    hash.update(rel);
    hash.update("\0");
    hash.update(await readFile(join(folder, rel)));
  }
  return hash.digest("hex");
}

const CAPTURE_SLOT_RE = /^(?:image|picture|screenshot|capture|photo|still)(\d*)$/i;

/** Keep the source pictures separate from logos, icons and textures in the same design. */
function captureFields(fields: NonNullable<GraphicRenderRequest["fields"]>, applied: string[], notices: string[]) {
  const slots = new Set(applied);
  const pictures: string[] = [];
  for (const key of slots) {
    const suffix = CAPTURE_SLOT_RE.exec(key)?.[1];
    const value = fields[key];
    if (suffix === undefined || typeof value !== "string" || !value) continue;
    pictures.push(value);
    // The credit may already be in the picture. Report disabled treatments without inventing attribution.
    const source = "source" + suffix, highlight = "highlight" + suffix;
    if (slots.has(source) && slots.has(highlight) && !String(fields[source]).trim() && !String(fields[highlight]).trim()) {
      notices.push(`The ${key} field has both its source label and highlights turned off. Check attribution and any passage being read against the saved design.`);
    }
  }
  return pictures;
}

/** Capture-slot paths written directly into a custom or adapted template page (e.g. `<a hidden id="f-image" href="866.png">`). */
function htmlCaptureSlots(html: string): string[] {
  const out: string[] = [];
  for (const tag of html.matchAll(/<a\b[^>]*>/gi)) {
    const s = tag[0];
    const id = /\bid\s*=\s*(?:"f-([^"]+)"|'f-([^']+)'|f-([^\s>]+))/i.exec(s);
    const slot = id?.[1] ?? id?.[2] ?? id?.[3];
    if (!slot || !CAPTURE_SLOT_RE.test(slot)) continue;
    const href = /\bhref\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i.exec(s);
    const value = (href?.[1] ?? href?.[2] ?? href?.[3] ?? "").trim();
    if (value && !value.includes("{{")) out.push(value);
  }
  return out;
}

/**
 * A picture's path as one spelling, whether a page names it ("./Screenshot 1.png", a linked copy's
 * "Caf%C3%A9.png") or Chrome reports the address it loaded ("/…/Screenshot%201.png"): each part decoded, without "." parts.
 */
function picturePath(path: string): string {
  return path.split("/").filter(part => part && part !== ".")
    .map(part => { try { return decodeURIComponent(part); } catch { return part; } }).join("/").normalize("NFC");
}

type SourcePictureCheck =
  | { mode: "paths"; paths: string[] }
  | { mode: "custom"; paths: string[]; pageWidth: number; pageHeight: number };

/** Check the capture at its placed size. A high-DPI render can draw the design larger still, but a
 * crop must supply at least one pixel per layout pixel (or output pixel for a smaller project). */
function checkSourcePictures(check: SourcePictureCheck, outputScale: number, samples: GraphicImageSample[]) {
  const minimum = Math.min(1, outputScale);
  const wanted = check.paths.map(picturePath);
  const short = samples.map(s => ({ ...s, path: picturePath(s.path) })).filter(s => {
    const matched = wanted.some(path => s.path.endsWith("/" + path));
    if (check.mode === "paths") {
      if (!matched) return false;
    } else if (!matched) {
      // On custom pages with no saved-design field metadata, skip tiny icons/badges and faint decorative overlays.
      if ((s.opacity ?? 1) < 0.2) return false;
      if (s.width < check.pageWidth * 0.1 && s.height < check.pageHeight * 0.1) return false;
    }
    return Math.round(s.width * minimum) > Math.round(s.sourceWidth)
      || Math.round(s.height * minimum) > Math.round(s.sourceHeight);
  });
  if (!short.length) return;
  const sizes = short.slice(0, 6).map(s =>
    `${basename(s.path)} has ${Math.round(s.sourceWidth)}×${Math.round(s.sourceHeight)} source pixels in view for ${Math.round(s.width * outputScale)}×${Math.round(s.height * outputScale)} video pixels`);
  throw badRequest("graphic_capture_too_small", `${sizes.join(". ")}. Use the original image, save a full-resolution frame with media_frame (with path) or { mediaId, t, area }, or recapture the page at high resolution with web_capture. Otherwise show a wider crop or use a smaller layout. Enlarging the file won't restore detail.`);
}

/**
 * What a drawn page shows over the footage. A highlight nobody can see is refused: no editor chooses it. How a graphic
 * sits on the footage (text with nothing behind it, a thin strip of a page, a box of words, a dark card with no edge) is
 * taste, so each is reported for the model to weigh against the editor's skills and style (`docs/AI-AGENTS.md` rule 5;
 * these were refusals from 2026-12-05 to 12-06).
 */
export function checkGraphicLegibility(sample: GraphicLegibilitySample, opts: { isCustom: boolean; report: (key: string, message: string) => void }) {
  const { report } = opts;
  if (sample.invisibleHighlights.length) {
    const multiplyDark = sample.invisibleHighlights.some(h => h.reason === "multiply-on-dark");
    throw badRequest("graphic_invisible_highlight", multiplyDark
      ? `A highlight uses multiply/darken blending over a dark surface, which makes the highlight bar invisible. Use a dark-surface highlight mode (such as screen or normal blending, ink="dark" or "underline" in a saved design, or a light-mode capture) so the highlight shows.`
      : "A highlight has too little contrast against its background to be seen. Use a brighter colour or a blend mode that shows on that surface.");
  }
  const decide = "Whether that suits this video is the editor's skills' and style's call: render it again if they ask for otherwise.";
  if (sample.unbackedText.length) {
    const labels = sample.unbackedText.slice(0, 3).map(t => quote(t.text)).join(", ");
    report("unbacked-text", `Text (${labels}) sits straight on the footage with nothing behind it. ${decide}`);
  }
  if (sample.unbackedImageStrips.length) {
    const first = sample.unbackedImageStrips[0]!;
    const name = basename(picturePath(first.path)) || "the screenshot";
    report("unbacked-crops", `${first.count} cropped strips of ${name} sit apart over the footage, with the footage showing between them. ${decide}`);
  }
  if (sample.skinnyImageCrops?.length) {
    const first = sample.skinnyImageCrops[0]!;
    const name = basename(picturePath(first.path)) || "the screenshot";
    report("skinny-crop", `${name} shows as a thin strip (${first.width}×${first.height} px, ${first.aspect}:1) of a much taller page. ${decide}`);
  }
  if (!opts.isCustom) return;
  const plain = sample.plainTextCards?.[0];
  const arrows = sample.bareArrowTextCards?.slice(0, 3).map(t => quote(t.text)).join(", ");
  if (arrows || plain?.reason === "arrow-box") {
    report("plain-card", `${arrows || quote(plain!.text.slice(0, 80))} is text with arrow characters and no chart or picture. ${decide}`);
  } else if (plain) {
    const what = plain.reason === "quote-box" ? "typed-out quoted words in a box, not a picture of the post or page" : "a box of text with no picture or drawing in it";
    report("plain-card", `${quote(plain.text.slice(0, 80))} is ${what}. ${decide}`);
  }
  if (sample.flatDarkCards?.length) {
    const labels = sample.flatDarkCards.slice(0, 3).map(t => quote(t.text)).join(", ");
    report("flat-dark-card", `The dark card (${labels}) has no edge, shadow, blur or fade setting it apart from the footage, so it can merge into dark footage. ${decide}`);
  }
}

interface ScreenshotAssetMeta {
  capture?: ScarletCaptureMeta;
  media?: ScarletMediaMeta;
  ocrSpans?: ScreenTextSpan[];
}

interface ExactReadabilityFinding {
  tooSmall: boolean;
  renderedBodyPx: number;
  renderedHeadPx: number;
  drawnW: number;
  drawnH: number;
  sourceKind: "web_capture" | "screen_recording";
  cssWidth?: number;
}

interface TrackedScreenshot {
  path: string;
  peakArea: number;
  exact?: ExactReadabilityFinding;
  canvasFlag?: NonNullable<GraphicLegibilitySample["smallTextImages"]>[number];
}

function weightedMedian(items: ReadonlyArray<{ value: number; weight: number }>): number {
  if (!items.length) return 0;
  const sorted = [...items].sort((a, b) => a.value - b.value);
  const total = sorted.reduce((sum, x) => sum + x.weight, 0);
  let acc = 0;
  for (const x of sorted) {
    acc += x.weight;
    if (acc >= total / 2) return x.value;
  }
  return sorted[sorted.length - 1]!.value;
}

/** Pre-load embedded PNG metadata (`web_capture` typography and `media_frame` provenance + cached OCR) for assets in `folder`. */
async function loadScreenshotAssetMeta(
  ctx: Ctx,
  project: Project,
  folder: string,
): Promise<Map<string, ScreenshotAssetMeta>> {
  const out = new Map<string, ScreenshotAssetMeta>();
  const mediaById = new Map(ctx.repos.projects.listMedia(project.id).map(m => [m.id, m]));
  const ocrCache = new Map<string, ScreenTextSpan[] | undefined>();

  async function walk(dir: string, depth: number) {
    if (depth > 3) return;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile() || !/\.png$/i.test(entry.name)) continue;
      const bytes = await readFile(full).catch(() => null);
      if (!bytes) continue;
      const capture = readCaptureMeta(bytes);
      const media = readMediaMeta(bytes);
      if (!capture && !media) continue;
      let ocrSpans: ScreenTextSpan[] | undefined;
      if (media) {
        const key = `${media.mediaId}@${Math.round(media.t * 2)}`;
        if (ocrCache.has(key)) {
          ocrSpans = ocrCache.get(key);
        } else {
          const asset = mediaById.get(media.mediaId);
          ocrSpans = asset ? await cachedScreenTextAt(ctx, project.id, asset, media.t) : undefined;
          ocrCache.set(key, ocrSpans);
        }
      }
      const rel = picturePath(relative(folder, full).split(sep).join("/"));
      out.set(rel, { ...(capture && { capture }), ...(media && { media }), ...(ocrSpans && { ocrSpans }) });
    }
  }

  await walk(folder, 0);
  return out;
}

function findAssetMeta(metaMap: Map<string, ScreenshotAssetMeta>, normalizedPath: string): ScreenshotAssetMeta | undefined {
  const direct = metaMap.get(normalizedPath);
  if (direct) return direct;
  for (const [key, value] of metaMap) {
    if (normalizedPath.endsWith("/" + key)) return value;
  }
  return undefined;
}

function screenshotCropKey(normalizedPath: string, l = 0, t = 0, r = 1, b = 1): string {
  const q = (v: number) => Math.round(Math.max(0, Math.min(1, v)) * 20);
  return `${normalizedPath}|${q(l)},${q(t)},${q(r)},${q(b)}`;
}

function evaluateWebCaptureSample(
  meta: ScarletCaptureMeta,
  s: GraphicImageSample,
  pageHeight: number,
): ExactReadabilityFinding | undefined {
  const scaleTo1080 = 1080 / Math.max(1, pageHeight);
  const srcCssW = s.sourceWidth / meta.scale;
  if (!(srcCssW > 0)) return undefined;
  const drawnW = Math.round(s.width * scaleTo1080);
  const drawnH = Math.round(s.height * scaleTo1080);
  const cssTo1080 = (s.width * scaleTo1080) / srcCssW;
  const l = s.sourceLeft ?? 0, t = s.sourceTop ?? 0, r = s.sourceRight ?? 1, b = s.sourceBottom ?? 1;

  let bodyCssPx: number | undefined;
  let headCssPx: number | undefined;
  if (meta.blocks?.length) {
    const visible = meta.blocks.filter(blk => {
      const cx = (blk.l + blk.r) / 2, cy = (blk.t + blk.b) / 2;
      if (cx >= l && cx <= r && cy >= t && cy <= b) return true;
      const ow = Math.min(blk.r, r) - Math.max(blk.l, l);
      const oh = Math.min(blk.b, b) - Math.max(blk.t, t);
      const area = (blk.r - blk.l) * (blk.b - blk.t);
      return ow > 0 && oh > 0 && area > 0 && (ow * oh) / area >= 0.35;
    });
    const totalChars = visible.reduce((sum, blk) => sum + blk.chars, 0);
    if (totalChars < 50) return undefined;
    const bodyBlocks = visible.filter(blk => !blk.heading);
    const bodyPool = bodyBlocks.length ? bodyBlocks : visible;
    bodyCssPx = weightedMedian(bodyPool.map(blk => ({ value: blk.fs, weight: blk.chars })));
    headCssPx = Math.max(...visible.map(blk => blk.fs));
  } else {
    bodyCssPx = meta.bodyFontPx ?? meta.headingFontPx;
    headCssPx = meta.headingFontPx ?? meta.bodyFontPx;
    if (!bodyCssPx) return undefined;
  }

  const renderedBodyPx = Math.round(bodyCssPx * cssTo1080 * 10) / 10;
  const renderedHeadPx = Math.round((headCssPx ?? bodyCssPx) * cssTo1080 * 10) / 10;
  const tooSmall = renderedBodyPx < 16 || (renderedBodyPx < 18 && renderedHeadPx < 30);
  return { tooSmall, renderedBodyPx, renderedHeadPx, drawnW, drawnH, sourceKind: "web_capture", cssWidth: meta.cssWidth };
}

function evaluateMediaOcrSample(
  media: ScarletMediaMeta,
  ocrSpans: ScreenTextSpan[],
  s: GraphicImageSample,
  pageHeight: number,
): ExactReadabilityFinding | undefined {
  const [ax0, ay0, ax1, ay1] = media.area ?? [0, 0, 1, 1];
  const fx0 = ax0 + (s.sourceLeft ?? 0) * (ax1 - ax0);
  const fy0 = ay0 + (s.sourceTop ?? 0) * (ay1 - ay0);
  const fx1 = ax0 + (s.sourceRight ?? 1) * (ax1 - ax0);
  const fy1 = ay0 + (s.sourceBottom ?? 1) * (ay1 - ay0);
  const spanY = fy1 - fy0;
  if (!(spanY > 0.01)) return undefined;

  const visible = ocrSpans.filter(sp => {
    const cx = (sp.box[0] + sp.box[2]) / 2;
    const cy = (sp.box[1] + sp.box[3]) / 2;
    return cx >= fx0 && cx <= fx1 && cy >= fy0 && cy <= fy1;
  });
  const totalChars = visible.reduce((sum, sp) => sum + sp.text.trim().length, 0);
  if (visible.length < 3 || totalChars < 60) return undefined;

  const scaleTo1080 = 1080 / Math.max(1, pageHeight);
  const drawnW = Math.round(s.width * scaleTo1080);
  const drawnH = Math.round(s.height * scaleTo1080);
  const heights = visible.map(sp => ({
    value: ((sp.box[3] - sp.box[1]) / spanY) * s.height * scaleTo1080,
    weight: Math.max(1, sp.text.trim().length),
  }));
  const medianOcrPx = weightedMedian(heights);
  const maxOcrPx = Math.max(...heights.map(h => h.value));
  // PaddleOCR unclipped line boxes are ~1.4× the underlying CSS font size; 19.5px box ≈ 14px body text.
  const tooSmall = medianOcrPx < 16.5 || (medianOcrPx < 19.5 && maxOcrPx < 32);
  return {
    tooSmall,
    renderedBodyPx: Math.round(medianOcrPx * 0.7),
    renderedHeadPx: Math.round(maxOcrPx * 0.7),
    drawnW,
    drawnH,
    sourceKind: "screen_recording",
  };
}

const SCREENSHOT_SUGGESTION = "If the words matter, crop to the key passage or show it full-screen (Read a page). For a live page, try web_capture at 480–560 CSS px wide with scale omitted for 4× sharpness.";

/**
 * Track rendered screenshot text sizes across a graphic's settled frames so brief entrance animations
 * (e.g. scaling up from 0.7 to 1.0) never false-positive, and report non-blocking readability warnings
 * when screenshot text measures small at 1080p so the active skill or model can decide how to frame it.
 */
function createScreenshotReadabilityTracker(
  metaMap: Map<string, ScreenshotAssetMeta>,
  pageWidth: number,
  pageHeight: number,
) {
  const entries = new Map<string, TrackedScreenshot>();

  const getOrCreate = (key: string, normalizedPath: string): TrackedScreenshot => {
    let entry = entries.get(key);
    if (!entry) {
      entry = { path: normalizedPath, peakArea: 0 };
      entries.set(key, entry);
    }
    return entry;
  };

  return {
    observeImages(samples: GraphicImageSample[]) {
      for (const s of samples) {
        if ((s.opacity ?? 1) < 0.85) continue;
        if (s.width < pageWidth * 0.18 || s.height < pageHeight * 0.10) continue;
        const normalized = picturePath(s.path);
        const key = screenshotCropKey(normalized, s.sourceLeft, s.sourceTop, s.sourceRight, s.sourceBottom);
        const entry = getOrCreate(key, normalized);
        const area = s.width * s.height;
        if (area > entry.peakArea * 1.05) {
          entry.peakArea = area;
          entry.canvasFlag = undefined;
        } else if (area > entry.peakArea) {
          entry.peakArea = area;
        }
        const meta = findAssetMeta(metaMap, normalized);
        if (!meta) continue;
        const exact = meta.capture
          ? evaluateWebCaptureSample(meta.capture, s, pageHeight)
          : (meta.media && meta.ocrSpans?.length ? evaluateMediaOcrSample(meta.media, meta.ocrSpans, s, pageHeight) : undefined);
        if (exact && (!entry.exact || exact.renderedBodyPx > entry.exact.renderedBodyPx)) {
          entry.exact = exact;
        }
      }
    },
    observeLegibility(sample: GraphicLegibilitySample) {
      for (const st of sample.smallTextImages ?? []) {
        const normalized = picturePath(st.path);
        const key = screenshotCropKey(normalized, st.sourceLeft, st.sourceTop, st.sourceRight, st.sourceBottom);
        const entry = getOrCreate(key, normalized);
        const area = st.width * st.height;
        if (entry.peakArea === 0 || area >= entry.peakArea * 0.92) {
          entry.peakArea = Math.max(entry.peakArea, area);
          entry.canvasFlag = st;
        }
      }
    },
    warnings(): string[] {
      const out: string[] = [];
      const scaleTo1080 = 1080 / Math.max(1, pageHeight);
      for (const entry of entries.values()) {
        const name = basename(entry.path) || "the screenshot";
        if (entry.exact?.tooSmall) {
          const { renderedBodyPx, renderedHeadPx, drawnW, drawnH, sourceKind, cssWidth } = entry.exact;
          const headPart = renderedHeadPx > renderedBodyPx + 2 ? ` / ~${Math.round(renderedHeadPx)}px headline` : "";
          const origin = sourceKind === "web_capture"
            ? (cssWidth ? ` (captured at ${cssWidth}px CSS width)` : "")
            : " from the screen recording";
          const suggestion = sourceKind === "web_capture"
            ? "If viewers are meant to read it, consider recapturing with web_capture at a narrower width (480–560 CSS px, or 400–480 if the site uses small type, leaving scale omitted for 4× sharpness), cropping tighter onto the quoted passage, or showing it full-screen (Read a page)."
            : SCREENSHOT_SUGGESTION;
          out.push(
            `${name}${origin} renders with small text (~${Math.round(renderedBodyPx)}px body${headPart} at 1080p) inside a ${drawnW}×${drawnH} px box. This is likely too small to read during playback. ${suggestion}`,
          );
          continue;
        }
        if (entry.canvasFlag) {
          const cf = entry.canvasFlag;
          const drawnW = Math.round(cf.width * scaleTo1080);
          const drawnH = Math.round(cf.height * scaleTo1080);
          // Font metadata measures type size, but the rendered lines also reveal tight spacing.
          if (cf.lineSpacingPx !== undefined) {
            out.push(
              `${name} has closely spaced text (~${cf.medianLinePx}px tall, ~${cf.lineSpacingPx}px between line centers at 1080p) inside a ${drawnW}×${drawnH} px box. If viewers should read it, a tighter crop on the key passage or a larger card would help.`,
            );
            continue;
          }
          if (entry.exact) continue;
          const headPart = cf.maxLinePx > cf.medianLinePx + 3 ? ` / ~${cf.maxLinePx}px tallest line` : "";
          out.push(
            `${name} renders with small text (~${cf.medianLinePx}px body lines${headPart} at 1080p across ${cf.lineCount} lines) inside a ${drawnW}×${drawnH} px box. This is likely too small to read during playback. ${SCREENSHOT_SUGGESTION}`,
          );
        }
      }
      return out;
    },
  };
}

const NO_MOTION = "Every rendered frame was identical. Check the saved design's entrance, timed highlights and image swaps if this should move.";

/**
 * Resolve the timeline used as background for graphic check pictures, applying any unsaved `checkOps`
 * (such as planned camera framing) strictly in memory without saving to the project.
 */
function resolveCheckTimeline(ctx: Ctx, project: Project, o: GraphicRenderRequest) {
  const checked = TimelineOp.array().safeParse(o.checkOps ?? []);
  if (!checked.success) {
    throw badRequest("bad_check_ops", checked.error.issues.slice(0, 5).map(i => `checkOps[${i.path.join(".")}]: ${i.message}`).join("; "));
  }
  const at = o.checkAt;
  if (!project.head || at === undefined) return { base: null, preview: null };
  const base = resolveTimeline(ctx, project, o.checkVersion ?? "head");
  try {
    let preview = checked.data.length ? applyOps(base, checked.data) : base;
    // A revision at the same cue replaces the old graphic in the preview. Keep other
    // uses of the design and all unrelated layers in place, even if they overlap it.
    if (o.basedOn) {
      const matches = preview.tracks.filter(t => t.kind === "video" && !t.hidden).flatMap(t => t.clips)
        .filter(c => c.kind === "media" && c.enabled !== false && c.mediaId === o.basedOn &&
          Math.abs(c.timelineIn - at) <= 0.5 / project.settings.fps);
      if (matches.length === 1) {
        preview = applyOps(preview, [{ op: "updateClip", clipId: matches[0]!.id, patch: { enabled: false } }]);
      }
    }
    return { base, preview };
  } catch (error) {
    if (error instanceof OpError) throw badRequest("bad_check_ops", error.message);
    throw badRequest("bad_check_ops", errorMessage(error));
  }
}

/** Measure coverage and optional preview check pictures over the edit for a rendered graphic artifact. */
async function collectGraphicChecks(
  ctx: Ctx,
  project: Project,
  artifact: string,
  o: GraphicRenderRequest,
  dims: { fps: number; duration: number },
  taskId: string | undefined,
  signal: AbortSignal,
) {
  const { base: baseTimeline, preview: timeline } = resolveCheckTimeline(ctx, project, o);
  const checkAt = timeline ? o.checkAt : undefined;
  const checkVersion = baseTimeline?.version;
  const timingNotices: string[] = [];
  const extra = timeline && checkAt !== undefined
    ? checkGraphicTiming(checkAt, dims.duration, project.settings.fps,
      graphicEdgeMoves(timeline, project.media, checkAt, checkAt + dims.duration, project.settings.fps), timingNotices)
    : [];
  const checkTimes = (o.checkTimes?.length ? o.checkTimes : defaultCheckTimes(dims.duration, dims.fps, extra))
    .map(t => Math.min(t, Math.max(0, dims.duration - 1 / dims.fps)));
  const { width, height } = project.settings;
  const coverage = await graphicCoverage(artifact, checkTimes, { width, height }, { signal, keepClear: o.keepClear });
  let pictures: Array<{ jpeg?: string; backgroundJpeg?: string } | undefined> = [];
  if (o.pictures) {
    // Match renderTimelineFrame's longest side so the same camera area is visible in both pictures.
    const scale = Math.min(1, 960 / Math.max(width, height));
    const size = { width: width * scale, height: height * scale };
    // The check goes on without the picture; the log says why it came back without one.
    const checkPictureFailed = (stage: "background" | "overlay", at: number, error: unknown) =>
      ctx.log(`[graphics] check-picture-failed stage=${stage} task=${taskId ? logId(taskId) : "none"} project=${logId(project.id)} at=${at.toFixed(2)} ${errorMessage(error).slice(0, 200)}`);
    pictures = await Promise.all(checkTimes.map(async (t, i) => {
      let background: Buffer | null = null;
      if (timeline && checkAt !== undefined) {
        const at = checkAt + t;
        const range = { start: at, end: at + 1 / project.settings.fps };
        const root = ctx.paths.media(project.id);
        const lutRoots = ctx.paths.lutRoots;
        const fontDirs = [ctx.paths.styleGuidesLibrary, ctx.paths.attachments(project.id)];
        background = await renderTimelineFrame(project, timeline, range, root, signal, 960, { pictureSource: previewPictures(root, { signal }), lutRoots, fontDirs })
          .catch((error: unknown) => {
            if (!signal.aborted) ctx.log(`[graphics] check-picture-fallback stage=background task=${taskId ? logId(taskId) : "none"} project=${logId(project.id)} at=${t.toFixed(2)} preview pictures failed, drawn from the originals: ${clip(errorMessage(error))}`);
            return renderTimelineFrame(project, timeline, range, root, signal, 960, { lutRoots, fontDirs });
          }).catch((error: unknown) => {
            if (!signal.aborted) checkPictureFailed("background", t, error);
            return null;
          });
      }
      const composite = await graphicOver(artifact, t, background, size, { signal }).catch((error: unknown) => {
        if (!signal.aborted) checkPictureFailed("overlay", t, error);
        return undefined;
      });
      if (!composite) return undefined;
      // Reuse the very frame we just composited, including the planned camera move.
      const sample = coverage[i];
      const compare = sample?.box && sample.opaqueShare !== 1;
      return { jpeg: composite.toString("base64"), ...(compare && background && { backgroundJpeg: background.toString("base64") }) };
    }));
  }
  const checks = coverage.map(({ time, box, opaqueBox, coveredPercent }, i) => ({
    time, box, ...(opaqueBox && { opaqueBox }), ...(coveredPercent && { coveredPercent }), ...pictures[i],
  }));
  return { checkTimes, coverage, checkAt, checkVersion, checks, timingNotices };
}

interface PreparedProjectGraphic {
  input: GraphicInput;
  based: ReturnType<typeof graphicMedia> | undefined;
  fromStyle: ReturnType<typeof resolveStyleGuideHtmlGraphic> | undefined;
  previous: MediaAsset["graphic"];
  design: { styleGuideId: string; graphicId: string } | undefined;
  fps: number;
  notices: string[];
  width: number;
  height: number;
  outputScale: number;
  scale: number;
  duration: number;
  resolvedHtml: string;
  captures: string[];
}

interface GraphicExecutionHooks {
  token?: symbol;
  onStart?: () => void;
  onProgress?: (fraction: number) => void;
}

/** Validate graphic options and instantiate any saved style template before entering the serialized render lane. */
async function prepareProjectGraphic(ctx: Ctx, project: Project, input: GraphicInput): Promise<PreparedProjectGraphic> {
  const o = input.options;
  if (o.checkOps?.length) {
    const pinned = !o.checkVersion && project.head ? { ...o, checkVersion: project.head } : o;
    resolveCheckTimeline(ctx, project, pinned);
    input = pinned === o ? input : { ...input, options: pinned };
  }
  const hasStyleRef = Boolean(o.styleGuideId || o.graphicId);
  if (hasStyleRef && (!o.styleGuideId || !o.graphicId)) {
    throw badRequest("incomplete_style_graphic", "Provide both styleGuideId and graphicId to render a saved style graphic.");
  }
  if (hasStyleRef && input.html !== undefined) {
    throw badRequest("conflicting_source", "Provide either html or styleGuideId + graphicId, not both.");
  }
  if (hasStyleRef && o.basedOn) {
    throw badRequest("conflicting_source", "Provide either basedOn or styleGuideId + graphicId, not both.");
  }

  const based = o.basedOn ? graphicMedia(ctx, project.id, o.basedOn) : undefined;
  const fromStyle = hasStyleRef ? resolveStyleGuideHtmlGraphic(ctx, o.styleGuideId!, o.graphicId!) : undefined;

  const previous = based?.media.graphic;
  const design = fromStyle ? { styleGuideId: fromStyle.guide.id, graphicId: fromStyle.graphic.id }
    : previous?.styleGuideId && previous.graphicId ? { styleGuideId: previous.styleGuideId, graphicId: previous.graphicId } : undefined;
  if (design && input.html !== undefined) {
    throw badRequest("saved_graphic_design", "This graphic uses a saved design. Revise its fields or text. Supply a new custom page separately without basedOn.");
  }
  const minCustomFps = Math.min(24, project.settings.fps);
  const lowCustomFps = !design && o.fps !== undefined && o.fps < minCustomFps - 1e-6;
  const fps = design || lowCustomFps ? project.settings.fps : o.fps ?? project.settings.fps;
  const notices = design && o.fps !== undefined && o.fps !== fps
    ? [`Kept the saved design's motion at the project's ${fps} fps instead of ${o.fps} fps.`]
    : lowCustomFps
      ? [`Kept the graphic's motion at the project's ${fps} fps instead of ${o.fps} fps so animations stay smooth.`]
      : [];
  // A revision or style template is laid out at its own page size unless asked otherwise: the page was written for it.
  const basedPage = based && (based.media.graphic?.page ?? (based.media.width && based.media.height ? { width: based.media.width, height: based.media.height } : undefined));
  const templatePage = fromStyle?.graphic.width && fromStyle?.graphic.height
    ? { width: fromStyle.graphic.width, height: fromStyle.graphic.height }
    : undefined;
  const width = o.width ?? templatePage?.width ?? basedPage?.width ?? project.settings.width;
  const height = o.height ?? templatePage?.height ?? basedPage?.height ?? project.settings.height;
  // The page is drawn at the video's resolution, however many pixels it is laid out in: a page laid out at 1920×1080
  // in a 4K project is drawn at 3840×2160, as a browser draws it on a sharper screen, rather than enlarged after.
  const outputScale = Math.min(project.settings.width / width, project.settings.height / height);
  const scale = Math.max(1, outputScale);
  const duration = o.duration ?? fromStyle?.graphic.duration ?? based?.media.duration ?? based?.media.graphic?.duration;
  if (!duration) throw badRequest("missing_duration", "Say how many seconds the graphic lasts.");

  let resolvedHtml: string;
  let captures: string[] = [];
  if (input.html !== undefined) {
    resolvedHtml = input.html;
    captures = htmlCaptureSlots(resolvedHtml);
  } else if (fromStyle || (based && (o.fields || o.replacements))) {
    const template = fromStyle ? fromStyle.graphic.html! : await readFile(based!.page, "utf8").catch(() => { throw notFound("graphic page"); });
    const name = fromStyle ? fromStyle.graphic.name : based!.media.name;
    const instantiated = instantiateGraphicTemplate(template, {
      fields: o.fields,
      replacements: o.replacements,
      textOnlyReplacements: !!design,
      duration,
      title: o.name,
    });
    if (instantiated.unknownFields.length) {
      const valid = instantiated.slots.map(s => s.name).join(", ");
      throw badRequest(
        "unknown_graphic_fields",
        `Unknown field(s) ${instantiated.unknownFields.map(f => quote(f)).join(", ")} for "${name}". ${valid ? `Available slots: ${valid}.` : "This template has no named slots; use replacements instead."}`,
      );
    }
    if (instantiated.unmatchedReplacements.length) {
      throw badRequest(
        "unmatched_replacements",
        `Replacement text not found in "${name}": ${instantiated.unmatchedReplacements.map(r => quote(r)).join(", ")}.` +
        (design ? " A saved design's layout and motion are protected. Remove those replacements and fill its fields or replace visible text only." : ""),
      );
    }
    if (design && o.fields) captures = captureFields(o.fields, instantiated.appliedFields, notices);
    resolvedHtml = instantiated.html;
  } else {
    throw badRequest("missing_page", "Send the graphic's page as html, or pass styleGuideId and graphicId to instantiate a saved style graphic.");
  }
  return { input, based, fromStyle, previous, design, fps, notices, width, height, outputScale, scale, duration, resolvedHtml, captures };
}

function executePreparedGraphic(
  ctx: Ctx,
  project: Project,
  prepared: PreparedProjectGraphic,
  user: User | null,
  checkAttempt: () => void,
  signal: AbortSignal,
  hooks?: GraphicExecutionHooks,
): Promise<GraphicRenderResponse> {
  const { input, based, fromStyle, previous, design, fps, notices, width, height, outputScale, scale, duration, resolvedHtml, captures } = prepared;
  const o = input.options;
  return graphicLane(ctx).run(signal, async () => {
    checkAttempt();
    ctx.paths.ensureProject(project.id);
    await mkdir(ctx.paths.tmp, { recursive: true, mode: 0o700 });
    await relieveDiskSpaceIfLow(ctx, project.id).catch(() => undefined);
    await assertDiskSpace(ctx.paths.tmp, GRAPHIC_MIN_FREE_BYTES, "render this graphic", ctx.options.env);
    const sourceId = newId("gfx");
    const folder = join(ctx.paths.graphics(project.id), sourceId);
    const work = join(ctx.paths.tmp, `graphic-${randomUUID()}`);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    await mkdir(work, { recursive: true, mode: 0o700 });
    let kept = false;
    try {
      if (based) await copyFiles(dirname(based.page), folder);
      await writeAssets(folder, input.assets);
      const copies = new Map<string, string>();
      const html = await adoptLinkedFiles(resolvedHtml, folder, [ctx.paths.project(project.id), ctx.paths.styleGuidesLibrary], copies);
      const sources = new Set(previous?.sourcePictures);
      for (const value of captures) {
        const copy = copies.get(value);
        if (copy) { sources.add(copy); continue; }
        // A file sent with the page is kept by its path inside the folder, which the page may spell with "./".
        try {
          const sent = assetPath(value);
          if (input.assets.has(sent) || (based && (await stat(join(folder, sent)).catch(() => null))?.isFile())) sources.add(sent);
        } catch { /* not a path inside the folder */ }
      }
      const sourcePictures = [...sources].sort();
      const renderHash = fromStyle ? await computeGraphicRenderHash(folder, html, { width, height, scale, fps, duration, outputScale, sourcePictures }) : undefined;

      // Reuse an identical ready style graphic already rendered in this project without launching Chrome or ffmpeg again.
      if (renderHash) {
        const existing = ctx.repos.projects.listMedia(project.id).find(
          m => m.kind === "graphic" && m.status !== "ingesting" && m.status !== "failed" && m.graphic?.renderHash === renderHash,
        );
        if (existing?.graphic?.source) {
          const existingArtifact = await resolveMediaFileAsync(ctx.paths.media(project.id), existing);
          const existingPage = resolve(ctx.paths.project(project.id), existing.graphic.source);
          const [artStat, pageStat] = await Promise.all([
            existingArtifact && stat(existingArtifact).catch(() => null),
            stat(existingPage).catch(() => null),
          ]);
          if (existingArtifact && artStat && artStat.isFile() && pageStat?.isFile()) {
            const { checkAt, checkVersion, checks, timingNotices } = await collectGraphicChecks(ctx, project, existingArtifact, o, { fps, duration }, input.taskId, signal);
            ctx.log(`[graphics] graphic-reused task=${input.taskId ? logId(input.taskId) : "none"} project=${logId(project.id)} media=${logId(existing.id)}${fromStyle ? ` style=${logId(fromStyle.guide.id)}/${logId(fromStyle.graphic.id)}` : ""}`);
            return {
              missingFonts: [],
              problems: [
                ...notices, ...timingNotices,
                ...(existing.graphic.identicalFrames ? [NO_MOTION] : []),
                ...(existing.graphic.readabilityWarnings ?? []),
              ],
              checks, ...(o.keepClear && { keepClear: o.keepClear }),
              ...(checkAt !== undefined && { checkAt, checkVersion }),
              width, height, fps, duration,
              renderMs: 0,
              reused: true,
              media: existing,
              source: existingPage,
            };
          }
        }
      }

      const page = join(folder, "index.html");
      await writeFile(page, html);

      const pictureCheck: SourcePictureCheck | undefined = design
        ? (sourcePictures.length ? { mode: "paths", paths: sourcePictures } : undefined)
        : { mode: "custom", paths: sourcePictures, pageWidth: width, pageHeight: height };
      const assetMeta = await loadScreenshotAssetMeta(ctx, project, folder);
      const readability = createScreenshotReadabilityTracker(assetMeta, width, height);

      const noticed = new Map<string, string>();
      const drawn = await renderGraphic({
        htmlFile: page, width, height, scale, fps, duration, output: join(work, "graphic.mov"), autoFormat: true, chromePath: chrome(ctx), signal,
        checkImages: (samples: GraphicImageSample[]) => {
          if (pictureCheck) checkSourcePictures(pictureCheck, outputScale, samples);
          readability.observeImages(samples);
        },
        checkLegibility: (sample: GraphicLegibilitySample) => {
          checkGraphicLegibility(sample, { isCustom: !design, report: (key, message) => { if (!noticed.has(key)) noticed.set(key, message); } });
          readability.observeLegibility(sample);
        },
        onProgress: hooks?.onProgress,
      });
      if (!design && !drawn.missingFonts.length && drawn.hasAnimationHook && drawn.identicalFrames && drawn.frames > 2 && duration >= 0.5) {
        throw badRequest(
          "graphic_static_animation",
          `This custom graphic defines animation (window.scarletSeek or CSS/Web Animations), but every frame across its ${duration.toFixed(1)} s duration rendered identically. Fix its selectors and cue timings so the graphic actually enters and animates within 0–${duration.toFixed(1)} s (avoid querying missing elements or scheduling cues past ${duration.toFixed(1)} s).`,
        );
      }
      notices.push(...noticed.values());
      const readabilityWarnings = drawn.missingFonts.length ? [] : readability.warnings();
      if (readabilityWarnings.length) notices.push(...readabilityWarnings);
      const identicalFrames = Boolean(design && drawn.identicalFrames);
      if (identicalFrames) notices.push(NO_MOTION);
      const artifact = drawn.output;
      const format = drawn.format ?? "mov";
      const { checkTimes, coverage, checkAt, checkVersion, checks, timingNotices } = await collectGraphicChecks(ctx, project, artifact, o, { fps, duration }, input.taskId, signal);
      const base = { missingFonts: drawn.missingFonts, ...(drawn.installedFonts.length && { installedFonts: drawn.installedFonts }), problems: [...notices, ...timingNotices, ...drawn.problems], checks, ...(o.keepClear && { keepClear: o.keepClear }), ...(checkAt !== undefined && { checkAt, checkVersion }),
        width, height, fps, duration, renderMs: drawn.elapsedMs };
      const drawnLine = `task=${input.taskId ? logId(input.taskId) : "none"} project=${logId(project.id)} ${duration}s ${width}x${height}${scale !== 1 ? ` drawn-at=${Math.round(width * scale)}x${Math.round(height * scale)}` : ""}@${fps} format=${format} drawn in ${humanDuration(drawn.elapsedMs)}${fromStyle ? ` style=${logId(fromStyle.guide.id)}/${logId(fromStyle.graphic.id)}` : ""}${drawn.problems.length ? ` problems=${drawn.problems.length}` : ""}`;
      if (drawn.missingFonts.length) {
        ctx.log(`[graphics] graphic-not-added ${drawnLine} missing-fonts=${drawn.missingFonts.length}: the editor chooses a font`);
        return base;
      }

      // Measure whether the rendered graphic covers the full frame once settled, and whether either edge fades.
      const lastFrame = Math.max(0, duration - 1 / fps);
      // Even a completely opaque asset can leave the camera visible beside it when fitted.
      let fullFrame = coverage.some(c => (c.opaqueShare ?? 0) >= 0.85);
      const sampled = [...coverage];
      const findSample = (t: number) => sampled.find(c => Math.abs(c.time - t) <= 1e-3);
      if (!fullFrame && format === "mov" && o.checkTimes?.length && !checkTimes.some(t => t >= duration * 0.2 && t <= duration * 0.8)) {
        const mid = await graphicCoverage(artifact, [Math.min(duration / 2, lastFrame)], project.settings, { signal }).catch(() => []);
        sampled.push(...mid);
        fullFrame = mid.some(c => (c.opaqueShare ?? 0) >= 0.85);
      }
      const exitSlot = extractGraphicSlots(resolvedHtml).find(s => s.name === "exitDuration");
      const hasScriptExit = format !== "png" && typeof exitSlot?.sample === "number" && exitSlot.sample > 0;
      let fadesIn = false, fadesOut = hasScriptExit;
      if (format === "mov") {
        const inset = Math.min(0.85, duration * 0.25);
        const afterStart = Math.max(1 / fps, inset);
        const beforeEnd = Math.min(lastFrame - 1 / fps, duration - inset);
        const compareEdges = !fullFrame && duration > 2 / fps;
        const needed = compareEdges ? [0, afterStart, beforeEnd, lastFrame] : [0, lastFrame];
        const missingEnds = needed.filter((t, i, arr) => !findSample(t) && arr.findIndex(x => Math.abs(x - t) <= 1e-3) === i);
        if (missingEnds.length) {
          const ends = await graphicCoverage(artifact, missingEnds, project.settings, { signal }).catch(() => []);
          sampled.push(...ends);
        }
        const atStart = findSample(0), atEnd = findSample(lastFrame);
        if (fullFrame) {
          fadesIn = atStart !== undefined && (atStart.opaqueShare ?? 0) < 0.5;
          fadesOut = fadesOut || (atEnd !== undefined && (atEnd.opaqueShare ?? 0) < 0.5);
        } else {
          fadesIn = overlayFadesAt(atStart, compareEdges ? findSample(afterStart) : undefined, sampled);
          fadesOut = fadesOut || overlayFadesAt(atEnd, compareEdges ? findSample(beforeEnd) : undefined, sampled);
        }
      }

      const opaqueShares = sampled.flatMap(c => c.opaqueShare === undefined ? [] : [c.opaqueShare]);
      const source = relative(ctx.paths.project(project.id), page).split(sep).join("/");
      const name = o.name ?? fromStyle?.graphic.name ?? "Graphic";
      const ext = `.${format}`;
      const mediaName = name.replace(/\.(?:mov|mp4|png)$/i, "") + ext;
      const movie = format === "mov" ? await prepareGraphicMovie(artifact, work, signal) : undefined;
      const hash = movie?.hash ?? await ctx.render.hashFile(artifact, undefined, signal);
      const media = await ingestMedia(ctx, project, { type: "upload", path: movie?.path ?? artifact, hash }, {
        name: mediaName, kind: "graphic", checkAttempt,
        transcription: { provider: undefined, revision: 0, signal },
        by: { by: "agent", name: o.provenance?.name ?? user?.name, model: o.provenance?.model, prompt: o.provenance?.prompt, taskId: input.taskId, createdAt: now() },
        uploadedBy: user?.id,
      });
      const graphic = {
        source,
        ...(renderHash && { renderHash }),
        ...design,
        ...(sourcePictures.length && { sourcePictures }),
        ...(identicalFrames && { identicalFrames: true }),
        ...(readabilityWarnings.length && { readabilityWarnings }),
        ...(drawn.holds?.length && format !== "png" && { holds: drawn.holds }),
        ...(scale !== 1 && { page: { width, height } }),
        ...(format === "png" && { duration }),
        ...(fullFrame && { fullFrame: true }),
        ...(!fullFrame && opaqueShares.length > 0 && { opaqueShare: Math.max(...opaqueShares) }),
        ...(fadesIn && { fadesIn: true }),
        ...(fadesOut && { fadesOut: true }),
      };
      const saved = ctx.db.transaction(() => {
        const current = ctx.repos.projects.getMedia(media.id);
        if (!current) throw conflict("graphic_removed", "The graphic was removed while it was being added.");
        const { projectId: _p, status, error, ...asset } = current;
        const stored = ctx.repos.projects.putMedia(project.id, { ...asset, graphic }, status, error);
        ctx.bus.publish({ type: "media.updated", projectId: project.id, media: stored });
        return stored;
      }, "immediate")();
      kept = true;
      ctx.log(`[graphics] graphic-added ${drawnLine} media=${logId(saved.id)}${based ? ` based-on=${logId(based.media.id)}` : ""}`);
      return { ...base, media: await ready(ctx, saved.id) ?? saved, source: page };
    } catch (error) {
      if (isOutOfDiskError(error)) throw outOfDiskError("render this graphic");
      throw error;
    } finally {
      if (!kept) await rm(folder, { recursive: true, force: true });
      await rm(work, { recursive: true, force: true });
    }
  }, { token: hooks?.token, onStart: hooks?.onStart });
}

/**
 * Draw a graphic and add it to the project's media as a graphic with alpha. A graphic whose page asks for a font that
 * isn't there is drawn for the checks and not added: the editor decides between adding the font and a fallback.
 * When `styleGuideId` + `graphicId` are provided, the saved HTML template is instantiated server-side with `fields`
 * and/or `replacements` so the caller never has to resend or redraw the template HTML from scratch.
 */
export async function renderProjectGraphic(ctx: Ctx, project: Project, input: GraphicInput, user: User | null, checkAttempt: () => void, signal: AbortSignal): Promise<GraphicRenderResponse> {
  const prepared = await prepareProjectGraphic(ctx, project, input);
  return executePreparedGraphic(ctx, project, prepared, user, checkAttempt, signal);
}

/** Maximum seconds an HTTP request may wait for a graphic render job before returning HTTP 202 (under Node's 300 s headers timeout). */
const MAX_GRAPHIC_WAIT_SECONDS = 240;
/** How long completed graphic render jobs remain collectible by `jobId`. */
const FINISHED_GRAPHIC_JOB_TTL_MS = 15 * 60_000;
const MAX_FINISHED_GRAPHIC_JOBS = 32;

export type GraphicRenderJobOutcome =
  | { done: true; result: GraphicRenderResponse }
  | { done: false; pending: GraphicRenderPending };

interface GraphicRenderJob {
  id: string;
  projectId: string;
  token: symbol;
  createdAt: number;
  state: "queued" | "rendering" | "done" | "failed";
  progress?: number;
  result?: GraphicRenderResponse;
  error?: unknown;
  finishedAt?: number;
  done: Promise<void>;
}

const graphicRenderJobs = new WeakMap<Ctx, Map<string, GraphicRenderJob>>();
function jobStore(ctx: Ctx): Map<string, GraphicRenderJob> {
  let jobs = graphicRenderJobs.get(ctx);
  if (!jobs) {
    jobs = new Map();
    graphicRenderJobs.set(ctx, jobs);
  }
  return jobs;
}

function pruneFinishedGraphicJobs(jobs: Map<string, GraphicRenderJob>) {
  const cutoff = Date.now() - FINISHED_GRAPHIC_JOB_TTL_MS;
  const finished: GraphicRenderJob[] = [];
  for (const job of jobs.values()) {
    if (job.finishedAt === undefined) continue;
    if (job.finishedAt < cutoff) jobs.delete(job.id);
    else finished.push(job);
  }
  if (finished.length > MAX_FINISHED_GRAPHIC_JOBS) {
    finished.sort((a, b) => a.finishedAt! - b.finishedAt!);
    for (const old of finished.slice(0, finished.length - MAX_FINISHED_GRAPHIC_JOBS)) jobs.delete(old.id);
  }
}

/** Parse optional `?wait=<seconds>` query parameter; returns undefined when omitted, else clamped ms. */
export function parseGraphicWaitMs(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) throw badRequest("bad_wait", "wait must be a finite number of seconds.");
  return Math.max(0, Math.min(MAX_GRAPHIC_WAIT_SECONDS, parsed)) * 1000;
}

function describePendingGraphicJob(ctx: Ctx, job: GraphicRenderJob): GraphicRenderPending {
  const status = job.state === "rendering" ? "rendering" : "queued";
  const queuePosition = status === "queued" ? Math.max(1, graphicLane(ctx).queuePosition(job.token)) : 0;
  return {
    status,
    jobId: job.id,
    queuePosition,
    elapsedSeconds: Math.round(((Date.now() - job.createdAt) / 1000) * 10) / 10,
    ...(status === "rendering" && job.progress !== undefined && { progress: job.progress }),
  };
}

function settledGraphicJob(job: GraphicRenderJob): { done: true; result: GraphicRenderResponse } | undefined {
  if (job.state === "done") return { done: true, result: job.result! };
  if (job.state === "failed") throw job.error;
  return undefined;
}

async function waitForGraphicJob(ctx: Ctx, job: GraphicRenderJob, waitMs: number, reqSignal: AbortSignal): Promise<GraphicRenderJobOutcome> {
  const before = settledGraphicJob(job);
  if (before) return before;
  if (waitMs > 0) {
    reqSignal.throwIfAborted();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      await Promise.race([
        job.done,
        new Promise<void>(resolve => {
          timer = setTimeout(resolve, waitMs);
          timer.unref?.();
        }),
        new Promise<never>((_resolve, reject) => {
          onAbort = () => reject(reqSignal.reason);
          reqSignal.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort) reqSignal.removeEventListener("abort", onAbort);
    }
  }
  return settledGraphicJob(job) ?? { done: false, pending: describePendingGraphicJob(ctx, job) };
}

/**
 * Start a graphic render job decoupled from the caller's HTTP timeout, and wait up to `waitMs` for it to finish.
 * Queue wait time or a bounded wait expiry never aborts the underlying render — the caller collects it via `jobId`.
 */
export async function startGraphicRenderJob(
  ctx: Ctx,
  project: Project,
  input: GraphicInput,
  user: User | null,
  checkAttempt: () => void,
  waitMs: number,
  reqSignal: AbortSignal,
  attempt?: TaskAttempt,
): Promise<GraphicRenderJobOutcome> {
  const prepared = await prepareProjectGraphic(ctx, project, input);
  const jobs = jobStore(ctx);
  pruneFinishedGraphicJobs(jobs);

  const id = newId("grj");
  const token = Symbol(id);
  const controller = new AbortController();
  const projectSignal = ctx.projectSignal(project.id);
  const abortJob = (reason?: unknown) => {
    if (!controller.signal.aborted) controller.abort(reason);
  };
  const onProjectAbort = () => abortJob(projectSignal.reason);
  if (projectSignal.aborted) abortJob(projectSignal.reason);
  else projectSignal.addEventListener("abort", onProjectAbort, { once: true });

  const taskId = attempt?.taskId;
  const startedAt = attempt?.startedAt;
  const onTaskEvent = taskId
    ? (event: { type: string; task?: { id: string; state: string; startedAt?: string } }) => {
        if (event.type !== "task.updated" || !event.task || event.task.id !== taskId) return;
        const superseded = Boolean(startedAt && event.task.startedAt && event.task.startedAt !== startedAt);
        if (superseded || event.task.state === "cancelled" || event.task.state === "failed" || event.task.state === "done") {
          abortJob(new Error(`Task ${taskId} ended while rendering graphic.`));
        }
      }
    : undefined;
  if (onTaskEvent) {
    ctx.bus.on("ws", onTaskEvent);
    const current = ctx.repos.tasks.get(taskId!);
    if (current) onTaskEvent({ type: "task.updated", task: current });
  }

  let resolveDone!: () => void;
  const done = new Promise<void>(resolve => { resolveDone = resolve; });
  const job: GraphicRenderJob = {
    id,
    projectId: project.id,
    token,
    createdAt: Date.now(),
    state: "queued",
    done,
  };
  jobs.set(id, job);

  const runPromise = executePreparedGraphic(ctx, project, prepared, user, checkAttempt, controller.signal, {
    token,
    onStart: () => {
      if (job.state === "queued") job.state = "rendering";
    },
    onProgress: fraction => {
      job.progress = Math.max(0, Math.min(1, Math.round(fraction * 1000) / 1000));
    },
  }).then(
    result => {
      job.state = "done";
      job.result = result;
      job.finishedAt = Date.now();
    },
    error => {
      job.state = "failed";
      job.error = error;
      job.finishedAt = Date.now();
    },
  ).finally(() => {
    projectSignal.removeEventListener("abort", onProjectAbort);
    if (onTaskEvent) ctx.bus.off("ws", onTaskEvent);
    pruneFinishedGraphicJobs(jobs);
    resolveDone();
  });
  void ctx.track(runPromise, project.id);

  return waitForGraphicJob(ctx, job, waitMs, reqSignal);
}

/** Wait up to `waitMs` for a previously started graphic render job in `projectId`. */
export async function waitGraphicRenderJob(
  ctx: Ctx,
  projectId: string,
  jobId: string,
  waitMs: number,
  reqSignal: AbortSignal,
): Promise<GraphicRenderJobOutcome> {
  const jobs = jobStore(ctx);
  pruneFinishedGraphicJobs(jobs);
  const job = jobs.get(jobId);
  if (!job || job.projectId !== projectId) throw notFound("graphic render job");
  return waitForGraphicJob(ctx, job, waitMs, reqSignal);
}

/** The media once its import has finished, which for a graphic takes a moment. */
async function ready(ctx: Ctx, mediaId: string) {
  for (let i = 0; i < 100; i++) {
    const media = ctx.repos.projects.getMedia(mediaId);
    if (!media || media.status !== "ingesting") return media ?? undefined;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return ctx.repos.projects.getMedia(mediaId) ?? undefined;
}

/** A graphic's page, to read or revise. */
export async function graphicSource(ctx: Ctx, projectId: string, mediaId: string) {
  const { media, page } = graphicMedia(ctx, projectId, mediaId);
  const html = await readFile(page, "utf8").catch(() => { throw notFound("graphic page"); });
  const files = (await listFiles(dirname(page))).filter(f => f !== "index.html");
  return {
    mediaId, name: media.name, html, source: page, files, duration: media.duration ?? media.graphic?.duration,
    width: media.graphic?.page?.width ?? media.width, height: media.graphic?.page?.height ?? media.height, fps: media.fps,
  };
}

async function listFiles(folder: string, prefix = ""): Promise<string[]> {
  const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
  const out: string[] = [];
  for (const e of entries) {
    if (e.name.startsWith(".")) continue;
    if (e.isDirectory()) out.push(...await listFiles(join(folder, e.name), `${prefix}${e.name}/`));
    else out.push(prefix + e.name);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Reading an attachment or the style guide
// ---------------------------------------------------------------------------

const TEXT_TYPES = /^text\/|json|svg|xml|yaml/;
const IMAGE_TYPES = /^image\/(png|jpeg|webp|gif)$/;
const CONVERTIBLE_IMAGE_TYPES = /^image\/(heic|heif|avif|bmp|tiff)$/;
const MEDIA_TYPES = /^(audio|video)\/|application\/mxf/;
/** Pages drawn in one read. */
export const MAX_DOCUMENT_PAGES = 8;

export interface DocumentRead {
  name: string;
  /** Where it is on disk, for a harness that reads files. */
  path: string;
  size: number;
  mime?: string;
  text?: string;
  /** For a PDF: how many pages it has, when that can be read, and pictures of the pages asked for. */
  pageCount?: number;
  pages?: Array<{ page: number; jpeg: string }>;
  image?: { mime: string; data: string };
  /** Probed details for an attached audio or video file. */
  media?: { kind: string; duration?: number; width?: number; height?: number; fps?: number; hasAudio?: boolean };
}

/** Read a file on disk as something a model can inspect: text, image, PDF pages, probed audio/video, or metadata + path. */
export async function readFileDocument(ctx: Ctx, path: string, name: string, pages?: number[], signal?: AbortSignal): Promise<DocumentRead> {
  const info = await stat(path);
  const mime = mimeFor(name);
  const base: DocumentRead = { name, path, size: info.size, ...(mime && { mime }) };
  if (mime && TEXT_TYPES.test(mime)) return { ...base, text: (await readFile(path, "utf8")).slice(0, 200_000) };
  if (mime && IMAGE_TYPES.test(mime)) {
    if (info.size <= 4 * 1024 * 1024) return { ...base, image: { mime, data: (await readFile(path)).toString("base64") } };
    const jpeg = await ctx.render.extractFrame(path, 0, { width: 1600, signal });
    return { ...base, image: { mime: "image/jpeg", data: jpeg.toString("base64") } };
  }
  if (mime && CONVERTIBLE_IMAGE_TYPES.test(mime)) {
    const jpeg = await ctx.render.extractFrame(path, 0, { width: 1600, signal }).catch(() => null);
    return jpeg ? { ...base, image: { mime: "image/jpeg", data: jpeg.toString("base64") } } : base;
  }
  if (mime === "application/pdf") {
    const wanted = pages?.length ? pages.filter(n => Number.isInteger(n) && n >= 1).slice(0, MAX_DOCUMENT_PAGES) : [1, 2, 3, 4, 5, 6];
    const { pageCount, pages: rendered } = await renderPdfDocument(path, wanted, { signal });
    return { ...base, pageCount, pages: rendered.map(({ page, jpeg }) => ({ page, jpeg: jpeg.toString("base64") })) };
  }
  if (mime && MEDIA_TYPES.test(mime)) {
    const probed = await ctx.render.probeMedia(path, signal).catch(() => null);
    if (!probed) return base;
    const media = {
      kind: probed.kind,
      ...(probed.duration !== undefined && { duration: probed.duration }),
      ...(probed.width !== undefined && { width: probed.width }),
      ...(probed.height !== undefined && { height: probed.height }),
      ...(probed.fps !== undefined && { fps: probed.fps }),
      hasAudio: probed.hasAudio,
    };
    const previewAt = probed.duration > 0 ? Math.min(1, probed.duration * 0.25) : 0;
    const frame = probed.kind === "video" ? await ctx.render.extractFrame(path, previewAt, { width: 960, signal }).catch(() => null) : null;
    return { ...base, media, ...(frame && { image: { mime: "image/jpeg", data: frame.toString("base64") } }) };
  }
  return base;
}

/** An attachment, or the project's style guide, as something a model can read: its text, its pages or its picture. */
export async function readDocument(ctx: Ctx, projectId: string, ref: { attachmentId?: string; styleGuide?: boolean; pages?: number[] }, signal?: AbortSignal): Promise<DocumentRead> {
  let path: string, name: string;
  if (ref.styleGuide) {
    const guide = ctx.repos.projects.header(projectId)?.styleGuide;
    if (!guide) throw notFound("style guide");
    const file = styleGuidePath(ctx, projectId, guide);
    if (!file) return { name: guide.name, path: "", size: guide.text?.length ?? 0, mime: "text/plain", text: guide.text ?? "" };
    path = file; name = basename(file);
  } else {
    const found = ref.attachmentId ? await findAttachment(ctx, projectId, ref.attachmentId) : null;
    if (!found) throw notFound("attachment");
    path = found.path; name = found.attachment.name;
  }
  return readFileDocument(ctx, path, name, ref.pages, signal);
}
