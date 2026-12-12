import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { skillOperation, type ImportKitRequest, type ImportKitResult, type KitAction, type KitChoices, type KitImport, type KitPlan, type StyleGuideRecord } from "@scarlet/shared";
import { createProject, timelineFromKeepRanges } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken, editorToken } from "../auth.js";
import { openZip, textEntry, writeZip } from "../zip.js";
import { importLut, listLuts } from "./luts.js";
import { createSkill, seedSkillList, skillDiskPath, skillHistory, updateSkill } from "./skills.js";
import { createStyleGuide, findStyleGuideAsset, saveStyleGuideAsset, updateStyleGuide } from "./styleGuides.js";
import { getTransitionPack, importTransitionPack, listTransitionPacks } from "./transitions.js";

const user = { id: "usr_1", name: "Editor" } as Parameters<typeof updateSkill>[1];
const cube = (low = 0) => ["LUT_3D_SIZE 2", ...Array.from({ length: 8 }, (_, i) => `${i & 1 || low} ${(i >> 1) & 1} ${(i >> 2) & 1}`)].join("\n");
const text = (name: string, body: string, header = "") => `---\nname: ${name}\ndescription: ${name} things.\n${header}---\n\n${body}\n`;
async function* bytes(content: string) { yield Buffer.from(content); }

let dir: string;
const open: ScarletApp[] = [];
/** A library of its own, as on another editor's computer. */
function library(name: string, stock = false): ScarletApp {
  const app = createApp({ dataDir: join(dir, name), skillsSeedDir: stock ? undefined : join(dir, "none"), env: {}, log: () => {} });
  vi.spyOn(app.ctx.render, "probeMedia").mockResolvedValue({ kind: "video", duration: 1, hasAudio: false, hasAlpha: true } as never);
  open.push(app);
  return app;
}
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "scarlet-kits-")); });
afterEach(async () => {
  for (const app of open.splice(0)) await app.ctx.close();
  rmSync(dir, { recursive: true, force: true });
});

async function request<T>(app: ScarletApp, path: string, body?: unknown): Promise<T> {
  const token = path === "/kits/inspect" || path === "/kits/import" ? editorToken(app.ctx) : accessToken(app.ctx);
  const res = await app.app.request(`/api${path}`, {
    method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
  });
  if (!res.ok) throw new Error(((await res.json()) as { error: { message: string } }).error.message);
  return await res.json() as T;
}
async function save(app: ScarletApp, opts: { items?: string[]; preferences?: string[]; name?: string } = {}): Promise<string> {
  const items = opts.items ?? (await request<KitChoices>(app, "/kits/library")).items.filter(i => i.selected).map(i => i.id);
  const query = new URLSearchParams({ name: opts.name ?? "Matt", items: items.join(","), preferences: (opts.preferences ?? []).join(",") });
  const res = await app.app.request(`/api/kits/export?${query}`, { headers: { Authorization: `Bearer ${accessToken(app.ctx)}` } });
  expect(res.status).toBe(200);
  const file = join(dir, `${Math.random()}.scarlet-kit`);
  writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  return file;
}
const inspect = (app: ScarletApp, path: string) => request<KitPlan>(app, "/kits/inspect", { path });
async function bring(app: ScarletApp, path: string, action?: KitAction, preferences: ImportKitRequest["preferences"] = {}) {
  const plan = await inspect(app, path);
  const choices = Object.fromEntries(action ? plan.items.filter(i => i.status === "conflict").map(i => [i.id, action]) : []);
  return request<ImportKitResult>(app, "/kits/import", { path, digest: plan.digest, choices, preferences });
}
const skill = (app: ScarletApp, name: string) => app.ctx.repos.skills.select("name = ?", [name])[0];
const style = (app: ScarletApp, name: string) => app.ctx.repos.styleGuides.select("name = ?", [name])[0];
const history = async (app: ScarletApp) => (await request<{ imports: KitImport[] }>(app, "/kits/history")).imports;
const item = (entry: KitImport, name: string) => entry.items.find(i => i.name === name)!;
const undo = (app: ScarletApp, entry: KitImport, ...names: string[]) =>
  request<{ imports: KitImport[] }>(app, `/kits/history/${entry.id}/undo`, { items: names.map(name => item(entry, name).id) });

