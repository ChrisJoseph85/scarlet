import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProject } from "@scarlet/timeline";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApp, type ScarletApp } from "../app.js";
import * as folders from "../services/videoFolders.js";
import { findLocalMatches } from "./existingMedia.js";
import * as fingerprints from "./fileFingerprints.js";
import { receiveMediaReuse } from "./mediaReuse.js";

// macOS can still return a matching stat and realpath while the first open is blocked.
const locked = vi.hoisted(() => ({ path: "", gate: Promise.withResolvers<void>() }));
vi.mock("node:fs/promises", async original => {
  const fs = await original<typeof import("node:fs/promises")>();
  return {
    ...fs,
    async open(...args: Parameters<typeof fs.open>) {
      if (String(args[0]) === locked.path) await locked.gate.promise;
      return fs.open(...args);
    },
  };
});

let sandbox: string;
let app: ScarletApp;
const bytes = Buffer.from("transferred recording");
const sha256 = createHash("sha256").update(bytes).digest("hex");

beforeEach(() => {
  // Windows can give tmpdir() a short name. Match the native paths used by async filesystem calls.
  sandbox = realpathSync.native(mkdtempSync(join(tmpdir(), "scarlet-reuse-access-")));
  app = createApp({ dataDir: join(sandbox, "data"), env: { HOME: sandbox }, log: () => {} });
});
afterEach(async () => {
  locked.gate.resolve();
  locked.path = "";
  vi.restoreAllMocks();
  await app.ctx.close();
  rmSync(sandbox, { recursive: true, force: true });
});

async function senderQuery() {
  const path = join(sandbox, "sender.mp4");
  writeFileSync(path, bytes);
  const { size, quickHash } = await fingerprints.quickFingerprint(path);
  return { size, quickHash, sha256, name: "take.mp4" };
}

it.each([false, true])("verifies the private copy before touching the Movies mirror (trashed: %s)", async trashed => {
  const { ctx } = app;
  const project = ctx.repos.projects.insert(createProject("First transfer"));
  ctx.paths.ensureProject(project.id);
  const path = join(ctx.paths.media(project.id), "take.mp4");
  writeFileSync(path, bytes);
  // Older transfers can have a hash but no timestamp. Re-read the actual bytes before reuse.
  ctx.repos.projects.putMedia(project.id, { id: "med_take", kind: "video", name: "take.mp4", path: "take.mp4", hash: sha256 }, "ready");
  if (trashed) ctx.repos.projects.softDelete(project.id);
  const folder = folders.defaultVideoFolder(ctx);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "take.mp4"), bytes);
  const checkFolders = vi.spyOn(folders, "allowedVideoFolderRoots");
  const query = await senderQuery();
  expect(await findLocalMatches(ctx, [{ ...query, sha256: undefined }])).toEqual([{ status: "need_hash" }]);
  expect(await findLocalMatches(ctx, [query])).toMatchObject([
    { status: "matched", path: realpathSync.native(path), ownedByProject: true, sha256 },
  ]);
  expect(checkFolders).not.toHaveBeenCalled();
});

it("falls back to upload without late ingestion when the optional folder lookup is stuck", async () => {
  const { ctx } = app;
  const project = ctx.repos.projects.insert(createProject("Waiting for transfer"));
  const folder = folders.defaultVideoFolder(ctx);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "take.mp4"), bytes);
  const roots = await folders.allowedVideoFolderRoots(ctx);
  let resume!: () => void;
  vi.spyOn(folders, "allowedVideoFolderRoots").mockImplementation(() => new Promise(resolve => { resume = () => resolve(roots); }));
  const input = { ...await senderQuery(), projectId: project.id, importId: randomUUID() };
  try {
    expect(await receiveMediaReuse(ctx, input, new AbortController().signal)).toEqual({ status: "missing" });
  } finally {
    resume?.();
  }
  await new Promise(resolve => setImmediate(resolve));
  expect(ctx.repos.projects.listMedia(project.id)).toEqual([]);
}, 5_000);

it("cancels a stalled matching request instead of signaling that upload should start", async () => {
  const controller = new AbortController();
  vi.spyOn(folders, "allowedVideoFolderRoots").mockImplementation(() => {
    controller.abort();
    return new Promise(() => {});
  });
  await expect(findLocalMatches(app.ctx, [await senderQuery()], controller.signal)).rejects.toMatchObject({ name: "AbortError" });
}, 2_000);

it("does not commit to a blocked Movies file even with both fingerprints cached and a matching stat", async () => {
  const { ctx } = app;
  const folder = folders.defaultVideoFolder(ctx);
  const extra = join(sandbox, "External");
  ctx.repos.settings.update({ remoteVideoFolders: [extra] });
  for (const location of [folder, extra]) {
    mkdirSync(location, { recursive: true });
    const path = join(location, "take.mp4");
    writeFileSync(path, bytes);
    const fp = await fingerprints.inspectLocalFile(ctx, path, { knownSha256: sha256 });
    folders.writeFolderVideoMeta(ctx, fp.realPath, fp.size, fp.mtimeMs, { hash: sha256 });
  }
  locked.path = realpathSync.native(join(folder, "take.mp4"));
  locked.gate = Promise.withResolvers<void>();
  const [match] = await findLocalMatches(ctx, [await senderQuery()]);
  expect(match).toMatchObject({ status: "matched", path: realpathSync.native(join(extra, "take.mp4")), sha256 });
}, 5_000);
