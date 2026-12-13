import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createProject, type MediaAsset, type Project } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken } from "../auth.js";
import { badRequest } from "../errors.js";
import { downloadImport } from "./importUrl.js";
import { importTranscriptionPolicy } from "../transcribe/index.js";
import * as ingest from "./ingest.js";
import { activeImportMap, normalizeImportUrl, persistUrlImport, recoverUrlImports, releaseUrlImport } from "./ingest.js";
import { sweepLeftovers } from "./leftovers.js";
import { ensureHead } from "./timeline.js";

// The download itself has its own tests. Here it hands back whatever a server would have answered.
vi.mock("./importUrl.js", () => ({ downloadImport: vi.fn() }));

let directory: string;
let workspace: ScarletApp;
let project: Project;
let lines: string[];

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "scarlet-url-import-test-"));
  const said: string[] = lines = [];
  workspace = createApp({ dataDir: directory, skillsSeedDir: join(directory, "empty-seed"), env: {}, log: line => said.push(line) });
  workspace.ctx.speakers.beside = false;
  project = workspace.ctx.repos.projects.insert(createProject("Test"));
  vi.spyOn(workspace.ctx.render, "probeMedia").mockResolvedValue({ duration: 0, hasAudio: false, kind: "image" });
});
afterEach(async () => {
  await workspace.ctx.close();
  rmSync(directory, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.mocked(downloadImport).mockReset();
});

const bytes = Buffer.from("not really a picture");
function answers(headers: Record<string, string> = {}, body: Iterable<Buffer> | AsyncIterable<Buffer> = [bytes]) {
  const res = Object.assign(Readable.from(body), { statusCode: 200, headers });
  vi.mocked(downloadImport).mockResolvedValueOnce(res as unknown as IncomingMessage);
  return res;
}
async function importUrl(url: string, name?: string, signal?: AbortSignal, importId?: string) {
  const res = await workspace.app.request(`/api/projects/${project.id}/media/import`, { method: "POST", signal, body: JSON.stringify({ url, name, importId }),
    headers: { Authorization: `Bearer ${accessToken(workspace.ctx)}`, "Content-Type": "application/json" } });
  return { status: res.status, body: await res.json() as { media: MediaAsset; error: { code: string; message: string } } };
}
const stored = () => readdirSync(workspace.ctx.paths.media(project.id));

it.each(["unchanged", "changed", "legacy"])("resumes URL downloads with the original ElevenLabs consent %s", async state => {
  await workspace.ctx.close();
  workspace = createApp({ dataDir: directory, env: { ELEVENLABS_API_KEY: "original", ELEVENLABS_TRANSCRIPTION_MODEL: "recording" }, log: () => {} });
  const { ctx } = workspace;
  ctx.repos.settings.update({ transcription: { provider: "elevenlabs" } });
  vi.spyOn(ctx.render, "probeMedia").mockResolvedValue({ duration: 0, hasAudio: false, kind: "image" });
  const { cloudConsent } = await importTranscriptionPolicy(ctx);
  const importId = randomUUID();
  persistUrlImport(ctx, { importId, projectId: project.id, url: "https://media.example/test.png", cloudConsent: state === "legacy" ? undefined : cloudConsent });
  releaseUrlImport(ctx, importId);
  if (state === "changed") writeFileSync(join(directory, "elevenlabs.env"), "ELEVENLABS_API_KEY=other\n");
  answers();
  await recoverUrlImports(ctx, project.id);
  await Promise.all([...ctx.pending]);
  const media = ctx.repos.projects.importedMedia(project.id, importId);
  expect(media).not.toBeNull();
  expect(media?.transcriptionOnImport).toBe(state === "unchanged" ? "elevenlabs" : undefined);
});

it.each(["unchanged", "changed", "legacy"])("keeps the original URL revision and %s cloud consent when the desktop replays a paused job", async state => {
  await workspace.ctx.close();
  workspace = createApp({ dataDir: directory, env: { ELEVENLABS_API_KEY: "original", ELEVENLABS_TRANSCRIPTION_MODEL: "recording" }, log: () => {} });
  const { ctx } = workspace;
  ctx.repos.settings.update({ transcription: { provider: "elevenlabs" } });
  vi.spyOn(ctx.render, "probeMedia").mockResolvedValue({ duration: 0, hasAudio: false, kind: "image" });
  const { cloudConsent } = await importTranscriptionPolicy(ctx);
  expect(cloudConsent).toBeTruthy();
  ctx.repos.projects.update(project.id, { mediaPaused: true });
  ctx.paths.ensureProject(project.id);
  const dir = ctx.paths.media(project.id);
  const importId = randomUUID(), url = "https://media.example/queued.png";
  const revision = { etag: '"original"', total: bytes.length };
  const saved = { projectId: project.id, importId, url, revision, cloudConsent: state === "legacy" ? undefined : cloudConsent };
  persistUrlImport(ctx, saved);
  releaseUrlImport(ctx, importId);
  writeFileSync(join(dir, `.url-${importId}.part`), bytes.subarray(0, 2));
  if (state === "changed") writeFileSync(join(directory, "elevenlabs.env"), "ELEVENLABS_API_KEY=other\n");
  await recoverUrlImports(ctx);
  expect(downloadImport).not.toHaveBeenCalled();
  answers({ "content-range": `bytes 2-${bytes.length - 1}/${bytes.length}`, etag: revision.etag }, (async function* () {
    const row = ctx.db.prepare("SELECT json FROM url_imports WHERE id = ?").get(importId) as { json: string };
    expect(JSON.parse(row.json)).toEqual(saved);
    yield bytes.subarray(2);
  })()).statusCode = 206;
  const { status, body } = await importUrl(url, undefined, undefined, importId);
  expect(status).toBe(201);
  expect(downloadImport).toHaveBeenCalledWith(new URL(url), expect.any(AbortSignal), 2, revision.etag);
  expect(readFileSync(join(dir, body.media.path))).toEqual(bytes);
  expect(body.media.transcriptionOnImport).toBe(state === "unchanged" ? "elevenlabs" : undefined);
  expect(ctx.db.prepare("SELECT 1 FROM url_imports WHERE id = ?").get(importId)).toBeUndefined();
});

it("publishes the recovery claim before checking the provider so a desktop replay joins the download", async () => {
  const { ctx } = workspace;
  const importId = randomUUID(), url = "https://media.example/queued.png";
  persistUrlImport(ctx, { projectId: project.id, importId, url });
  releaseUrlImport(ctx, importId);
  const gate = Promise.withResolvers<void>();
  answers({}, (async function* () { await gate.promise; yield bytes; })());
  const recovery = recoverUrlImports(ctx);
  const active = activeImportMap(ctx).get(JSON.stringify([project.id, importId]));
  const replay = importUrl(url, undefined, undefined, importId);
  try {
    expect(active).toBeDefined();
    await vi.waitFor(() => expect(downloadImport).toHaveBeenCalledOnce());
  } finally { gate.resolve(); }
  await recovery;
  const { status, body } = await replay;
  expect(status).toBe(201);
  expect(body.media.id).toBe((await active)!.id);
  expect(downloadImport).toHaveBeenCalledOnce();
});

it("never replaces a live URL worker or borrows another URL's partial and consent", async () => {
  const { ctx } = workspace;
  const importId = randomUUID(), url = "https://media.example/queued.png";
  const job = { projectId: project.id, importId, url, revision: { etag: '"original"', total: 100 }, cloudConsent: "original" };
  persistUrlImport(ctx, job);
  const read = () => ctx.db.prepare("SELECT worker_pid, json FROM url_imports WHERE id = ?").get(importId);
  expect(await importUrl(url, undefined, undefined, importId)).toMatchObject({ status: 409, body: { error: { code: "import_busy" } } });
  expect(read()).toEqual({ worker_pid: process.pid, json: JSON.stringify(job) });
  releaseUrlImport(ctx, importId);
  expect(await importUrl("https://media.example/other.png", undefined, undefined, importId))
    .toMatchObject({ status: 409, body: { error: { code: "import_changed" } } });
  expect(read()).toEqual({ worker_pid: null, json: JSON.stringify(job) });
  expect(downloadImport).not.toHaveBeenCalled();
});

it("adopts the first video's displayed format and publishes it when a URL follows other imports into an empty timeline", async () => {
  const { ctx } = workspace;
  const { head } = ensureHead(ctx, project.id);
  const probe = vi.mocked(ctx.render.probeMedia);
  const wide = { kind: "video" as const, width: 1920, height: 1080, fps: 30, duration: 1, hasAudio: false };
  const tall = { ...wide, width: 720, height: 1280, fps: 24 };
  const headers = { Authorization: `Bearer ${accessToken(ctx)}` };
  probe.mockResolvedValueOnce({ kind: "image", duration: 0, hasAudio: false, width: 800, height: 800 });
  answers();
  await importUrl("https://media.example/title.png");
  // A different batch can resume ahead of the original selection. It leaves that selection's turn intact.
  const native = join(directory, "later.mov");
  writeFileSync(native, bytes);
  probe.mockResolvedValueOnce(wide);
  const deferred = await workspace.app.request(`/api/projects/${project.id}/media/import`, {
    method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ path: native, deferFormat: true }),
  });
  expect(deferred.status).toBe(201);
  expect(ctx.repos.projects.formatSet(project.id)).toBe(false);
  const events: Project[] = [];
  ctx.bus.on("ws", event => { if (event.type === "project.updated") events.push(event.project); });
  probe.mockResolvedValueOnce(tall);
  answers();
  const added = await importUrl("https://media.example/phone.mov");
  expect(added.status).toBe(201);
  const settings = { ...project.settings, width: 720, height: 1280, fps: 24, aspect: "9:16" };
  expect(ctx.repos.projects.header(project.id)).toMatchObject({ settings, head });
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ settings, head, media: expect.arrayContaining([expect.objectContaining({ id: added.body.media.id })]) });
  const body = new FormData();
  body.append("file", new Blob(["studio footage"]), "studio.mp4");
  probe.mockResolvedValueOnce(wide);
  expect((await workspace.app.request(`/api/projects/${project.id}/media`, { method: "POST", headers, body })).status).toBe(201);
  expect(ctx.repos.projects.header(project.id)?.settings).toEqual(settings);
  expect(events).toHaveLength(1);
});