/** A library with one of each: a style that uses its own font file and an imported transition. */
async function furnished() {
  const app = library("matt");
  const { ctx } = app;
  createSkill(ctx, user, { name: "talking-head", content: text("talking-head", "Run /cuts, then use @neon.") });
  createSkill(ctx, user, { name: "cuts", content: text("cuts", "Cut tight.") });
  const pack = await importTransitionPack(ctx, { filename: "burn.mov", stream: Readable.from(bytes("burn")), name: "Film burn" });
  await importLut(ctx, { filename: "teal.cube", text: cube() });
  const guide = createStyleGuide(ctx, user, { name: "neon", instructions: "Bright.", isDefault: true,
    transitions: [{ id: "tr_1", name: "Burn", type: "pack", duration: 1, direction: "left", packId: pack.id, usageRule: "", isDefault: true }] });
  const { asset } = await saveStyleGuideAsset(ctx, guide.id, "Neon Sans.woff2", bytes("font"));
  updateStyleGuide(ctx, user, ctx.repos.styleGuides.get(guide.id)!, { captionStyle: { fontFamily: join(ctx.paths.styleGuideAssets(guide.id), asset.id, asset.name) } });
  return app;
}

it("carries skills, styles, transitions and LUTs to another library, where they work the same", async () => {
  const there = library("sam");
  expect(await bring(there, await save(await furnished()))).toEqual({ added: 5, updated: 0 });

  expect(skill(there, "talking-head")!.content).toContain("Run /cuts, then use @neon.");
  expect(listLuts(there.ctx).map(l => l.name)).toEqual(["Teal"]);
  const guide = style(there, "neon")!;
  // Its transition and font are the ones that came with it, in this library.
  const pack = getTransitionPack(there.ctx, guide.transitions[0]!.packId!)!;
  expect(readFileSync(pack.file, "utf8")).toBe("burn");
  const font = (await findStyleGuideAsset(there.ctx, guide.id, guide.assets[0]!.id))!;
  expect(readFileSync(font.path, "utf8")).toBe("font");
  expect(guide.captionStyle!.fontFamily!.replaceAll("\\", "/")).toBe(font.path.replaceAll("\\", "/"));
  expect(guide.isDefault).toBe(false);
});

it("finds nothing to do in a kit that is already here, and leaves the maker's own folders out of it", async () => {
  const matt = await furnished(), there = library("sam"), file = await save(matt);
  const zip = await openZip(file);
  expect((await zip.read("kit.json", 1e6)).toString()).not.toContain(dir);
  await zip.close();
  await bring(there, file);
  expect(new Set((await inspect(there, file)).items.map(i => i.status))).toEqual(new Set(["same"]));
  expect(await bring(there, file)).toEqual({ added: 0, updated: 0 });
  // Nor in the library it was made from.
  expect(new Set((await inspect(matt, file)).items.map(i => i.status))).toEqual(new Set(["same"]));
});

it("updates what came with an earlier version in place, and asks only about what the editor changed since", async () => {
  const matt = await furnished(), there = library("sam");
  await bring(there, await save(matt));
  const before = { cuts: skill(there, "cuts")!, neon: style(there, "neon")! };
  updateSkill(there.ctx, user, skill(there, "talking-head")!, { content: text("talking-head", "My own way.") });

  updateSkill(matt.ctx, user, skill(matt, "cuts")!, { content: text("cuts", "Cut tighter.") });
  updateSkill(matt.ctx, user, skill(matt, "talking-head")!, { content: text("talking-head", "Version two.") });
  updateStyleGuide(matt.ctx, user, style(matt, "neon")!, { instructions: "Brighter." });
  const next = await save(matt);
  const plan = await inspect(there, next);
  expect(Object.fromEntries(plan.items.map(i => [i.name, i.status]))).toEqual({ "talking-head": "conflict", cuts: "update", neon: "update", "Film burn": "same", Teal: "same" });
  expect(plan.items.find(i => i.name === "talking-head")).toMatchObject({ mine: expect.stringContaining("My own way."), theirs: expect.stringContaining("Version two.") });

  expect(await bring(there, next)).toEqual({ added: 0, updated: 2 });
  expect(skill(there, "cuts")).toMatchObject({ id: before.cuts.id, version: 2, content: expect.stringContaining("Cut tighter.") });
  expect(skillHistory(there.ctx, before.cuts.id)[0]!.content).toContain("Cut tight.");
  expect(style(there, "neon")).toMatchObject({ id: before.neon.id, instructions: "Brighter." });
  expect(skill(there, "talking-head")!.content).toContain("My own way.");
});

