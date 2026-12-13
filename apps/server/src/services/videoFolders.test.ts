import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ATTEMPT_HEADER, TASK_HEADER } from "@scarlet/shared";
import { createProject } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken } from "../auth.js";
import { PEER_HEADER } from "../devices/origin.js";
import { ffmpeg } from "../render/ffmpeg.js";
import { createTask, saveTask } from "./tasks.js";
import { defaultVideoFolder, defaultVideoFolderFor, listFolderVideos, mirrorMovedProjectVideos, resolveFolderVideo, saveTransferredVideoToDefaultFolder, standardVideoFoldersFor, writeFolderVideoMeta } from "./videoFolders.js";
import * as copies from "./steadyCopy.js";

let sandbox: string;
let homeDir: string;
let dataDir: string;
let workspace: ScarletApp;

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), "scarlet-video-folders-test-"));
  homeDir = join(sandbox, "home");
  dataDir = join(sandbox, "data");
  mkdirSync(join(homeDir, "Movies", "Scarlet"), { recursive: true });
  mkdirSync(join(homeDir, "Downloads"), { recursive: true });
  mkdirSync(join(homeDir, "Desktop"), { recursive: true });
  mkdirSync(join(homeDir, "Videos", "Scarlet"), { recursive: true });
  workspace = createApp({ dataDir, env: { HOME: homeDir }, log: () => {} });
});

afterEach(async () => {
  if (!workspace.ctx.shutdown.aborted) await workspace.ctx.close();
  rmSync(sandbox, { recursive: true, force: true });
});

const authHeaders = () => ({ Authorization: `Bearer ${accessToken(workspace.ctx)}` });
const peerHeaders = () => ({ ...authHeaders(), [PEER_HEADER]: "1" });

async function makeClip(target: string, color = "blue") {
  await ffmpeg(["-f", "lavfi", "-i", `color=${color}:size=160x90:d=1`, "-c:v", "libx264", "-y", target]);
}

it("uses Movies/Scarlet on macOS and Videos/Scarlet on Windows and Linux", () => {
  expect(defaultVideoFolderFor("/Users/alex", "darwin")).toBe(join("/Users/alex", "Movies", "Scarlet"));
  expect(defaultVideoFolderFor("/home/alex", "linux")).toBe(join("/home/alex", "Videos", "Scarlet"));
  expect(defaultVideoFolderFor("C:\\Users\\alex", "win32")).toBe(join("C:\\Users\\alex", "Videos", "Scarlet"));

  expect(standardVideoFoldersFor("/Users/alex", "darwin").map(f => f.name)).toEqual(["Movies", "Downloads", "Desktop"]);
  expect(standardVideoFoldersFor("/home/alex", "linux").map(f => f.name)).toEqual(["Videos", "Downloads", "Desktop"]);
});

it("keeps the imported original when the video folder has no room for a second copy", async () => {
  const { ctx } = workspace;
  const source = join(dataDir, "arrived.mp4");
  writeFileSync(source, "recording");
  ctx.options.env!.SCARLET_MIN_FREE_BYTES = "9999999999999999";
  const clone = vi.spyOn(copies, "tryCloneFile").mockResolvedValue(false);
  try {
    const result = await saveTransferredVideoToDefaultFolder(ctx, source, { name: "arrived.mp4", allowMove: false,
      probe: { kind: "video", formatName: "mov,mp4", width: 160, height: 90, duration: 1, hasAudio: false } });
    expect(clone).toHaveBeenCalledOnce();
    expect(result).toBeUndefined();
    expect(existsSync(source)).toBe(true);
    expect(readdirSync(defaultVideoFolder(ctx))).toEqual([]);
  } finally { clone.mockRestore(); }
});