it("honors a format the editor chose explicitly even when it equals the defaults", async () => {
  const headers = { Authorization: `Bearer ${accessToken(workspace.ctx)}`, "Content-Type": "application/json" };
  const request = (method: string, path: string, body: unknown) => workspace.app.request("/api/projects" + path, {
    method, headers, body: JSON.stringify(body),
  });
  const chosen = (await (await request("POST", "", { name: "Landscape delivery", settings: { aspect: "16:9" } })).json()).project as Project;
  await request("PATCH", "/" + project.id, { settings: { fps: 30 } });
  for (const p of [project, chosen]) {
    project = p;
    const settings = { width: 720, height: 1280, fps: 24, aspect: "9:16" };
    vi.mocked(workspace.ctx.render.probeMedia).mockResolvedValueOnce({ kind: "video", width: 720, height: 1280, fps: 24, duration: 1, hasAudio: false });
    answers();
    expect((await importUrl("https://media.example/phone.mov")).status).toBe(201);
    await request("PATCH", "/" + p.id, { settings, expectedFormat: { settings: p.settings, head: null } });
    expect(workspace.ctx.repos.projects.header(p.id)?.settings).toEqual(p.settings);
  }
});

it("finishes an interrupted first-video match from an older library after a timeline read", async () => {
  const { ctx } = workspace;
  ctx.db.prepare("UPDATE projects SET format_set = NULL WHERE id = ?").run(project.id);
  const settings = { width: 720, height: 1280, aspect: "9:16", fps: 24 };
  ctx.repos.projects.putMedia(project.id, { id: "old-phone", name: "phone.mov", path: "phone.mov", kind: "video", ...settings }, "ready");
  ensureHead(ctx, project.id);
  vi.mocked(ctx.render.probeMedia).mockResolvedValueOnce({ kind: "video", width: 1280, height: 720, fps: 60, duration: 1, hasAudio: false });
  answers();
  expect((await importUrl("https://media.example/later.mov")).status).toBe(201);
  expect(ctx.repos.projects.header(project.id)?.settings).toEqual(project.settings);
  const result = await workspace.app.request(`/api/projects/${project.id}`, {
    method: "PATCH", headers: { Authorization: `Bearer ${accessToken(ctx)}`, "Content-Type": "application/json" },
    body: JSON.stringify({ expectedFormat: { head: null, settings: project.settings }, settings }),
  });
  expect(result.status).toBe(200);
  expect((await result.json()).project.settings).toMatchObject(settings);
});