it("keeps both: what came in takes a new name and calls its own", async () => {
  const matt = await furnished(), there = library("sam");
  const mine = createSkill(there.ctx, user, { name: "cuts", content: text("cuts", "Barely cut.") });
  createStyleGuide(there.ctx, user, { name: "neon", instructions: "Mine." });
  const file = await save(matt, { name: "Matt's kit" });
  await bring(there, file, "add");
  expect(skill(there, "cuts")).toEqual(mine);
  expect(skill(there, "cuts-matts-kit")!.content).toBe(text("cuts-matts-kit", "Cut tight.").replace("cuts-matts-kit things", "cuts things"));
  expect(skill(there, "talking-head")!.content).toContain("Run /cuts-matts-kit, then use @neon-matts-kit.");
  // It is known by its new name the next time.
  expect(new Set((await inspect(there, file)).items.map(i => i.status))).toEqual(new Set(["same"]));
  updateSkill(matt.ctx, user, skill(matt, "talking-head")!, { content: text("talking-head", "Now run /cuts.") });
  await bring(there, await save(matt, { name: "Matt's kit" }));
  expect(skill(there, "talking-head")!.content).toContain("Now run /cuts-matts-kit.");
});

it("keeps a dialogue guide's command working under its new name", async () => {
  const matt = library("matt"), there = library("sam");
  createSkill(matt.ctx, user, { name: "dialogue-pass", content: text("dialogue-pass", "Matt's cuts.") });
  createSkill(there.ctx, user, { name: "dialogue-pass", content: text("dialogue-pass", "Sam's cuts.") });
  await bring(there, await save(matt), "add");
  const came = skill(there, "dialogue-pass-matt")!;
  expect(skillOperation(came, there.ctx.repos.skills.select("1=1"))).toBe("first-cut");
});

it("replaces: the kit's takes the name, and the editor's own stays in history or beside it", async () => {
  const matt = await furnished(), there = library("sam");
  const mine = createSkill(there.ctx, user, { name: "cuts", content: text("cuts", "Barely cut.") });
  createStyleGuide(there.ctx, user, { name: "neon", instructions: "Mine.", isDefault: true });
  await importLut(there.ctx, { filename: "teal.cube", text: cube(0.5) });
  const burn = await importTransitionPack(there.ctx, { filename: "b.mov", stream: Readable.from(bytes("other burn")), name: "Film burn" });
  await bring(there, await save(matt), "replace");
  expect(skill(there, "cuts")).toMatchObject({ id: mine.id, version: 2, content: expect.stringContaining("Cut tight.") });
  // The one in its place is the default in its place.
  expect(style(there, "neon")).toMatchObject({ instructions: "Bright.", isDefault: true });
  expect(style(there, "neon-old")!.isDefault).toBe(false);
  expect(style(there, "neon-old")!.instructions).toBe("Mine.");
  // Videos already made with them keep their files.
  expect(listTransitionPacks(there.ctx).map(p => p.name).sort()).toEqual(["Film burn", "Film burn (old)"]);
  expect(readFileSync(getTransitionPack(there.ctx, burn.id)!.file, "utf8")).toBe("other burn");
  expect(listLuts(there.ctx).map(l => l.name).sort()).toEqual(["Teal", "Teal (old)"]);
});

it("preselects personal skills and built-ins the editor switched on or off, then adds the skills they call", async () => {
  const matt = library("matt", true);
  const stock = matt.ctx.repos.skills.select("json_extract(json, '$.source') = 'bundled'");
  const example = stock.find(s => !s.enabled)!, plain = stock.find(s => s.enabled)!;
  updateSkill(matt.ctx, user, example, { enabled: true });
  createSkill(matt.ctx, user, { name: "mine", content: text("mine", `Run /${plain.name}.`) });
  const { items } = await request<KitChoices>(matt, "/kits/library");
  expect(items.filter(i => i.selected).map(i => i.name).sort()).toEqual([example.name, "mine"].sort());
  expect(items.find(i => i.name === "mine")!.uses).toEqual([plain.id]);
  // The other editor has the same example, off: the kit turns it on.
  const there = library("sam", true), file = await save(matt);
  const plan = await inspect(there, file);
  expect(plan.items.find(i => i.name === example.name)).toMatchObject({ status: "update", turns: "on" });
  expect(plan.items.find(i => i.name === plain.name)).toMatchObject({ status: "same" });
  await bring(there, file);
  expect(skill(there, example.name)).toMatchObject({ enabled: true, source: "bundled", version: 1 });
  await undo(there, (await history(there))[0]!, example.name);
  expect(skill(there, example.name)).toMatchObject({ enabled: false, source: "bundled", version: 1 });
});