it("saves videos transferred from a linked computer into Scarlet's default video folder, deduplicates by hash, and keeps them after project deletion", async () => {
  const { ctx } = workspace;
  const project = ctx.repos.projects.insert(createProject("Draft"));
  const clipA = join(sandbox, "Crypto2.mp4");
  const clipB = join(sandbox, "Crypto2_v2.mp4");
  await makeClip(clipA, "blue");
  await makeClip(clipB, "red");

  const uploadRemote = async (filePath: string, fileName: string) => {
    const bytes = await import("node:fs/promises").then(fs => fs.readFile(filePath));
    const fd = new FormData();
    fd.append("file", new Blob([bytes], { type: "video/mp4" }), fileName);
    return workspace.app.request(`/api/projects/${project.id}/media`, {
      method: "POST",
      headers: peerHeaders(),
      body: fd,
    });
  };

  // First transfer lands in Scarlet's default video folder.
  const firstRes = await uploadRemote(clipA, "Crypto2.mp4");
  expect(firstRes.status).toBe(201);
  const transferred = ctx.repos.projects.listMedia(project.id)[0]!;
  if (transferred.storage !== "linked") expect(transferred.fingerprintStamp?.size).toBe((await stat(clipA)).size);
  const defFolder = defaultVideoFolder(ctx);
  expect(existsSync(join(defFolder, "Crypto2.mp4"))).toBe(true);

  // Re-sending the exact same bytes does not create a duplicate "Crypto2 (2).mp4".
  const dupRes = await uploadRemote(clipA, "Crypto2.mp4");
  expect(dupRes.status).toBe(201);
  expect(readdirSync(defFolder).filter(f => !f.startsWith("."))).toEqual(["Crypto2.mp4"]);

  // Sending a different video with the same filename gets a unique suffix without overwriting.
  const secondRes = await uploadRemote(clipB, "Crypto2.mp4");
  expect(secondRes.status).toBe(201);
  expect(readdirSync(defFolder).filter(f => !f.startsWith(".")).sort()).toEqual(["Crypto2 (2).mp4", "Crypto2.mp4"]);

  // Trashing the original project still leaves the transferred videos available in /api/storage/media folderVideos.
  ctx.repos.projects.softDelete(project.id);
  const listingRes = await workspace.app.request("/api/storage/media", { headers: peerHeaders() });
  expect(listingRes.status).toBe(200);
  const body = await listingRes.json() as { projects: unknown[]; folderVideos: Array<{ id: string; name: string; folderName: string; isDefaultFolder?: boolean; duration?: number }> };
  expect(body.projects).toEqual([]);
  expect(body.folderVideos.map(v => v.name).sort()).toEqual(["Crypto2 (2).mp4", "Crypto2.mp4"]);
  expect(body.folderVideos.every(v => v.folderName === "Scarlet" && v.isDefaultFolder)).toBe(true);
  // Paths never leak in the response.
  expect(JSON.stringify(body)).not.toContain(homeDir);
  expect(JSON.stringify(body)).not.toContain(sandbox);
});

it("mirrors only verified movies with matching video names from a transferred project", async () => {
  const { ctx } = workspace;
  const project = ctx.repos.projects.insert(createProject("Transferred"));
  ctx.paths.ensureProject(project.id);
  const root = ctx.paths.media(project.id);
  for (const [id, name] of [["bad", "Unrecognized.mp4"], ["other", "Other.txt"], ["wrong", "Wrong.avi"], ["good", "Interview.MP4"]] as const) {
    const path = id + ".mp4";
    if (id === "bad") writeFileSync(join(root, path), "ordinary text");
    else await makeClip(join(root, path));
    ctx.repos.projects.putMedia(project.id, { id, path, kind: "video", name }, "ready");
  }
  const hashes = new Map([["media/good.mp4", "measured-by-receiver"]]);
  await mirrorMovedProjectVideos(ctx, project.id, hashes);
  await mirrorMovedProjectVideos(ctx, project.id, hashes);
  expect(readdirSync(defaultVideoFolder(ctx))).toEqual(["Interview.MP4"]);
  expect(readdirSync(root).sort()).toEqual(["bad.mp4", "good.mp4", "other.mp4", "wrong.mp4"]);
});