it("refuses an oversized declared import before probing and removes its stage", async () => {
  const response = answers({ "content-length": String(64 * 1024 ** 3 + 1) });
  expect(await importUrl("https://media.example/recording")).toMatchObject({ status: 413, body: { error: { code: "download_too_large" } } });
  expect(response.destroyed).toBe(true);
  expect(workspace.ctx.render.probeMedia).not.toHaveBeenCalled();
  expect(stored()).toEqual([]);
});

it("counts actual bytes before writing each chunk even when the declared length is smaller", async () => {
  workspace.ctx.options.env!.SCARLET_URL_IMPORT_MAX_BYTES = "4";
  const response = answers({ "content-length": "3" }, [Buffer.alloc(3), Buffer.alloc(2)]);
  expect(await importUrl("https://media.example/clip")).toMatchObject({ status: 413, body: { error: { code: "download_too_large" } } });
  expect(response.destroyed).toBe(true);
  expect(stored()).toEqual([]);
  expect(workspace.ctx.repos.projects.listMedia(project.id)).toEqual([]);
});

it("keeps the library drive's free-space reserve for a response without a size", async () => {
  workspace.ctx.options.env!.SCARLET_URL_IMPORT_RESERVE_BYTES = String(Number.MAX_SAFE_INTEGER);
  const response = answers();
  expect(await importUrl("https://media.example/clip")).toMatchObject({ status: 507, body: { error: { code: "insufficient_space" } } });
  expect(response.destroyed).toBe(true);
  expect(stored()).toEqual([]);
});