it("exports a workflow with its nested skills and styles even when the other library has no built-ins", async () => {
  const matt = library("matt"), there = library("sam");
  seedSkillList(matt.ctx, [
    { folder: "cuts", content: text("cuts", "Run /levels.") },
    { folder: "levels", content: text("levels", "Balance the voices.") },
    { folder: "titles", content: text("titles", "Use @neon.") },
    { folder: "unrelated", content: text("unrelated", "Make a trailer.") },
  ]);
  const edit = createSkill(matt.ctx, user, { name: "edit", content: text("edit", "Use @neon.", "extends: cuts\n") });
  createStyleGuide(matt.ctx, user, { name: "neon", instructions: "Run /cuts and /titles." });
  const file = await save(matt, { items: [edit.id] });
  expect((await inspect(there, file)).items.map(i => i.name).sort()).toEqual(["cuts", "edit", "levels", "neon", "titles"]);
  expect(await bring(there, file)).toEqual({ added: 5, updated: 0 });
  expect(skill(there, "levels")!.content).toBe(skill(matt, "levels")!.content);
});

it("includes the skill behind a built-in command when it goes by another name", async () => {
  const matt = library("matt", true);
  const edit = createSkill(matt.ctx, user, { name: "edit", content: text("edit", "Run /tighten-pauses-here.") });
  const file = await save(matt, { items: [edit.id] });
  const plan = await inspect(library("sam"), file);
  expect(plan.items.map(i => i.name).sort()).toEqual(["dialogue-pass", "edit"]);
});

it("takes preferences only where asked, and suggests the ones the editor never set", async () => {
  const matt = await furnished(), there = library("sam");
  expect((await request<KitChoices>(matt, "/kits/library")).defaultStyle).toBe(style(matt, "neon")!.id);
  matt.ctx.repos.settings.update({ talkingToYou: "Keep it short.", checkIn: "more", learningChecks: false });
  there.ctx.repos.settings.update({ talkingToYou: "Say times as 1:05." });
  const file = await save(matt, { preferences: ["defaultStyle", "talkingToYou", "checkIn", "learningChecks"] });
  const plan = await inspect(there, file);
  expect(Object.fromEntries(plan.preferences.map(p => [p.key, p.selected]))).toEqual({ defaultStyle: true, talkingToYou: false, checkIn: true, learningChecks: true });
  await bring(there, file, undefined, { defaultStyle: "replace", talkingToYou: "append", checkIn: "replace" });
  expect(there.ctx.settings()).toMatchObject({ talkingToYou: "Say times as 1:05.\nKeep it short.", checkIn: "more", learningChecks: true });
  expect(style(there, "neon")!.isDefault).toBe(true);
});

it("undoing a customized built-in does not opt out of the original arriving in a later release", async () => {
  const matt = library("matt"), there = library("sam");
  const stock = [{ folder: "intro", content: text("intro", "Original.") }];
  seedSkillList(matt.ctx, stock);
  updateSkill(matt.ctx, user, skill(matt, "intro")!, { content: text("intro", "Customized.") });
  await bring(there, await save(matt));
  await undo(there, (await history(there))[0]!, "intro");
  expect(skill(there, "intro")).toBeUndefined();
  seedSkillList(there.ctx, stock);
  expect(skill(there, "intro")?.content).toBe(stock[0]!.content);
});

it("says which fonts and local files an item counts on, and which fonts are missing where it is opened", async () => {
  const matt = library("matt"), there = library("sam");
  createSkill(matt.ctx, user, { name: "intro", content: text("intro", "Open with /Users/matt/Movies/intro.mov.") });
  createStyleGuide(matt.ctx, user, { name: "plain", instructions: "Plain." });
  expect((await request<KitChoices>(matt, "/kits/library")).items.find(i => i.name === "intro")).toMatchObject({ localFiles: true, uses: [] });
  const file = await save(matt), zip = await openZip(file);
  const manifest = JSON.parse((await zip.read("kit.json", 1e6)).toString());
  await zip.close();
  manifest.styles[0].fonts = ["No Such Font 9"];
  writeFileSync(file, Buffer.concat(await Readable.from(writeZip([textEntry("kit.json", JSON.stringify(manifest))])).toArray()));
  expect((await inspect(there, file)).missingFonts).toEqual(["No Such Font 9"]);
});

it("imports exactly what was reviewed", async () => {
  const matt = await furnished(), there = library("sam"), file = await save(matt);
  await expect(request(there, "/kits/import", { path: file, digest: "another" })).rejects.toThrow(/changed/);
  expect(skill(there, "cuts")).toBeUndefined();
  expect(await history(there)).toEqual([]);
});