it("lists videos from enabled extra folders, serves thumbnails, imports by folderVideoId, and enforces folder boundaries and guards", async () => {
  const { ctx } = workspace;
  const defFolder = defaultVideoFolder(ctx);
  const downloads = join(homeDir, "Downloads");
  const secretDir = join(sandbox, "secret");
  mkdirSync(secretDir, { recursive: true });

  const defaultClip = join(defFolder, "Studio_Take.mp4");
  const downloadClip = join(downloads, "Screen_Demo.mp4");
  const secretClip = join(secretDir, "Private.mp4");
  await makeClip(defaultClip, "blue");
  await makeClip(downloadClip, "green");
  await makeClip(secretClip, "yellow");

  // Non-video and TypeScript files must be ignored, and symlinks pointing outside allowed folders must be ignored.
  writeFileSync(join(downloads, "notes.txt"), "hello");
  writeFileSync(join(downloads, "index.ts"), "export const x = 1;\n");
  symlinkSync(secretClip, join(downloads, "escape.mp4"));

  // Initially only Scarlet's default video folder is scanned.
  const initial = await listFolderVideos(ctx);
  expect(initial.map(v => v.name)).toEqual(["Studio_Take.mp4"]);

  // Enabling Downloads exposes Screen_Demo.mp4 while ignoring notes.txt, index.ts, and the symlink escape.
  const patchRes = await workspace.app.request("/api/settings", {
    method: "PATCH",
    headers: { ...authHeaders(), "content-type": "application/json" },
    body: JSON.stringify({ remoteVideoFolders: [downloads, defFolder, downloads] }),
  });
  expect(patchRes.status).toBe(200);
  // Default folder is always included so it is deduplicated out of remoteVideoFolders.
  expect((await patchRes.json() as { settings: { remoteVideoFolders: string[] } }).settings.remoteVideoFolders).toEqual([downloads]);

  const expanded = await listFolderVideos(ctx);
  expect(expanded.map(v => ({ name: v.name, folderName: v.folderName })).sort((a, b) => a.name.localeCompare(b.name))).toEqual([
    { name: "Screen_Demo.mp4", folderName: "Downloads" },
    { name: "Studio_Take.mp4", folderName: "Scarlet" },
  ]);

  const dlVideo = expanded.find(v => v.name === "Screen_Demo.mp4")!;
  expect(dlVideo.duration).toBeGreaterThan(0);

  // Thumbnail endpoint returns a valid JPEG frame.
  const thumbRes = await workspace.app.request(`/api/storage/folder-videos/${dlVideo.id}/frame?w=120`, { headers: authHeaders() });
  expect(thumbRes.status).toBe(200);
  expect(thumbRes.headers.get("content-type")).toBe("image/jpeg");
  const thumbBytes = new Uint8Array(await thumbRes.arrayBuffer());
  expect(thumbBytes[0]).toBe(0xff);
  expect(thumbBytes[1]).toBe(0xd8);

  // Importing by folderVideoId works cleanly and idempotently, and blocks agent requests.
  const dest = ctx.repos.projects.insert(createProject("New Project"));
  const importId = crypto.randomUUID();
  const importedRes = await workspace.app.request(`/api/projects/${dest.id}/media/import`, {
    method: "POST",
    headers: { ...authHeaders(), "content-type": "application/json" },
    body: JSON.stringify({ folderVideoId: dlVideo.id, importId }),
  });
  expect(importedRes.status).toBe(201);
  const { media } = await importedRes.json() as { media: { id: string; name: string; width: number; height: number } };
  expect(media).toMatchObject({ name: "Screen_Demo.mp4", width: 160, height: 90 });

  const repeatRes = await workspace.app.request(`/api/projects/${dest.id}/media/import`, {
    method: "POST",
    headers: { ...authHeaders(), "content-type": "application/json" },
    body: JSON.stringify({ folderVideoId: dlVideo.id, importId }),
  });
  expect(repeatRes.status).toBe(201);
  expect((await repeatRes.json() as { media: { id: string } }).media.id).toBe(media.id);

  // Agent calls are forbidden from importing folder videos.
  const startedAt = new Date().toISOString();
  const task = createTask(ctx, { projectId: dest.id, kind: "edit", agent: "api", instruction: "edit", createdBy: { type: "scarlet", name: "Scarlet" }, state: "running" });
  saveTask(ctx, { ...task, state: "running", startedAt });
  const agentRes = await workspace.app.request(`/api/projects/${dest.id}/media/import`, {
    method: "POST",
    headers: { ...authHeaders(), "content-type": "application/json", [TASK_HEADER]: task.id, [ATTEMPT_HEADER]: startedAt },
    body: JSON.stringify({ folderVideoId: dlVideo.id }),
  });
  expect(agentRes.status).toBe(403);

  // Disabling Downloads immediately revokes access to dlVideo's opaque id.
  await workspace.app.request("/api/settings", {
    method: "PATCH",
    headers: { ...authHeaders(), "content-type": "application/json" },
    body: JSON.stringify({ remoteVideoFolders: [] }),
  });
  expect(await resolveFolderVideo(ctx, dlVideo.id)).toBeUndefined();
  const revokedThumb = await workspace.app.request(`/api/storage/folder-videos/${dlVideo.id}/frame`, { headers: authHeaders() });
  expect(revokedThumb.status).toBe(404);
  const revokedImport = await workspace.app.request(`/api/projects/${dest.id}/media/import`, {
    method: "POST",
    headers: { ...authHeaders(), "content-type": "application/json" },
    body: JSON.stringify({ folderVideoId: dlVideo.id }),
  });
  expect(revokedImport.status).toBe(404);
});