it.each(["deadline", "client"] as const)("discards a partial response when the %s ends the transfer", async cause => {
  const stop = new AbortController();
  if (cause === "deadline") vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(stop.signal);
  const response = answers({}, (async function* () { yield bytes; stop.abort(); yield bytes; })());
  const { status, body } = await importUrl("https://media.example/clip", undefined, cause === "client" ? stop.signal : undefined);
  expect(status).toBe(408);
  expect(body.error.code).toBe(cause === "deadline" ? "download_timed_out" : "download_cancelled");
  expect(response.destroyed).toBe(true);
  expect(stored()).toEqual([]);
});

it("cancels a finished transfer before its file can be added to the project", async () => {
  const stop = new AbortController();
  const probe = vi.mocked(workspace.ctx.render.probeMedia);
  probe.mockImplementationOnce(async () => {
    expect(stored()).toHaveLength(1);
    stop.abort();
    return { duration: 0, hasAudio: false, kind: "image" };
  });
  answers();
  const imported = await importUrl("https://media.example/clip.png", undefined, stop.signal);
  expect(imported).toMatchObject({ status: 408, body: { error: { code: "download_cancelled" } } });
  expect(probe).toHaveBeenCalledOnce();
  expect(stored()).toEqual([]);
  expect(workspace.ctx.repos.projects.listMedia(project.id)).toEqual([]);
});

// On a busy Windows runner the first download can take over a second to start.
// Disconnect it only once the second request has joined that download.
async function disconnectOnReplay(url: string, importId: string) {
  const stop = new AbortController();
  const started = Promise.withResolvers<void>();
  vi.mocked(downloadImport).mockImplementationOnce((_url, signal) => new Promise((_resolve, reject) => {
    signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
    started.resolve();
  }));
  const original = importUrl(url, undefined, stop.signal, importId);
  await Promise.race([started.promise, original]);
  expect(downloadImport).toHaveBeenCalledOnce();
  const join = ingest.joinUrlImport;
  vi.spyOn(ingest, "joinUrlImport").mockImplementationOnce((...args) => {
    const joined = join(...args);
    stop.abort();
    return joined;
  });
  return { original };
}