it("leaves no partial import on disk if saving history fails", async () => {
  const there = library("sam"), { ctx } = there;
  const mine = createSkill(ctx, user, { name: "cuts", content: text("cuts", "Keep mine.") });
  const file = await save(await furnished());
  ctx.db.exec("CREATE TRIGGER fail_import BEFORE INSERT ON kit_imports BEGIN SELECT RAISE(ABORT, 'cannot save history'); END");
  await expect(bring(there, file, "replace")).rejects.toThrow();
  expect(await history(there)).toEqual([]);
  expect(skill(there, "cuts")).toEqual(mine);
  expect(readFileSync(skillDiskPath(ctx, mine), "utf8")).toBe(mine.content);
  expect(existsSync(skillDiskPath(ctx, { ...mine, name: "talking-head" }))).toBe(false);
  expect(style(there, "neon")).toBeUndefined();
  expect(listLuts(ctx)).toEqual([]);
  expect(listTransitionPacks(ctx)).toEqual([]);
});

it("remembers only what changed and lets the editor undo one addition after reopening without the file", async () => {
  const matt = library("matt"), there = library("sam");
  for (const name of ["same", "skip", "intro", "outro"]) createSkill(matt.ctx, user, { name, content: text(name, "From Matt.") });
  const same = createSkill(there.ctx, user, { name: "same", content: text("same", "From Matt.") });
  const skipped = createSkill(there.ctx, user, { name: "skip", content: text("skip", "Mine.") });
  const file = await save(matt);
  await bring(there, file, "skip");
  await bring(there, file, "skip");
  rmSync(file);
  await there.ctx.close();
  open.splice(open.indexOf(there), 1);
  const reopened = library("sam");
  const entries = await history(reopened);
  expect(entries).toHaveLength(1);
  const entry = entries[0]!;
  expect(entry).toMatchObject({ name: "Matt", createdAt: expect.any(String) });
  expect(entry.items.map(i => i.name).sort()).toEqual(["intro", "outro"]);
  expect(item(entry, "intro")).toMatchObject({ kind: "skill", action: "added", state: "available" });
  const { imports } = await undo(reopened, entry, "intro");
  expect(item(imports[0]!, "intro").state).toBe("undone");
  expect(item(imports[0]!, "outro").state).toBe("available");
  expect(await history(reopened)).toEqual(imports);
  expect(skill(reopened, "intro")).toBeUndefined();
  expect(skill(reopened, "outro")).toBeDefined();
  expect(skill(reopened, "same")).toEqual(same);
  expect(skill(reopened, "skip")).toEqual(skipped);
  await expect(undo(reopened, entry, "intro", "outro")).rejects.toThrow();
  expect(skill(reopened, "outro")).toBeDefined();
});

it("rechecks the entire selection at undo time and keeps edits made after opening history", async () => {
  const matt = await furnished(), there = library("sam");
  await bring(there, await save(matt));
  const entry = (await history(there))[0]!;
  expect(item(entry, "talking-head").state).toBe("available");
  updateSkill(there.ctx, user, skill(there, "talking-head")!, { content: text("talking-head", "My new instructions.") });
  await expect(undo(there, entry, "Teal", "talking-head")).rejects.toThrow();
  expect(listLuts(there.ctx)).toHaveLength(1);
  expect(skill(there, "talking-head")!.content).toContain("My new instructions.");
  expect(item((await history(there))[0]!, "talking-head")).toMatchObject({ state: "protected", reason: expect.any(String) });
});

it("lets the editor unwind successive updates to the same skill in reverse order", async () => {
  const matt = library("matt"), there = library("sam");
  const original = createSkill(matt.ctx, user, { name: "intro", content: text("intro", "First.") });
  await bring(there, await save(matt));
  updateSkill(matt.ctx, user, original, { content: text("intro", "Second.") });
  await bring(there, await save(matt));
  const [latest, earlier] = await history(there);
  expect(item(earlier!, "intro").state).toBe("protected");
  const { imports } = await undo(there, latest!, "intro");
  expect(skill(there, "intro")!.content).toBe(original.content);
  expect(item(imports[1]!, "intro").state).toBe("available");
  await undo(there, earlier!, "intro");
  expect(skill(there, "intro")).toBeUndefined();
});