it("keeps video folder paths local to this computer and validates settings patches", async () => {
  const downloads = join(homeDir, "Downloads");
  const custom = join(sandbox, "Archive Footage");
  mkdirSync(custom, { recursive: true });

  await workspace.app.request("/api/settings", {
    method: "PATCH",
    headers: { ...authHeaders(), "content-type": "application/json" },
    body: JSON.stringify({ remoteVideoFolders: [downloads, custom] }),
  });

  // Local Settings UI gets default, standard, and custom folders.
  const localFolders = await workspace.app.request("/api/settings/video-folders", { headers: authHeaders() });
  expect(localFolders.status).toBe(200);
  const data = await localFolders.json() as {
    defaultFolder: { path: string; name: string; exists: boolean };
    standardFolders: Array<{ name: string; path: string; enabled: boolean }>;
    customFolders: Array<{ name: string; path: string; exists: boolean }>;
  };
  expect(data.defaultFolder).toEqual({ path: defaultVideoFolder(workspace.ctx), name: "Scarlet", exists: true });
  expect(data.standardFolders.find(f => f.name === "Downloads")?.enabled).toBe(true);
  expect(data.standardFolders.find(f => f.name === "Desktop")?.enabled).toBe(false);
  expect(data.customFolders).toEqual([{ name: "Archive Footage", path: custom, exists: true, enabled: true }]);

  // Peer computers cannot read /api/settings/video-folders and never see paths in /api/settings.
  const remoteFolders = await workspace.app.request("/api/settings/video-folders", { headers: peerHeaders() });
  expect(remoteFolders.status).toBe(403);

  const remoteSettings = await workspace.app.request("/api/settings", { headers: peerHeaders() });
  expect(remoteSettings.status).toBe(200);
  expect((await remoteSettings.json() as { settings: { remoteVideoFolders: string[] } }).settings.remoteVideoFolders).toEqual([]);

  // Relative paths and drive roots are refused.
  const badRelative = await workspace.app.request("/api/settings", {
    method: "PATCH",
    headers: { ...authHeaders(), "content-type": "application/json" },
    body: JSON.stringify({ remoteVideoFolders: ["relative/path"] }),
  });
  expect(badRelative.status).toBe(400);

  const badRoot = await workspace.app.request("/api/settings", {
    method: "PATCH",
    headers: { ...authHeaders(), "content-type": "application/json" },
    body: JSON.stringify({ remoteVideoFolders: [process.platform === "win32" ? "C:\\" : "/"] }),
  });
  expect(badRoot.status).toBe(400);
});

it("drops the old transfer hash when probing a replacement file at the same path", async () => {
  const { ctx } = workspace;
  const folder = defaultVideoFolder(ctx);
  const clip = join(folder, "Interview.mp4");
  await makeClip(clip);
  const info = await stat(clip);
  writeFolderVideoMeta(ctx, await realpath(clip), info.size, info.mtimeMs - 1000, { hash: "a".repeat(64), duration: 12 });
  expect((await listFolderVideos(ctx))[0]!.hash).toBeUndefined();
  expect((await listFolderVideos(ctx))[0]!.hash).toBeUndefined();
});

it("keeps the project file available when the optional transfer mirror cannot open its folder", async () => {
  const { ctx } = workspace;
  const source = join(dataDir, "arrived.mp4");
  writeFileSync(source, "recording");
  const gate = Promise.withResolvers<boolean>();
  const clone = vi.spyOn(copies, "tryCloneFile").mockReturnValue(gate.promise);
  try {
    const result = await saveTransferredVideoToDefaultFolder(ctx, source, { name: "arrived.mp4", allowMove: false,
      probe: { kind: "video", formatName: "mov,mp4", width: 160, height: 90, duration: 1, hasAudio: false } });
    expect(result).toBeUndefined();
    expect(existsSync(source)).toBe(true);
    expect(clone).toHaveBeenCalledOnce();
  } finally {
    clone.mockRestore();
    gate.resolve(false);
    await new Promise(resolve => setImmediate(resolve));
    expect(existsSync(source)).toBe(true);
    expect(readdirSync(defaultVideoFolder(ctx))).toEqual([]);
  }
}, 4500);

it("returns discovered videos when probing duration stalls and retries the duration next time", async () => {
  const { ctx } = workspace;
  await makeClip(join(defaultVideoFolder(ctx), "Interview.mp4"));
  const gate = Promise.withResolvers<never>();
  const probe = vi.spyOn(ctx.render, "probeMedia").mockReturnValueOnce(gate.promise);
  try {
    const listing = await listFolderVideos(ctx);
    expect(listing.map(v => v.name)).toEqual(["Interview.mp4"]);
    expect(listing[0]!.duration).toBeUndefined();
    expect(probe.mock.calls[0]?.[1]?.aborted).toBe(true);
    gate.reject(new Error("late failure"));
    await new Promise(resolve => setImmediate(resolve));
    expect((await listFolderVideos(ctx))[0]!.duration).toBeGreaterThan(0);
  } finally {
    gate.reject(new Error("stop"));
    probe.mockRestore();
  }
}, 4000);