it("restarts a resumed download when the original window disconnects while both requests are waiting", async () => {
  const url = "https://media.example/download";
  const importId = crypto.randomUUID();
  const { original } = await disconnectOnReplay(url, importId);
  answers({ "content-disposition": 'attachment; filename="still.png"' });
  const resumed = importUrl(url, undefined, undefined, importId);
  expect((await original).body.error.code).toBe("download_cancelled");
  const { status, body } = await resumed;
  expect(status).toBe(201);
  expect(body.media).toMatchObject({ name: "still.png", importId });
  expect(stored()).toEqual([body.media.path]);
});

it("discards a cancelled download's saved bytes when no other window is resuming it", async () => {
  const { ctx } = workspace;
  const importId = randomUUID(), url = "https://media.example/cancel.png";
  const revision = { etag: '"original"', total: bytes.length };
  ctx.paths.ensureProject(project.id);
  writeFileSync(join(ctx.paths.media(project.id), `.url-${importId}.part`), bytes.subarray(0, 2));
  persistUrlImport(ctx, { projectId: project.id, importId, url, revision });
  releaseUrlImport(ctx, importId);
  const stop = new AbortController();
  vi.mocked(downloadImport).mockImplementationOnce(async () => {
    stop.abort();
    throw stop.signal.reason;
  });
  const { body } = await importUrl(url, undefined, stop.signal, importId);
  expect(body.error.code).toBe("download_cancelled");
  expect(ctx.db.prepare("SELECT 1 FROM url_imports WHERE id = ?").get(importId)).toBeUndefined();
  expect(stored()).toEqual([]);
});

it("hands the existing revision and consent to a waiting window when the first connection closes", async () => {
  const { ctx } = workspace;
  const importId = randomUUID(), url = "https://media.example/hand-off.png";
  const job = { projectId: project.id, importId, url, revision: { etag: '"original"', total: bytes.length }, cloudConsent: "captured" };
  ctx.paths.ensureProject(project.id);
  writeFileSync(join(ctx.paths.media(project.id), `.url-${importId}.part`), bytes.subarray(0, 2));
  persistUrlImport(ctx, job);
  releaseUrlImport(ctx, importId);
  const { original } = await disconnectOnReplay(url, importId);
  answers({ "content-range": `bytes 2-${bytes.length - 1}/${bytes.length}`, etag: job.revision.etag }, (async function* () {
    const row = ctx.db.prepare("SELECT json FROM url_imports WHERE id = ?").get(importId) as { json: string };
    expect(JSON.parse(row.json)).toEqual(job);
    yield bytes.subarray(2);
  })()).statusCode = 206;
  const replay = importUrl(url, undefined, undefined, importId);
  expect((await original).body.error.code).toBe("download_cancelled");
  expect((await replay).status).toBe(201);
  expect(vi.mocked(downloadImport).mock.calls.map(call => call.slice(2))).toEqual([[2, job.revision.etag], [2, job.revision.etag]]);
});

it("turns a Google Drive share link into its direct download and leaves any other address alone", () => {
  const direct = "https://drive.google.com/uc?export=download&id=1AbC-d_9&confirm=t";
  expect(normalizeImportUrl("https://drive.google.com/file/d/1AbC-d_9/view?usp=sharing")).toBe(direct);
  expect(normalizeImportUrl("https://drive.google.com/open?id=1AbC-d_9&authuser=0")).toBe(direct);
  expect(normalizeImportUrl("https://media.example/drive.google.com.mp4?id=3")).toBe("https://media.example/drive.google.com.mp4?id=3");
});