it("keeps references intact, including new uses outside the import", async () => {
  const there = library("sam");
  await bring(there, await save(await furnished()));
  const entry = (await history(there))[0]!;
  expect(item(entry, "Film burn").requires).toContain(item(entry, "neon").id);
  await expect(undo(there, entry, "Film burn")).rejects.toThrow();
  expect(listTransitionPacks(there.ctx)).toHaveLength(1);
  createSkill(there.ctx, user, { name: "new", content: text("new", "Run /cuts.") });
  await expect(undo(there, entry, "cuts", "talking-head")).rejects.toThrow();
  expect(item((await history(there))[0]!, "cuts").state).toBe("protected");
  await undo(there, entry, "Film burn", "neon", "talking-head");
  expect(listTransitionPacks(there.ctx)).toEqual([]);
  expect(style(there, "neon")).toBeUndefined();
  expect(skill(there, "cuts")).toBeDefined();
});

it("restores replaced items, including the previous default and the files behind old names", async () => {
  const matt = await furnished(), there = library("sam");
  const mine = createSkill(there.ctx, user, { name: "cuts", content: text("cuts", "Barely cut."), enabled: false });
  const guide = createStyleGuide(there.ctx, user, { name: "neon", instructions: "Mine.", isDefault: true });
  const lut = await importLut(there.ctx, { filename: "teal.cube", text: cube(0.5) });
  const burn = await importTransitionPack(there.ctx, { filename: "b.mov", stream: Readable.from(bytes("my burn")), name: "Film burn" });
  const file = await save(matt);
  await bring(there, file, "replace");
  const entry = (await history(there))[0]!;
  expect(item(entry, "cuts").action).toBe("updated");
  await undo(there, entry, ...entry.items.map(i => i.name));
  expect(skill(there, "cuts")).toMatchObject({ id: mine.id, content: mine.content, enabled: false });
  expect(skillHistory(there.ctx, mine.id).some(v => v.content.includes("Cut tight."))).toBe(true);
  expect(style(there, "neon")).toMatchObject({ id: guide.id, instructions: "Mine.", isDefault: true });
  expect(style(there, "neon-old")).toBeUndefined();
  expect(listLuts(there.ctx)).toEqual([lut]);
  expect(listTransitionPacks(there.ctx)).toEqual([burn]);
  expect(readFileSync(getTransitionPack(there.ctx, burn.id)!.file, "utf8")).toBe("my burn");
  expect((await inspect(there, file)).items.find(i => i.name === "cuts")!.status).toBe("conflict");
});

it("keeps an imported color file used by saved footage", async () => {
  const there = library("sam"), { ctx } = there;
  await bring(there, await save(await furnished()));
  const entry = (await history(there))[0]!;
  const lut = listLuts(ctx)[0]!;
  const project = ctx.repos.projects.insert(createProject("Interview"));
  const timeline = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 3 }]);
  timeline.tracks[0]!.effects = [{ type: "lut", params: { file: lut.path }, enabled: true }];
  ctx.repos.versions.insert({ version: "v1", projectId: project.id, parent: null, changeId: null, createdAt: entry.createdAt, timeline });
  ctx.repos.projects.update(project.id, { head: "v1" });
  await expect(undo(there, entry, "Teal")).rejects.toThrow();
  expect(item((await history(there))[0]!, "Teal").state).toBe("protected");
  expect(readFileSync(join(ctx.paths.luts, lut.path), "utf8")).toBe(cube());
});

it("protects both sides of a replacement and files edited outside Scarlet", async () => {
  const there = library("sam"), { ctx } = there;
  createStyleGuide(ctx, user, { name: "neon", instructions: "Original." });
  await bring(there, await save(await furnished()), "replace");
  const entry = (await history(there))[0]!;
  updateStyleGuide(ctx, user, style(there, "neon-old")!, { instructions: "Edited since." });
  writeFileSync(join(ctx.paths.luts, listLuts(ctx)[0]!.path), cube(0.3));
  const current = (await history(there))[0]!;
  expect(item(current, "neon").state).toBe("protected");
  expect(item(current, "Teal").state).toBe("protected");
  await expect(undo(there, entry, "neon", "talking-head")).rejects.toThrow();
  expect(style(there, "neon-old")!.instructions).toBe("Edited since.");
  expect(style(there, "neon")!.instructions).toBe("Bright.");
});

