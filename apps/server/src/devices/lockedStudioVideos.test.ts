import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import type { LibraryMediaResponse } from "@scarlet/shared";
import { createProject, type MediaAsset } from "@scarlet/timeline";
import { createApp } from "../app.js";
import { accessToken } from "../auth.js";
import { ffmpeg } from "../render/ffmpeg.js";
import { removeTrashed } from "../services/trash.js";
import { boundedVideoAccess } from "../services/videoFolderAccess.js";
import { defaultVideoFolder } from "../services/videoFolders.js";
import { PEER_HEADER } from "./origin.js";
import { requestedVideo } from "./videoRequests.js";

// On the locked Studio, stat and realpath still returned. Opening Movies or its files did not.
const stalled = vi.hoisted(() => ({ folder: "", file: "", gate: Promise.withResolvers<void>() }));
vi.mock("node:fs/promises", async real => {
  const fs = await real<typeof import("node:fs/promises")>();
  return {
    ...fs,
    async readdir(...args: Parameters<typeof fs.readdir>) {
      if (String(args[0]) === stalled.folder) await stalled.gate.promise;
      return fs.readdir(...args);
    },
    async copyFile(...args: Parameters<typeof fs.copyFile>) {
      if (String(args[0]) === stalled.file) await stalled.gate.promise;
      return fs.copyFile(...args);
    },
    async open(...args: Parameters<typeof fs.open>) {
      if (String(args[0]) === stalled.file) await stalled.gate.promise;
      return fs.open(...args);
    },
  };
});

async function withinDeadline<T>(action: string, work: T | Promise<T>): Promise<T> {
  const deadline = Promise.withResolvers<never>();
  const timer = setTimeout(() => deadline.reject(new Error(action + " is still waiting for Movies")), 5_000);
  try { return await Promise.race([work, deadline.promise]); }
  finally { clearTimeout(timer); }
}

async function previousTransfer() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "scarlet-locked-studio-")));
  const { app, ctx } = createApp({ dataDir: join(root, "library"), env: { HOME: join(root, "home") }, log() {} });
  const peer = { Authorization: `Bearer ${accessToken(ctx)}`, [PEER_HEADER]: "1" };
  onTestFinished(async () => {
    stalled.gate.resolve();
    vi.restoreAllMocks();
    await ctx.close();
    rmSync(root, { recursive: true, force: true });
  });

  ctx.repos.settings.update({ mediaStorage: "copy", transcription: { provider: "none" } });
  const source = ctx.repos.projects.insert(createProject("Old edit"));
  const clip = join(root, "Take.mp4");
  await ffmpeg(["-f", "lavfi", "-i", "color=size=160x90:d=1", "-c:v", "libx264", "-y", clip]);
  const bytes = readFileSync(clip);
  const form = new FormData();
  form.append("file", new Blob([bytes], { type: "video/mp4" }), "Take.mp4");
  const upload = await app.request(`/api/projects/${source.id}/media`, { method: "POST", headers: peer, body: form });
  expect(upload.status).toBe(201);
  const original = ctx.repos.projects.listMedia(source.id)[0]!;
  expect(original.hash).toBeTruthy();
  expect(original.storage).not.toBe("linked");
  // Transfers made before fingerprint stamps were recorded still need a verified fallback.
  if (original.fingerprintStamp) ctx.repos.projects.putMedia(source.id, { ...original, fingerprintStamp: undefined }, "ready");
  const privateFile = join(ctx.paths.media(source.id), original.path);
  const folder = realpathSync.native(defaultVideoFolder(ctx));
  const sharedFile = join(folder, "Take.mp4");
  expect(readFileSync(sharedFile)).toEqual(bytes);
  ctx.repos.projects.softDelete(source.id);
  ctx.repos.settings.update({ mediaStorage: "link" });

  const blockMovies = () => Object.assign(stalled, { folder, file: sharedFile, gate: Promise.withResolvers<void>() });
  const rawList = () => withinDeadline("Remote video picker", app.request("/api/storage/media", { headers: peer }));
  const list = async () => {
    const listing = await rawList();
    expect(listing.status).toBe(200);
    const body = await listing.json() as LibraryMediaResponse;
    expect(body.projects).toEqual([]);
    expect(JSON.stringify(body)).not.toContain(JSON.stringify(root).slice(1, -1));
    return body.folderVideos!;
  };
  return { root, app, ctx, peer, bytes, source, original, sharedFile, privateFile, clip, rawList, list, blockMovies };
}