it("stores a downloaded file under the name the server gave, with the hash of the bytes received", async () => {
  const res = answers({ "content-disposition": "attachment; filename=\"fallback.png\"; filename*=UTF-8''Caf%C3%A9%20title.PNG" });
  const importId = crypto.randomUUID();
  const url = "https://drive.google.com/file/d/1AbC/view";
  const { status, body } = await importUrl(url, undefined, undefined, importId);
  expect(status).toBe(201);
  expect(vi.mocked(downloadImport).mock.calls[0]![0].href).toBe("https://drive.google.com/uc?export=download&id=1AbC&confirm=t");
  expect(body.media).toMatchObject({ importId, name: "Café title.PNG", kind: "image", status: "ingesting",
    hash: createHash("sha256").update(bytes).digest("hex"), path: `${body.media.id}.png` });
  // Only the finished file is left: the part it was written to is gone, and the connection is closed.
  expect(stored()).toEqual([`${body.media.id}.png`]);
  expect(readFileSync(join(workspace.ctx.paths.media(project.id), body.media.path))).toEqual(bytes);
  expect(res.destroyed).toBe(true);
  expect((await importUrl(url, undefined, undefined, importId)).body.media.id).toBe(body.media.id);
  expect(downloadImport).toHaveBeenCalledTimes(1);
});

it("keeps a server's file name as sent when it isn't percent-encoding", async () => {
  // "100% done.mp4" can't be decoded as a URI component. The name is still the name.
  answers({ "content-disposition": "attachment; filename=\"100% done.png\"" });
  const { status, body } = await importUrl("https://media.example/get?id=7");
  expect(status).toBe(201);
  expect(body.media.name).toBe("100% done.png");
  expect(lines.filter(line => line.startsWith("[error]"))).toEqual([]);
});

it("names a download after the address, without its percent-escapes, when the server gives no name, and after the editor's when they chose one", async () => {
  answers();
  expect((await importUrl("https://media.example/clips/intro.final.png?sig=abc")).body.media).toMatchObject({ name: "intro.final.png" });
  answers();
  const cafe = (await importUrl("https://media.example/clips/Caf%C3%A9%20title%20card.png?sig=abc")).body.media;
  expect(cafe).toMatchObject({ name: "Café title card.png", path: `${cafe.id}.png` });
  answers();
  const escapedDot = (await importUrl("https://media.example/clips/intro%2Emp4?sig=abc")).body.media;
  expect(escapedDot).toMatchObject({ name: "intro.mp4", path: `${escapedDot.id}.mp4` });
  answers();
  expect((await importUrl("https://media.example/clips/intro%252Emp4")).body.media.name).toBe("download");
  // "%zz" isn't an escape, so the name stays as the address spells it.
  answers();
  expect((await importUrl("https://media.example/clips/100%25%20done%zz.png")).body.media).toMatchObject({ name: "100%25%20done%zz.png" });
  // A path's "+" is a plus, not a space.
  answers();
  expect((await importUrl("https://media.example/clips/a+b.png")).body.media).toMatchObject({ name: "a+b.png" });
  answers();
  // No extension in the address: nothing says what kind of file it is.
  const bare = (await importUrl("https://media.example/get")).body.media;
  expect(bare).toMatchObject({ name: "download", path: `${bare.id}.bin` });
  answers({ "content-disposition": "attachment; filename=\"server.png\"" });
  expect((await importUrl("https://media.example/get", "Logo.webp")).body.media).toMatchObject({ name: "Logo.webp" });
  expect(lines.filter(line => line.startsWith("[error]"))).toEqual([]);
});

it("answers 400 with the reason when the address can't be reached, and when it isn't one Scarlet downloads", async () => {
  vi.mocked(downloadImport).mockRejectedValueOnce(Object.assign(new Error("getaddrinfo ENOTFOUND media.example"), { code: "ENOTFOUND" }));
  const unreachable = await importUrl("https://media.example/clip.mp4");
  expect(unreachable.status).toBe(400);
  expect(unreachable.body.error).toEqual({ code: "download_failed", message: "Couldn’t download that URL: getaddrinfo ENOTFOUND media.example" });
  expect(lines.filter(line => line.startsWith("[error]"))).toEqual([]);

  vi.mocked(downloadImport).mockRejectedValueOnce(badRequest("invalid_url", "the media URL must resolve to a public address"));
  const local = await importUrl("http://localhost/clip.mp4");
  expect(local.status).toBe(400);
  expect(local.body.error).toEqual({ code: "invalid_url", message: "the media URL must resolve to a public address" });
  expect(stored()).toEqual([]);
});