it("keeps the old name of a replaced style when a later skill uses that name", async () => {
  const matt = library("matt"), there = library("sam");
  createStyleGuide(matt.ctx, user, { name: "neon", instructions: "Bright." });
  createStyleGuide(there.ctx, user, { name: "neon", instructions: "Subtle." });
  await bring(there, await save(matt), "replace");
  const entry = (await history(there))[0]!;
  createSkill(there.ctx, user, { name: "intro", content: text("intro", "Use @neon-old.") });
  expect(item((await history(there))[0]!, "neon").state).toBe("protected");
  await expect(undo(there, entry, "neon")).rejects.toThrow();
  expect(style(there, "neon-old")!.instructions).toBe("Subtle.");
});

it("keeps files added under an imported style even when the style itself looks unchanged", async () => {
  const there = library("sam");
  await bring(there, await save(await furnished()));
  const entry = (await history(there))[0]!;
  const path = join(there.ctx.paths.styleGuideDir(style(there, "neon")!.id), "my-notes.txt");
  writeFileSync(path, "Keep these notes.");
  await expect(undo(there, entry, "neon", "talking-head")).rejects.toThrow();
  expect(item((await history(there))[0]!, "neon").state).toBe("protected");
  expect(readFileSync(path, "utf8")).toBe("Keep these notes.");
});

it("keeps a same-size change even when the original modification time is restored", async () => {
  const there = library("sam");
  const original = await importLut(there.ctx, { filename: "teal.cube", text: cube(0.5) });
  const file = join(there.ctx.paths.luts, original.path);
  // Set an exact whole second before import so restoring it loses no timestamp precision.
  const time = 1_700_000_000;
  utimesSync(file, time, time);
  const before = statSync(file, { bigint: true });
  await bring(there, await save(await furnished()), "replace");
  const entry = (await history(there))[0]!;
  const edited = cube(0.6);
  writeFileSync(file, edited);
  utimesSync(file, time, time);
  expect(statSync(file, { bigint: true })).toMatchObject({ size: before.size, ino: before.ino, mtimeNs: before.mtimeNs });
  await expect(undo(there, entry, "Teal")).rejects.toThrow();
  expect(item((await history(there))[0]!, "Teal").state).toBe("protected");
  expect(readFileSync(file, "utf8")).toBe(edited);
});

it("restores changed style files on undo and recognises the update if imported again", async () => {
  const matt = await furnished(), there = library("sam");
  await bring(there, await save(matt));
  const original = style(there, "neon")!, source = style(matt, "neon")!;
  const asset = (await findStyleGuideAsset(matt.ctx, source.id, source.assets[0]!.id))!;
  writeFileSync(asset.path, "next");
  updateStyleGuide(matt.ctx, user, source, { instructions: "New instructions." });
  const next = await save(matt);
  await bring(there, next);
  const file = (await findStyleGuideAsset(there.ctx, original.id, original.assets[0]!.id))!.path;
  expect(readFileSync(file, "utf8")).toBe("next");
  const [latest, earlier] = await history(there);
  expect(item(earlier!, "neon").state).toBe("protected");
  await undo(there, latest!, "neon");
  expect(style(there, "neon")).toMatchObject({ id: original.id, instructions: "Bright." });
  expect(readFileSync(file, "utf8")).toBe("font");
  expect((await inspect(there, next)).items.find(i => i.name === "neon")!.status).toBe("update");
  expect(item((await history(there))[1]!, "neon").state).toBe("available");
  await undo(there, earlier!, "neon", "talking-head");
  expect(style(there, "neon")).toBeUndefined();
});

it("undoes selected preferences without overwriting later changes or removing the imported style", async () => {
  const matt = await furnished(), there = library("sam");
  createStyleGuide(there.ctx, user, { name: "mine", isDefault: true });
  matt.ctx.repos.settings.update({ talkingToYou: "Keep it short.", learningChecks: false });
  there.ctx.repos.settings.update({ talkingToYou: "My words." });
  const file = await save(matt, { preferences: ["talkingToYou", "learningChecks", "defaultStyle"] });
  await bring(there, file, undefined, { talkingToYou: "append", learningChecks: "replace", defaultStyle: "replace" });
  const entry = (await history(there))[0]!;
  expect(item(entry, "talkingToYou")).toMatchObject({ kind: "preference", action: "updated" });
  there.ctx.repos.settings.update({ learningChecks: true });
  await undo(there, entry, "talkingToYou", "defaultStyle");
  expect(there.ctx.settings()).toMatchObject({ talkingToYou: "My words.", learningChecks: true });
  expect(style(there, "mine")!.isDefault).toBe(true);
  expect(style(there, "neon")!.isDefault).toBe(false);
  expect(item((await history(there))[0]!, "learningChecks").state).toBe("protected");
});