it("lets a linked editor browse, preview and import previous transfers while the Studio cannot open Movies", async () => {
  const { root, app, ctx, peer, bytes, source, original, privateFile, clip, list, blockMovies } = await previousTransfer();
  const extra = join(root, "Other footage");
  mkdirSync(extra);
  copyFileSync(clip, join(extra, "Second.mp4"));
  ctx.repos.settings.update({ remoteVideoFolders: [extra] });
  blockMovies();
  const videos = await list();
  expect(videos).toHaveLength(2);
  expect(videos).toContainEqual(expect.objectContaining({ name: "Second.mp4", folderName: "Other footage" }));
  const take = videos.find(video => video.name === "Take.mp4")!;
  expect(take).toMatchObject({ isDefaultFolder: true, hash: original.hash });
  const frame = vi.spyOn(ctx.render, "extractFrame");
  const preview = await withinDeadline("Thumbnail", app.request(`/api/storage/folder-videos/${take.id}/frame`, { headers: peer }));
  expect(preview.status).toBe(200);
  expect(preview.headers.get("content-type")).toBe("image/jpeg");
  expect(frame.mock.calls[0]?.[0]).toBe(privateFile);
  const chosen = await withinDeadline("Copy to this computer", requestedVideo(ctx, {
    source: "folder", id: take.id, importId: crypto.randomUUID(),
  }));
  expect(chosen).toEqual({ path: privateFile, name: "Take.mp4" });

  const dest = ctx.repos.projects.insert(createProject("New edit"));
  const imported = await withinDeadline("Remote video import", app.request(`/api/projects/${dest.id}/media/import`, {
    method: "POST", headers: { ...peer, "content-type": "application/json" },
    body: JSON.stringify({ folderVideoId: take.id, importId: crypto.randomUUID() }),
  }));
  expect(imported.status, await imported.clone().text()).toBe(201);
  const { media } = await imported.json() as { media: MediaAsset };
  expect(media.name).toBe("Take.mp4");
  expect(media.storage).not.toBe("linked");
  await removeTrashed(ctx, ctx.repos.projects.listDeleted(), false, { force: true });
  expect(existsSync(ctx.paths.media(source.id))).toBe(false);
  expect(readFileSync(join(ctx.paths.media(dest.id), media.path))).toEqual(bytes);
});

it.each(["renamed", "replaced", "corrupted copy"])("does not serve stale bytes after a transfer changes (%s)", async change => {
  const { root, ctx, sharedFile, privateFile, bytes, rawList, list, blockMovies } = await previousTransfer();
  const [take] = await list();
  blockMovies();
  if (change === "renamed") renameSync(sharedFile, sharedFile + ".moved");
  if (change === "replaced") appendFileSync(sharedFile, "different file");
  if (change === "corrupted copy") writeFileSync(privateFile, Buffer.alloc(bytes.length));
  const request = requestedVideo(ctx, { source: "folder", id: take!.id, importId: crypto.randomUUID() });
  await expect(withinDeadline("Recheck selection", request)).rejects.toMatchObject({
    status: expect.toSatisfy((status: number) => status === 404 || status === 503),
  });
  if (change !== "corrupted copy") {
    // There is nothing else to show. A stalled folder cannot establish that the library is empty.
    const reply = await rawList();
    expect(reply.status).toBe(503);
    const body = await reply.text();
    expect(JSON.parse(body)).toMatchObject({ error: { code: "video_folder_unavailable" } });
    expect(body).not.toContain(take!.name);
    expect(body).not.toContain(take!.id);
    expect(body).not.toContain(JSON.stringify(root).slice(1, -1));
  }
});

it("still resolves a previous transfer after repeated stalled reads consume every file slot", async () => {
  const { ctx, list, blockMovies, privateFile } = await previousTransfer();
  const { gate } = blockMovies();
  await Promise.all(Array.from({ length: 4 }, (_, i) =>
    boundedVideoAccess(ctx, "busy:" + i, () => gate.promise, { timeoutMs: 20 })));
  const [take] = await list();
  const result = await requestedVideo(ctx, { source: "folder", id: take!.id, importId: crypto.randomUUID() });
  expect(result.path).toBe(privateFile);
});

it("does not return an older take if the shared recording was replaced with the same size and modification time", async () => {
  const { sharedFile, bytes, rawList, blockMovies } = await previousTransfer();
  const before = statSync(sharedFile);
  writeFileSync(sharedFile, Buffer.alloc(bytes.length));
  utimesSync(sharedFile, before.atimeMs / 1000, before.mtimeMs / 1000);
  blockMovies();
  expect((await rawList()).status).toBe(503);
});


it("recovers a recording indexed by an earlier release without either change stamp", async () => {
  const { ctx, privateFile, list, blockMovies } = await previousTransfer();
  ctx.db.exec("UPDATE folder_video_meta SET ctime_ms = NULL");
  blockMovies();
  const [take] = await list();
  const selected = await requestedVideo(ctx, { source: "folder", id: take!.id, importId: crypto.randomUUID() });
  expect(selected.path).toBe(privateFile);
});