it("removes what it had written when a download breaks off part-way", async () => {
  const res = answers({}, (async function* () { yield bytes; throw new Error("socket hang up"); })());
  const { status } = await importUrl("https://media.example/clip.png");
  expect(status).toBeGreaterThanOrEqual(400);
  expect(stored()).toEqual([]);
  expect(res.destroyed).toBe(true);
  expect(workspace.ctx.repos.projects.listMedia(project.id)).toEqual([]);
});

it("removes the copied original and rolls back its library row if saving the import fails", async () => {
  const { projects } = workspace.ctx.repos;
  vi.spyOn(projects, "touch").mockImplementationOnce(() => { throw new Error("database or disk is full"); });
  answers();
  expect(await importUrl("https://media.example/clip.png")).toMatchObject({ status: 507, body: { error: { code: "insufficient_space" } } });
  expect(stored()).toEqual([]);
  expect(projects.listMedia(project.id)).toEqual([]);
  answers();
  expect((await importUrl("https://media.example/clip.png")).status).toBe(201);
  expect(stored()).toHaveLength(1);
});

it("discards downloaded footage if the project moved to Trash before the copy finished", async () => {
  const { projects } = workspace.ctx.repos;
  answers({}, (async function* () {
    yield bytes;
    // Another instance trashed the project before this instance's next change check.
    projects.softDelete(project.id);
  })());
  expect((await importUrl("https://media.example/clip.png")).status).toBe(404);
  expect(stored()).toEqual([]);
  expect(projects.listMedia(project.id)).toEqual([]);
});

it("resumes a keyed URL download via HTTP Range after a mid-stream disconnect without restarting from byte zero", async () => {
  const importId = "11111111-1111-4111-8111-111111111111";
  const split = 7;
  const part1 = bytes.subarray(0, split);
  const part2 = bytes.subarray(split);
  const ranges: Array<number | undefined> = [];
  vi.mocked(downloadImport).mockImplementation(async (_url, _signal, rangeFrom) => {
    ranges.push(rangeFrom);
    if (!rangeFrom) {
      return Object.assign(Readable.from((async function* () {
        yield part1;
        throw new Error("socket hang up");
      })()), { statusCode: 200, headers: { "content-length": String(bytes.length), etag: '"take-one"' } }) as unknown as IncomingMessage;
    }
    return Object.assign(Readable.from([part2]), {
      statusCode: 206,
      headers: { "content-range": `bytes ${split}-${bytes.length - 1}/${bytes.length}`, "content-length": String(part2.length) },
    }) as unknown as IncomingMessage;
  });

  const { status, body } = await importUrl("https://media.example/resumed.png", undefined, undefined, importId);
  expect(status).toBe(201);
  expect(ranges).toEqual([undefined, split]);
  expect(vi.mocked(downloadImport).mock.calls[1]![3]).toBe('"take-one"');
  expect(body.media.importId).toBe(importId);
  expect(readFileSync(join(workspace.ctx.paths.media(project.id), body.media.path))).toEqual(bytes);
  expect(stored()).toEqual([body.media.path]);
});