it("protects an earlier preference until later imports are undone, even when the value matches again", async () => {
  const matt = library("matt"), there = library("sam");
  there.ctx.repos.settings.update({ talkingToYou: "A" });
  for (const value of ["B", "C", "B"]) {
    matt.ctx.repos.settings.update({ talkingToYou: value });
    const file = await save(matt, { preferences: ["talkingToYou"] });
    await bring(there, file, undefined, { talkingToYou: "replace" });
  }
  const [last, middle, first] = await history(there);
  expect(item(first!, "talkingToYou").state).toBe("protected");
  await expect(undo(there, first!, "talkingToYou")).rejects.toThrow();
  expect(there.ctx.settings().talkingToYou).toBe("B");
  await undo(there, last!, "talkingToYou");
  expect(there.ctx.settings().talkingToYou).toBe("C");
  expect(item((await history(there))[2]!, "talkingToYou").state).toBe("protected");
  await undo(there, middle!, "talkingToYou");
  expect(there.ctx.settings().talkingToYou).toBe("B");
  expect(item((await history(there))[2]!, "talkingToYou").state).toBe("available");
  await undo(there, first!, "talkingToYou");
  expect(there.ctx.settings().talkingToYou).toBe("A");
});

it("refuses a kit made to write outside its folder, and one from a newer Scarlet", async () => {
  const there = library("sam");
  const kit = async (manifest: unknown, ...more: ReturnType<typeof textEntry>[]) => {
    const file = join(dir, "made.scarlet-kit");
    writeFileSync(file, Buffer.concat(await Readable.from(writeZip([textEntry("kit.json", JSON.stringify(manifest)), ...more])).toArray()));
    return file;
  };
  const base = { format: 1, name: "Bad", createdAt: "", skills: [], styles: [], transitions: [], luts: [], settings: {} };
  const out = textEntry("styles/sg_x/assets/sga_1/../../../../../escaped.txt", "x");
  const guide = { id: "sg_x", name: "bad", assets: [{ id: "sga_1", name: "../../../../../escaped.txt", size: 1 }], fonts: [],
    files: [{ name: "assets/sga_1/../../../../../escaped.txt", size: out.size, sha256: out.sha256 }] };
  await expect(inspect(there, await kit({ ...base, styles: [guide as unknown as StyleGuideRecord] }, out))).rejects.toThrow();
  expect(existsSync(join(dir, "escaped.txt"))).toBe(false);
  await expect(inspect(there, await kit({ ...base, format: 2 }))).rejects.toThrow(/newer version of Scarlet/);
  await mkdir(join(dir, "folder"));
  await expect(inspect(there, join(dir, "folder"))).rejects.toThrow(/not found/);
});

it("ignores retired settings in older kits and protects them in earlier import history", async () => {
  const there = library("sam");
  // Existing settings rows that saved cutsAsItGoes load cleanly and drop the retired key.
  there.ctx.db.prepare("INSERT OR REPLACE INTO settings (id, json) VALUES (1, ?)").run(JSON.stringify({ cutsAsItGoes: false, checkIn: "more" }));
  expect(there.ctx.settings()).toMatchObject({ checkIn: "more" });
  expect("cutsAsItGoes" in there.ctx.settings()).toBe(false);
  // Older kit files carrying cutsAsItGoes still inspect cleanly without offering the retired preference.
  const legacyKit = join(dir, "legacy.scarlet-kit");
  const manifest = { format: 1, name: "Legacy", createdAt: "", skills: [], styles: [], transitions: [], luts: [], settings: { cutsAsItGoes: false, checkIn: "less" } };
  writeFileSync(legacyKit, Buffer.concat(await Readable.from(writeZip([textEntry("kit.json", JSON.stringify(manifest))])).toArray()));
  const plan = await inspect(there, legacyKit);
  expect(plan.preferences.map(p => p.key)).toEqual(["checkIn"]);
  // Earlier import receipts mentioning a retired preference stay readable and protected in history.
  const receipt = {
    id: "imp_legacy", name: "Legacy", createdAt: new Date().toISOString(),
    items: [{ id: "chg_legacy", kind: "preference", name: "cutsAsItGoes", action: "updated", local: "cutsAsItGoes", previousSetting: true, after: "old" }],
  };
  there.ctx.db.prepare("INSERT INTO kit_imports (id, json) VALUES (?, ?)").run(receipt.id, JSON.stringify(receipt));
  const [entry] = await history(there);
  expect(item(entry!, "cutsAsItGoes")).toMatchObject({ state: "protected", reason: "No longer a setting." });
});
