import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { resolveLutFile } from "@scarlet/render";
import type { SavedLut } from "@scarlet/shared";
import { createApp, type ScarletApp } from "./app.js";
import { accessToken, editorToken } from "./auth.js";

let directory: string;
let workspace: ScarletApp;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "scarlet-lut-library-"));
  workspace = createApp({ dataDir: directory, skillsSeedDir: join(directory, "empty-seed"), env: {}, log: () => {} });
});
afterEach(async () => {
  await workspace.ctx.close();
  rmSync(directory, { recursive: true, force: true });
});

const auth = () => ({ Authorization: `Bearer ${accessToken(workspace.ctx)}` });
const cube = ["LUT_3D_SIZE 2", ...Array.from({ length: 8 }, (_, i) => `${i & 1} ${(i >> 1) & 1} ${(i >> 2) & 1}`)].join("\n");
const upload = (name: string, text: string) => {
  const form = new FormData();
  form.append("file", new Blob([text]), name);
  return workspace.app.request("/api/luts/import", { method: "POST", body: form, headers: auth() });
};

it("saves a LUT for every project, lists it, keeps the same file once, and lets a clip's lut effect find it", async () => {
  const saved = await upload("Teal_orange-v2.cube", cube);
  expect(saved.status).toBe(201);
  const { lut } = await saved.json() as { lut: SavedLut };
  expect(lut).toMatchObject({ name: "Teal orange v2", fileName: "Teal_orange-v2.cube" });
  const again = await (await upload("Teal_orange-v2.cube", cube)).json() as { lut: SavedLut };
  expect(again.lut.id).toBe(lut.id);
  const listed = await (await workspace.app.request("/api/luts", { headers: auth() })).json() as { luts: SavedLut[] };
  expect(listed.luts.map(l => l.id)).toEqual([lut.id]);
  // A clip in any project names it by its file, which the renderer looks for among the library's LUTs.
  // Both resolved, as the same file can be written two ways: /var or /private/var on a Mac, RUNNER~1 or runneradmin on Windows.
  const found = resolveLutFile(lut.path, join(directory, "no-project"), workspace.ctx.paths.lutRoots);
  expect(found && realpathSync.native(found)).toBe(realpathSync.native(join(workspace.ctx.paths.luts, lut.path)));
});

it("takes a file from disk by its path in the desktop app, and refuses one that isn't a LUT FFmpeg can read", async () => {
  const onDisk = join(directory, "Sony S-Log3.cube");
  writeFileSync(onDisk, cube);
  const headers = { Authorization: "Bearer " + editorToken(workspace.ctx), "Content-Type": "application/json" };
  const fromPath = await workspace.app.request("/api/luts/import", { method: "POST", body: JSON.stringify({ path: onDisk }), headers });
  expect(fromPath.status).toBe(201);
  const broken = await upload("broken.cube", cube.split("\n").slice(0, 4).join("\n"));
  expect(broken.status).toBe(400);
  expect(await broken.json()).toMatchObject({ error: { code: "bad_lut" } });
  const notLut = join(directory, "notes.txt");
  writeFileSync(notLut, cube);
  expect((await workspace.app.request("/api/luts/import", { method: "POST", body: JSON.stringify({ path: notLut }), headers })).status).toBe(400);
});

it("deletes a saved LUT and its file", async () => {
  const { lut } = await (await upload("look.cube", cube)).json() as { lut: SavedLut };
  expect((await workspace.app.request(`/api/luts/${lut.id}`, { method: "DELETE", headers: auth() })).status).toBe(200);
  expect(existsSync(join(workspace.ctx.paths.luts, lut.path))).toBe(false);
  expect((await (await workspace.app.request("/api/luts", { headers: auth() })).json() as { luts: SavedLut[] }).luts).toEqual([]);
});