it("continues capped ranges after recovering a keyed download, even when more replies than retries are needed", async () => {
  const { ctx } = workspace;
  const importId = crypto.randomUUID();
  ctx.paths.ensureProject(project.id);
  const dir = ctx.paths.media(project.id);
  writeFileSync(join(dir, `.url-${importId}.part`), bytes.subarray(0, 2));
  const revision = { etag: '"recording"', total: bytes.length };
  persistUrlImport(ctx, { projectId: project.id, importId, url: "https://media.example/recovered.png", revision });
  releaseUrlImport(ctx, importId);
  sweepLeftovers(ctx, Date.now() + 2 * 86_400_000);
  const offsets = [];
  for (let from = 2; from < bytes.length; from += 3) {
    offsets.push(from);
    const to = Math.min(bytes.length, from + 3);
    answers({ "content-range": `bytes ${from}-${to - 1}/${bytes.length}`, etag: revision.etag },
      [bytes.subarray(from, to)]).statusCode = 206;
  }
  await recoverUrlImports(ctx);
  while (ctx.pending.size) await Promise.allSettled([...ctx.pending]);
  expect(vi.mocked(downloadImport).mock.calls.map(call => call[2])).toEqual(offsets);
  expect(vi.mocked(downloadImport).mock.calls.every(call => call[3] === revision.etag)).toBe(true);
  const media = ctx.repos.projects.importedMedia(project.id, importId)!;
  expect(media.name).toBe("recovered.png");
  expect(media.hash).toBe(createHash("sha256").update(bytes).digest("hex"));
  expect(readFileSync(join(dir, media.path))).toEqual(bytes);
  expect(stored()).toEqual([media.path]);
});

it("starts over for an old partial that has no strong validator", async () => {
  const importId = crypto.randomUUID();
  workspace.ctx.paths.ensureProject(project.id);
  const dir = workspace.ctx.paths.media(project.id);
  writeFileSync(join(dir, `.url-${importId}.part`), "another recording");
  answers();
  const { status, body } = await importUrl("https://media.example/new.png", undefined, undefined, importId);
  expect(status).toBe(201);
  expect(vi.mocked(downloadImport).mock.calls[0]![2]).toBeUndefined();
  expect(readFileSync(join(dir, body.media.path))).toEqual(bytes);
  expect(stored()).toEqual([body.media.path]);
});

it.each(["tag", "total"])("discards the prefix when the file's %s changes during an import", async what => {
  answers({ etag: '"first"', "content-range": "bytes 0-2/6" }, [Buffer.from("old")]).statusCode = 206;
  answers({ etag: what === "tag" ? '"second"' : '"first"', "content-range": what === "tag" ? "bytes 3-5/6" : "bytes 3-5/7" },
    [Buffer.from("end")]).statusCode = 206;
  const importId = crypto.randomUUID();
  answers({}, (async function* () {
    // A crash while downloading the new untagged version must not leave a usable validator for the old one.
    expect(workspace.ctx.db.prepare("SELECT json_extract(json, '$.revision') AS revision FROM url_imports WHERE id = ?")
      .get(importId)).toEqual({ revision: null });
    yield bytes;
  })());
  const { status, body } = await importUrl("https://media.example/revision.png", undefined, undefined, importId);
  expect(status).toBe(201);
  expect(vi.mocked(downloadImport).mock.calls.map(call => call[2])).toEqual([undefined, 3, undefined]);
  expect(readFileSync(join(workspace.ctx.paths.media(project.id), body.media.path))).toEqual(bytes);
});

it.each(["bytes 5-7/8", "bytes 0-3/3", "bytes 0-2/*", "bytes 0-3/4", "bytes 0-1/4", "invalid"])(
  "never probes or saves an inconsistent range %s", async range => {
    answers({ "content-range": range, etag: '"take"' }, [Buffer.from("abc")]).statusCode = 206;
    expect(await importUrl("https://media.example/clip.wav", undefined, undefined, crypto.randomUUID()))
      .toMatchObject({ status: 400, body: { error: { code: "download_incomplete" } } });
    expect(workspace.ctx.render.probeMedia).not.toHaveBeenCalled();
    expect(stored()).toEqual([]);
  });

it("refuses to combine a capped response with a weak validator", async () => {
  answers({ etag: 'W/"weak"', "content-range": "bytes 0-2/8" }, [Buffer.from("abc")]).statusCode = 206;
  expect(await importUrl("https://media.example/clip", undefined, undefined, crypto.randomUUID()))
    .toMatchObject({ status: 400, body: { error: { code: "download_incomplete" } } });
  expect(stored()).toEqual([]);
  expect(workspace.ctx.render.probeMedia).not.toHaveBeenCalled();
});
