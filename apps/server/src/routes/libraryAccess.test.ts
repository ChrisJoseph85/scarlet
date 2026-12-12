import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ATTEMPT_HEADER, TASK_HEADER, type LibraryMediaResponse } from "@scarlet/shared";
import { createProject } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken, editorToken, publishDesktopSession } from "../auth.js";
import { PEER_HEADER } from "../devices/origin.js";
import { ffmpeg } from "../render/ffmpeg.js";
import { waitForLearnPrep } from "../services/learn.js";

let root: string, app: ScarletApp, standalone: string, editor: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "scarlet-library-access-"));
  app = createApp({ dataDir: join(root, "library"), videoDir: join(root, "videos"), env: {}, log: () => {} });
  publishDesktopSession(app.ctx, 41001);
  standalone = JSON.parse(readFileSync(join(app.ctx.paths.root, "desktop-session.json"), "utf8")).token;
  editor = editorToken(app.ctx);
});
afterEach(async () => {
  await app.ctx.close();
  rmSync(root, { recursive: true, force: true });
});

type Headers = Record<string, string>;
const bearer = (token: string) => ({ Authorization: "Bearer " + token });
const peer = () => ({ ...bearer(accessToken(app.ctx)), [PEER_HEADER]: "1" });
const task = () => ({ ...bearer(accessToken(app.ctx)), [TASK_HEADER]: "task" });
const get = (path: string, headers: Headers) => app.app.request("/api" + path, { headers });
const post = (path: string, data: unknown, headers: Headers) => app.app.request("/api" + path, {
  method: "POST", headers: { ...headers, ...(!(data instanceof FormData) && { "Content-Type": "application/json" }) },
  body: data instanceof FormData ? data : JSON.stringify(data),
});

it("checks local library imports before looking at a file, including Learn and style attachments", async () => {
  const { learnSession } = await (await post("/learn", {}, bearer(editor))).json() as { learnSession: { id: string } };
  const { styleGuide } = await (await post("/style-guides", { name: "studio" }, bearer(editor))).json() as { styleGuide: { id: string } };
  const learn = `/learn/${learnSession.id}/videos`;
  const asset = `/style-guides/${styleGuide.id}/assets`;
  const backdrop = `/style-guides/${styleGuide.id}/preview-backdrop`;
  const paths = [learn, asset, backdrop, "/transitions/import", "/luts/import", "/style-guides/import-file", "/kits/inspect", "/kits/import"];
  for (const headers of [bearer(accessToken(app.ctx)), bearer(standalone), task(), { ...bearer(editor), [ATTEMPT_HEADER]: "attempt" }, peer()]) {
    for (const path of paths) {
      const res = await post(path, { path: join(root, "missing"), ...(path === "/kits/import" && { digest: "test" }) }, headers);
      expect.soft(res.status, path).toBe(403);
    }
  }
  const clip = join(root, "reference.mp4");
  await ffmpeg(["-f", "lavfi", "-i", "color=size=160x90:d=1", "-c:v", "libx264", "-y", clip]);
  expect((await post(learn, { path: clip }, bearer(editor))).status).toBe(201);
  expect.soft((await post(learn, { path: clip }, bearer(accessToken(app.ctx)))).status).toBe(403);
  expect.soft((await post(learn, { path: clip }, bearer(standalone))).status).toBe(403);
  await waitForLearnPrep(app.ctx, learnSession.id);
  expect(app.ctx.repos.learnSessions.get(learnSession.id)?.videos).toHaveLength(1);
  expect((await post(backdrop, { path: clip, mode: "image" }, bearer(editor))).status).toBe(200);
  const preview = new FormData();
  preview.append("file", new Blob([readFileSync(clip)], { type: "video/mp4" }), "preview.mp4");
  const { asset: uploaded } = await (await post(asset, preview, bearer(standalone))).json() as { asset: { id: string } };
  expect((await post(backdrop, { assetId: uploaded.id, mode: "image" }, bearer(standalone))).status).toBe(200);
  expect((await post(backdrop, { assetId: uploaded.id, path: clip }, bearer(standalone))).status).toBe(403);
  const file = join(root, "reference.txt");
  writeFileSync(file, "reference");
  expect((await post(asset, { path: file }, task())).status).toBe(403);
  expect((await post(asset + "?token=" + editor, { path: file }, {})).status).toBe(403);
  expect((await post(asset, { path: file }, bearer(editor))).status).toBe(201);
  const upload = new FormData();
  upload.append("file", new Blob(["reference"]), "upload.txt");
  expect((await post(asset, upload, bearer(standalone))).status).toBe(201);
});

it("keeps folder listings and frames in the desktop and its linked viewers, including media URLs", async () => {
  mkdirSync(join(root, "videos"));
  await ffmpeg(["-f", "lavfi", "-i", "color=size=160x90:d=1", "-c:v", "libx264", "-y", join(root, "videos", "clip.mp4")]);
  const project = app.ctx.repos.projects.insert(createProject("Draft"));
  const listing = async (headers: Headers) => (await get("/storage/media", headers)).json() as Promise<LibraryMediaResponse>;
  const { folderVideos } = await listing(bearer(editor));
  expect(folderVideos).toHaveLength(1);
  const path = `/storage/folder-videos/${folderVideos![0]!.id}/frame`;
  expect((await listing(peer())).folderVideos).toEqual(folderVideos);
  expect((await get(path, peer())).status).toBe(200);
  expect((await get(path + "?token=" + editor, {})).status).toBe(200);
  for (const headers of [bearer(standalone), task(), { ...bearer(standalone), [PEER_HEADER]: "1" }]) {
    expect(await listing(headers)).toMatchObject({ projects: [{ id: project.id }], folderVideos: [], canSendVideos: false });
    expect((await get(path, headers)).status).toBe(403);
    expect((await get("/settings/video-folders", headers)).status).toBe(403);
  }
  expect((await get(path + "?token=" + standalone, {})).status).toBe(403);
  await app.ctx.close();
  app = createApp({ dataDir: join(root, "library"), videoDir: join(root, "videos"), env: {}, headless: {}, log: () => {} });
  const headless = bearer(accessToken(app.ctx));
  expect(await listing(headless)).toMatchObject({ projects: [{ id: project.id }], folderVideos: [], canSendVideos: false });
  expect((await get(path, headless)).status).toBe(403);
  expect((await get("/settings/video-folders", headless)).status).toBe(403);
});

it("keeps local model and video folder paths out of settings returned to peers and tools", async () => {
  const paths = { whisperCppPath: join(root, "adapter"), whisperModelPath: join(root, "weights") };
  app.ctx.repos.settings.update({ transcription: paths, remoteVideoFolders: [root] });
  for (const headers of [peer(), task(), bearer(standalone)]) {
    const response = await get("/settings", headers);
    expect(response.status).toBe(200);
    const { settings } = await response.json() as { settings: { transcription: object; remoteVideoFolders: string[] } };
    expect(settings.remoteVideoFolders).toEqual([]);
    expect(settings.transcription).not.toHaveProperty("whisperCppPath");
    expect(settings.transcription).not.toHaveProperty("whisperModelPath");
    expect(settings.transcription).toMatchObject({ localModel: "custom" });
  }
  const saved = await app.app.request("/api/settings", { method: "PATCH", headers: { ...bearer(standalone), "Content-Type": "application/json" },
    body: JSON.stringify({ checkIn: "less" }) });
  expect(saved.status).toBe(200);
  const response = await saved.text();
  expect(response).not.toContain("whisperCppPath");
  expect(response).not.toContain("whisperModelPath");
  expect(JSON.parse(response).settings.remoteVideoFolders).toEqual([]);
  const update = await app.app.request("/api/settings", { method: "PATCH", headers: { ...task(), "Content-Type": "application/json" },
    body: JSON.stringify({ remoteVideoFolders: [] }) });
  expect(update.status).toBe(403);
  expect(await (await get("/settings", bearer(editor))).json()).toMatchObject({ settings: { transcription: paths, remoteVideoFolders: [root] } });
});
