import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findChrome, hasChrome } from "@scarlet/render";
import { createProject, type MediaAsset, type Project } from "@scarlet/timeline";
import { ATTEMPT_HEADER, TASK_HEADER, type StyleGuideAsset, type StyleGuideRecord, type Task, type TaskPrompt } from "@scarlet/shared";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken, editorToken } from "../auth.js";
import { saveTask } from "../services/tasks.js";

let directory: string;
let workspace: ScarletApp;
let project: Project;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "scarlet-style-guides-test-"));
  workspace = createApp({
    dataDir: directory,
    skillsSeedDir: join(directory, "empty-seed"),
    env: hasChrome() ? { SCARLET_CHROME: findChrome() } : {},
    log: () => {},
  });
  project = workspace.ctx.repos.projects.insert(
    createProject("Style Guides Test", { width: 1280, height: 720, fps: 30, aspect: "16:9" }),
  );
});

afterEach(async () => {
  if (!workspace.ctx.shutdown.aborted) await workspace.ctx.close();
  rmSync(directory, { recursive: true, force: true });
});

const auth = () => ({ Authorization: `Bearer ${accessToken(workspace.ctx)}` });
function api(method: string, path: string, body?: unknown, extraHeaders?: Record<string, string>) {
  return workspace.app.request("/api" + path, {
    method,
    body: body instanceof FormData ? body : body !== undefined ? JSON.stringify(body) : undefined,
    headers: {
      ...auth(),
      ...(body !== undefined && !(body instanceof FormData) && { "Content-Type": "application/json" }),
      ...extraHeaders,
    },
  });
}

async function prompt(task: Task): Promise<string> {
  const res = await api("GET", `/tasks/${task.id}/prompt`);
  expect(res.status).toBe(200);
  const p = await res.json() as TaskPrompt;
  return [p.systemPrompt, p.instruction].filter(Boolean).join("\n\n");
}

describe("style guides CRUD & default semantics", () => {
  it("creates, lists, updates, enforces a single default, rejects duplicates, and cleans up files on delete", async () => {
    const firstRes = await api("POST", "/style-guides", {
      name: "channel-brand",
      description: "Warm cream and terracotta lower thirds.",
      instructions: "Use #F5F2EB panels and #E05A3A accents.",
      isDefault: true,
    });
    expect(firstRes.status).toBe(201);
    const first = (await firstRes.json() as { styleGuide: StyleGuideRecord }).styleGuide;
    expect(first).toMatchObject({ name: "channel-brand", isDefault: true });

    // Invalid uppercase slug is rejected with 400; duplicate slug is rejected with 409.
    const badRes = await api("POST", "/style-guides", { name: "Channel-Brand", description: "Bad", instructions: "" });
    expect(badRes.status).toBe(400);
    const dupRes = await api("POST", "/style-guides", { name: "channel-brand", description: "Dup", instructions: "" });
    expect(dupRes.status).toBe(409);

    // Setting a second style guide as default clears isDefault on the first.
    const secondRes = await api("POST", "/style-guides", {
      name: "tech-brief",
      description: "Dark slate with cyan badges.",
      instructions: "Use #0F172A cards and #38BDF8 highlights.",
      isDefault: true,
    });
    expect(secondRes.status).toBe(201);
    const second = (await secondRes.json() as { styleGuide: StyleGuideRecord }).styleGuide;
    expect(second.isDefault).toBe(true);

    const listRes = await api("GET", "/style-guides");
    const { styleGuides } = await listRes.json() as { styleGuides: StyleGuideRecord[] };
    expect(styleGuides.map(g => [g.name, g.isDefault])).toEqual([
      ["tech-brief", true],
      ["channel-brand", false],
    ]);

    // Upload an asset so the style guide has a folder on disk, then delete it and verify cleanup.
    const form = new FormData();
    form.append("file", new Blob(["hello"], { type: "text/plain" }), "brand.txt");
    const upRes = await api("POST", `/style-guides/${first.id}/assets`, form);
    expect(upRes.status).toBe(201);
    expect(existsSync(workspace.ctx.paths.styleGuideDir(first.id))).toBe(true);

    const delRes = await api("DELETE", `/style-guides/${first.id}`);
    expect(delRes.status).toBe(200);
    expect((await api("GET", `/style-guides/${first.id}`)).status).toBe(404);
    await vi.waitFor(() => expect(existsSync(workspace.ctx.paths.styleGuideDir(first.id))).toBe(false), { timeout: 2000, interval: 10 });
  });
});

describe("style guide assets", () => {
  it("stores multipart and path uploads, sandboxes active SVGs on download, and reads text documents", async () => {
    const created = (await (await api("POST", "/style-guides", { name: "brand-assets" })).json() as { styleGuide: StyleGuideRecord }).styleGuide;

    // Multipart SVG upload
    const form = new FormData();
    form.append("file", new Blob(['<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>'], { type: "image/svg+xml" }), "logo.svg");
    const svgUp = await api("POST", `/style-guides/${created.id}/assets`, form);
    expect(svgUp.status).toBe(201);
    const { asset: svgAsset } = await svgUp.json() as { asset: StyleGuideAsset };

    const svgDownload = await api("GET", `/style-guides/${created.id}/assets/${svgAsset.id}`);
    expect(svgDownload.status).toBe(200);
    expect(svgDownload.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'");
    expect(svgDownload.headers.get("content-disposition")).toBe(`attachment; filename="logo.svg"; filename*=UTF-8''logo.svg`);

    // Local path upload + read
    const tmpFile = join(directory, "rules.md");
    writeFileSync(tmpFile, "# Brand Guide\nAlways use matte black.");
    const pathUp = await api("POST", `/style-guides/${created.id}/assets`, { path: tmpFile }, { Authorization: "Bearer " + editorToken(workspace.ctx) });
    expect(pathUp.status).toBe(201);
    const { asset: mdAsset } = await pathUp.json() as { asset: StyleGuideAsset };

    const readRes = await api("POST", `/style-guides/${created.id}/assets/${mdAsset.id}/read`, {});
    expect(readRes.status).toBe(200);
    const doc = await readRes.json() as { text: string };
    expect(doc.text).toContain("Always use matte black.");
  });

  it("copies a file of a project's media into a guide by its id, under the media's name", async () => {
    const created = (await (await api("POST", "/style-guides", { name: "brand-sounds" })).json() as { styleGuide: StyleGuideRecord }).styleGuide;
    const mediaDir = workspace.ctx.paths.media(project.id);
    mkdirSync(mediaDir, { recursive: true });
    writeFileSync(join(mediaDir, "med_whoosh.txt"), "whoosh");
    workspace.ctx.repos.projects.putMedia(project.id, { id: "med_whoosh", name: "Whoosh notes.txt", kind: "audio", path: "med_whoosh.txt", duration: 1, hasAudio: true } as MediaAsset, "ready");

    const res = await api("POST", `/style-guides/${created.id}/assets`, { mediaId: "med_whoosh" });
    expect(res.status).toBe(201);
    const { asset } = await res.json() as { asset: StyleGuideAsset };
    expect(asset.name).toBe("Whoosh notes.txt");
    expect(readFileSync(join(workspace.ctx.paths.styleGuideAssets(created.id), asset.id, asset.name), "utf8")).toBe("whoosh");
    expect((await api("POST", `/style-guides/${created.id}/assets`, { mediaId: "med_missing" })).status).toBe(404);
  });

  it("copies a project LUT file into a guide by lutFile, strips its content hash, and refuses non-LUT files", async () => {
    const created = (await (await api("POST", "/style-guides", { name: "brand-lut" })).json() as { styleGuide: StyleGuideRecord }).styleGuide;
    const looksDir = join(workspace.ctx.paths.media(project.id), "looks");
    mkdirSync(looksDir, { recursive: true });
    writeFileSync(join(looksDir, "Warm-soft-0123456789.cube"), "TITLE \"Warm soft\"\nLUT_3D_SIZE 2\n");
    writeFileSync(join(looksDir, "notes.txt"), "not a lut");

    const res = await api("POST", `/style-guides/${created.id}/assets`, { projectId: project.id, lutFile: "looks/Warm-soft-0123456789.cube" });
    expect(res.status).toBe(201);
    const { asset } = await res.json() as { asset: StyleGuideAsset };
    expect(asset.name).toBe("Warm-soft.cube");
    expect(readFileSync(join(workspace.ctx.paths.styleGuideAssets(created.id), asset.id, asset.name), "utf8")).toContain("Warm soft");

    expect((await api("POST", `/style-guides/${created.id}/assets`, { projectId: project.id, lutFile: "looks/notes.txt" })).status).toBe(404);
    expect((await api("POST", `/style-guides/${created.id}/assets`, { projectId: project.id, lutFile: "../outside.cube" })).status).toBe(404);
  });
});

describe("style_guide_edit authoring flow and project isolation", () => {
  it("runs style_guide_edit outside project tasks, builds its prompt, accepts authorized saves, and blocks project edits", async () => {
    const guide = (await (await api("POST", "/style-guides", { name: "editorial-look" })).json() as { styleGuide: StyleGuideRecord }).styleGuide;

    // Direct style_guide_edit creation on project tasks route is rejected.
    const direct = await api("POST", `/projects/${project.id}/tasks`, {
      kind: "style_guide_edit",
      agent: "claude",
      instruction: "nope",
    });
    expect(direct.status).toBe(400);

    // Start an authoring task via the style guide edit route.
    const editRes = await api("POST", `/style-guides/${guide.id}/edit`, {
      prompt: "Make it warm cream and editorial serif.",
      agent: "claude",
    });
    expect(editRes.status).toBe(201);
    const { task } = await editRes.json() as { task: Task };
    expect(task.kind).toBe("style_guide_edit");

    // Excluded from project conversation task list.
    const projectTasks = (await (await api("GET", `/projects/${project.id}/tasks`)).json() as { tasks: Task[] }).tasks;
    expect(projectTasks.some(t => t.id === task.id)).toBe(false);

    // Prompt describes style guide authoring mode and its goal; the tools describe themselves.
    const text = await prompt(task);
    expect(text).toContain("@editorial-look");
    // The prompt states the goal; how to draw the preview is the tool's description.
    expect(text).toContain("its Graphics preview shows the new look in action");
    expect(text).toContain("Make the style say what the editor asks");

    // Claim and mark task running so active attempt checks pass.
    const startedAt = "2026-11-24T12:00:00.000Z";
    saveTask(workspace.ctx, { ...task, state: "running", hostId: "host_1", startedAt });

    // Authorized save succeeds and sets resultStyleGuideId.
    const saveRes = await api(
      "POST",
      `/projects/${project.id}/tasks/${task.id}/style-guide-edit`,
      {
        styleGuideId: guide.id,
        hostId: "host_1",
        description: "Editorial serif on warm cream.",
        instructions: "Use warm cream #F5F2EB and Playfair Display.",
      },
      { [TASK_HEADER]: task.id, [ATTEMPT_HEADER]: startedAt },
    );
    expect(saveRes.status).toBe(200);
    const { styleGuide: updated } = await saveRes.json() as { styleGuide: StyleGuideRecord };
    expect(updated.description).toBe("Editorial serif on warm cream.");
    expect(workspace.ctx.repos.tasks.get(task.id)?.resultStyleGuideId).toBe(guide.id);

    // Wrong hostId is rejected with 403.
    const wrongHost = await api(
      "POST",
      `/projects/${project.id}/tasks/${task.id}/style-guide-edit`,
      {
        styleGuideId: guide.id,
        hostId: "host_other",
        instructions: "hijack",
      },
      { [TASK_HEADER]: task.id, [ATTEMPT_HEADER]: startedAt },
    );
    expect(wrongHost.status).toBe(403);

    // Style guide tasks cannot modify the borrowed project.
    const projectWrite = await api(
      "PUT",
      `/projects/${project.id}/style-guide`,
      { text: "should fail" },
      { [TASK_HEADER]: task.id, [ATTEMPT_HEADER]: startedAt },
    );
    expect(projectWrite.status).toBe(403);
  });

  it("stops a style guide's waiting update when the project it borrowed goes to the trash, so the guide can be updated again", async () => {
    const guide = (await (await api("POST", "/style-guides", { name: "editorial-look" })).json() as { styleGuide: StyleGuideRecord }).styleGuide;
    const edit = () => api("POST", `/style-guides/${guide.id}/edit`, { prompt: "Make it warm cream.", agent: "claude" });
    const { task } = await (await edit()).json() as { task: Task };
    expect([task.projectId, task.state]).toEqual([project.id, "queued"]);
    expect((await edit()).status).toBe(409);
    // No host takes a request in the trash: left waiting there, it would hold the guide until the project came back.
    expect((await api("DELETE", `/projects/${project.id}`)).status).toBeLessThan(300);
    expect(workspace.ctx.repos.tasks.get(task.id)?.state).toBe("cancelled");
    workspace.ctx.repos.projects.insert(createProject("Another"));
    expect((await edit()).status).toBe(201);
  });

  it("allows editing and answering a style guide with only attached files and no message text", async () => {
    const guide = (await (await api("POST", "/style-guides", { name: "brand-doc" })).json() as { styleGuide: StyleGuideRecord }).styleGuide;

    // Empty prompt with no attachments (or unknown attachment IDs) is rejected.
    expect((await api("POST", `/style-guides/${guide.id}/edit`, { prompt: "", agent: "claude" })).status).toBe(400);
    expect((await api("POST", `/style-guides/${guide.id}/edit`, {
      prompt: "   ",
      attachments: [{ id: "sga_unknown", name: "ghost.md", size: 10 }],
      agent: "claude",
    })).status).toBe(400);

    // Upload a brand guide markdown file, then start an edit with an empty prompt.
    const form = new FormData();
    form.append("file", new Blob(["# Forward Future\nUse matte black and terracotta."], { type: "text/markdown" }), "forward_future_brand_guide.md");
    const upRes = await api("POST", `/style-guides/${guide.id}/assets`, form);
    expect(upRes.status).toBe(201);
    const { asset } = await upRes.json() as { asset: StyleGuideAsset };

    const editRes = await api("POST", `/style-guides/${guide.id}/edit`, {
      prompt: "",
      attachments: [{ id: asset.id, name: asset.name, size: asset.size, mime: asset.mime }],
      agent: "claude",
    });
    expect(editRes.status).toBe(201);
    const { task } = await editRes.json() as { task: Task };
    expect(task.instruction).toBe("");
    expect(task.context.attachments).toEqual([expect.objectContaining({ id: asset.id, name: "forward_future_brand_guide.md" })]);

    // Host prompt receives a non-empty fallback instruction referencing the attached file.
    const promptRes = await api("GET", `/tasks/${task.id}/prompt`);
    expect(promptRes.status).toBe(200);
    const built = await promptRes.json() as TaskPrompt;
    expect(built.instruction).toContain("forward_future_brand_guide.md");
    expect(built.systemPrompt).not.toContain("forward_future_brand_guide.md");

    // Answering a waiting question with only another file also succeeds.
    const logoForm = new FormData();
    logoForm.append("file", new Blob(["png"], { type: "image/png" }), "logo.png");
    const { asset: logo } = await (await api("POST", `/style-guides/${guide.id}/assets`, logoForm)).json() as { asset: StyleGuideAsset };
    const startedAt = "2026-11-25T08:00:00.000Z";
    saveTask(workspace.ctx, { ...task, state: "waiting_for_user", hostId: "host_1", startedAt, question: "Drop your logo if you have one." });
    const ansRes = await api("POST", `/tasks/${task.id}/answer`, {
      text: "",
      attachments: [{ id: logo.id, name: logo.name, size: logo.size, mime: logo.mime }],
    });
    expect(ansRes.status).toBe(200);
    const answered = (await ansRes.json() as { task: Task }).task;
    expect(answered.state).toBe("queued");
    expect(answered.context.attachments?.map(a => a.name)).toEqual(["forward_future_brand_guide.md", "logo.png"]);
  });
});

describe("prompt resolution priority (chat @mention > skill @mention > default)", () => {
  it("applies default style guide automatically and honors @mention overrides", async () => {
    const defGuide = (await (await api("POST", "/style-guides", {
      name: "channel-default",
      description: "Default cream look",
      instructions: "DEFAULT_CREAM_RULE",
      isDefault: true,
    })).json() as { styleGuide: StyleGuideRecord }).styleGuide;
    const altGuide = (await (await api("POST", "/style-guides", {
      name: "neon-dark",
      description: "Neon cyberpunk look",
      instructions: "NEON_DARK_RULE",
    })).json() as { styleGuide: StyleGuideRecord }).styleGuide;

    // 1. Plain request with no @mention gets the default style automatically.
    const t1 = (await (await api("POST", `/projects/${project.id}/tasks`, {
      agent: "claude",
      instruction: "Add a chapter card at 0:10",
    })).json() as { task: Task }).task;
    const p1 = await prompt(t1);
    expect(p1).toContain("@channel-default");
    expect(p1).toContain("DEFAULT_CREAM_RULE");
    expect(p1).not.toContain("NEON_DARK_RULE");

    // 2. Chat @mention overrides default.
    const t2 = (await (await api("POST", `/projects/${project.id}/tasks`, {
      agent: "claude",
      instruction: "Add a chapter card in @neon-dark",
      context: { styleGuideIds: [altGuide.id] },
    })).json() as { task: Task }).task;
    const p2 = await prompt(t2);
    expect(p2).toContain("@neon-dark");
    expect(p2).toContain("NEON_DARK_RULE");
    expect(p2).not.toContain("DEFAULT_CREAM_RULE");

    // 3. Skill mentioning @neon-dark overrides default when chat has no @mention.
    const skillRes = await api("POST", "/skills", {
      name: "chapter-cards",
      description: "Builds chapter cards",
      content: "Always draw chapter cards matching @neon-dark.",
    });
    expect(skillRes.status).toBe(201);
    const { skill } = await skillRes.json() as { skill: { id: string } };
    const t3 = (await (await api("POST", `/projects/${project.id}/tasks`, {
      agent: "claude",
      instruction: "Run /chapter-cards",
      context: { skillIds: [skill.id] },
    })).json() as { task: Task }).task;
    const p3 = await prompt(t3);
    expect(p3).toContain("@neon-dark");
    expect(p3).toContain("NEON_DARK_RULE");
    expect(p3).not.toContain("DEFAULT_CREAM_RULE");

    // 4. Skill mentioning @neon-dark next to markdown formatting still overrides default.
    const boldSkillRes = await api("POST", "/skills", {
      name: "chapter-cards-bold",
      description: "Builds chapter cards",
      content: "Always draw chapter cards in **@neon-dark**.",
    });
    expect(boldSkillRes.status).toBe(201);
    const { skill: boldSkill } = await boldSkillRes.json() as { skill: { id: string } };
    const t4 = (await (await api("POST", `/projects/${project.id}/tasks`, {
      agent: "claude",
      instruction: "Run /chapter-cards-bold",
      context: { skillIds: [boldSkill.id] },
    })).json() as { task: Task }).task;
    const p4 = await prompt(t4);
    expect(p4).toContain("NEON_DARK_RULE");
    expect(p4).not.toContain("DEFAULT_CREAM_RULE");
    expect(defGuide.id).not.toBe(altGuide.id);
  });

  it("persists captionStyle through CRUD and style_guide_edit, injects it into prompts, and resolves active style guides by priority", async () => {
    const defCaption = { fontFamily: "Inter", fontWeight: "bold" as const, color: "#FFFFFF", backgroundColor: "#000000CC", y: 0.85 };
    const altCaption = { fontFamily: "JetBrains Mono", fontWeight: "semibold" as const, color: "#E2E8F0", highlightColor: "#38BDF8", y: 0.82 };

    const defRes = await api("POST", "/style-guides", {
      name: "cap-default",
      description: "Default caption look",
      instructions: "Clean white Inter bold captions.",
      captionStyle: defCaption,
      isDefault: true,
    });
    expect(defRes.status).toBe(201);
    const defGuide = (await defRes.json() as { styleGuide: StyleGuideRecord }).styleGuide;
    expect(defGuide.captionStyle).toEqual(defCaption);

    const altGuide = (await (await api("POST", "/style-guides", {
      name: "cap-alt",
      description: "Mono caption look",
      instructions: "Monospace captions with cyan highlight.",
      captionStyle: altCaption,
    })).json() as { styleGuide: StyleGuideRecord }).styleGuide;

    // 1. Plain task -> active style guide is default, and system prompt includes ### Caption style.
    const tDefault = (await (await api("POST", `/projects/${project.id}/tasks`, {
      agent: "claude",
      instruction: "/add-captions",
    })).json() as { task: Task }).task;
    const pDefault = await prompt(tDefault);
    expect(pDefault).toContain("### Caption style");
    expect(pDefault).toContain(`"fontWeight": "bold"`);

    const activeDefaultRes = await api("GET", `/style-guides/active?projectId=${project.id}&taskId=${tDefault.id}`);
    expect(activeDefaultRes.status).toBe(200);
    const activeDefault = await activeDefaultRes.json() as { styleGuides: Array<{ name: string; reason: string; captionStyle?: Record<string, unknown> }> };
    expect(activeDefault.styleGuides).toEqual([expect.objectContaining({ name: "cap-default", reason: "default", captionStyle: defCaption })]);

    // 2. Chat @mention -> active style guide is mentioned guide instead of default.
    const tMentioned = (await (await api("POST", `/projects/${project.id}/tasks`, {
      agent: "claude",
      instruction: "/add-captions in @cap-alt",
      context: { styleGuideIds: [altGuide.id] },
    })).json() as { task: Task }).task;
    const activeMentionRes = await api("GET", `/style-guides/active?projectId=${project.id}&taskId=${tMentioned.id}`);
    expect(activeMentionRes.status).toBe(200);
    const activeMention = await activeMentionRes.json() as { styleGuides: Array<{ name: string; reason: string; captionStyle?: Record<string, unknown> }> };
    expect(activeMention.styleGuides).toEqual([expect.objectContaining({ name: "cap-alt", reason: "mentioned", captionStyle: altCaption })]);

    // 3. style_guide_edit saves updated captionStyle and PATCH with captionStyle: null clears it.
    const editRes = await api("POST", `/style-guides/${altGuide.id}/edit`, { prompt: "Use uppercase captions.", agent: "claude" });
    expect(editRes.status).toBe(201);
    const { task: editTask } = await editRes.json() as { task: Task };
    const startedAt = "2026-11-26T12:00:00.000Z";
    saveTask(workspace.ctx, { ...editTask, state: "running", hostId: "host_1", startedAt });
    const saveRes = await api(
      "POST",
      `/projects/${project.id}/tasks/${editTask.id}/style-guide-edit`,
      {
        styleGuideId: altGuide.id,
        hostId: "host_1",
        instructions: "Uppercase mono captions.",
        captionStyle: { ...altCaption, uppercase: true },
      },
      { [TASK_HEADER]: editTask.id, [ATTEMPT_HEADER]: startedAt },
    );
    expect(saveRes.status).toBe(200);
    const saved = (await saveRes.json() as { styleGuide: StyleGuideRecord }).styleGuide;
    expect(saved.captionStyle).toEqual({ ...altCaption, uppercase: true });

    const clearRes = await api("PUT", `/style-guides/${altGuide.id}`, { captionStyle: null });
    expect(clearRes.status).toBe(200);
    expect((await clearRes.json() as { styleGuide: StyleGuideRecord }).styleGuide.captionStyle).toBeUndefined();
  });
});

describe("live preview rendering", () => {
  it.skipIf(!hasChrome())("renders a 16:9 PNG preview and returns its HTML source", async () => {
    const guide = (await (await api("POST", "/style-guides", { name: "live-preview-test" })).json() as { styleGuide: StyleGuideRecord }).styleGuide;
    const html = `<!doctype html><html><head><style>html,body{margin:0;width:100%;height:100%;background:#111;color:#fff;display:flex;align-items:center;justify-content:center;font:700 48px sans-serif;}</style></head><body>STYLE SHEET</body></html>`;

    const renderRes = await api("POST", `/style-guides/${guide.id}/preview`, { html, width: 640, height: 360 });
    expect(renderRes.status).toBe(200);
    const rendered = await renderRes.json() as { styleGuide?: StyleGuideRecord; missingFonts: string[] };
    expect(rendered.missingFonts).toEqual([]);
    expect(rendered.styleGuide?.preview).toMatchObject({ width: 640, height: 360 });

    const imgRes = await api("GET", `/style-guides/${guide.id}/preview`);
    expect(imgRes.status).toBe(200);
    expect(imgRes.headers.get("content-type")).toBe("image/png");
    const png = Buffer.from(await imgRes.arrayBuffer());
    expect(png.subarray(1, 4).toString()).toBe("PNG");

    const srcRes = await api("GET", `/style-guides/${guide.id}/preview/source`);
    expect(srcRes.status).toBe(200);
    const src = await srcRes.json() as { html: string; width: number; height: number };
    expect(src.html).toContain("STYLE SHEET");
    expect([src.width, src.height]).toEqual([640, 360]);
  });
});

describe("style guide transitions, sound effects, and camera color looks", () => {
  it("streams built-in starter SFX (including Range requests), imports built-in and custom SFX into project media with dedupe, and cleans up deleted assets", async () => {
    const wavRes = await api("GET", "/style-guides/sounds/builtin/soft-whoosh");
    expect(wavRes.status).toBe(200);
    expect(wavRes.headers.get("content-type")).toBe("audio/wav");
    const wavBytes = new Uint8Array(await wavRes.arrayBuffer());
    expect(Buffer.from(wavBytes.subarray(0, 4)).toString("ascii")).toBe("RIFF");

    const rangeRes = await api("GET", "/style-guides/sounds/builtin/soft-whoosh", undefined, { Range: "bytes=0-31" });
    expect(rangeRes.status).toBe(206);
    expect((await rangeRes.arrayBuffer()).byteLength).toBe(32);

    const createdRes = await api("POST", "/style-guides", {
      name: "motion-audio-color",
      description: "Full studio kit",
      isDefault: true,
      transitions: [
        { id: "tr_push", name: "Section push", type: "push", duration: 0.4, direction: "left", soundId: "sfx_whoosh", usageRule: "Default between sections", isDefault: true },
      ],
      sounds: [
        { id: "sfx_whoosh", name: "Soft whoosh", source: "builtin", builtInId: "soft-whoosh", volumeDb: -14, duration: 0.45, usageRule: "With section push" },
      ],
      colorLook: {
        name: "Warm Studio",
        notes: "Gentle warmth and soft highlights",
        adjustments: { exposure: 0.15, contrast: 1.06, warmth: 0.22, highlights: -0.2 },
      },
    });
    expect(createdRes.status).toBe(201);
    const { styleGuide: guide } = await createdRes.json() as { styleGuide: StyleGuideRecord };
    expect(guide.transitions).toHaveLength(1);
    expect(guide.sounds).toHaveLength(1);
    expect(guide.colorLook?.name).toBe("Warm Studio");

    const wavForm = new FormData();
    wavForm.append("file", new Blob([wavBytes], { type: "audio/wav" }), "custom-swoosh.wav");
    const wavUp = await api("POST", `/style-guides/${guide.id}/assets`, wavForm);
    expect(wavUp.status).toBe(201);
    const { asset: audioAsset } = await wavUp.json() as { asset: StyleGuideAsset };

    const lutForm = new FormData();
    lutForm.append("file", new Blob(["LUT_3D_SIZE 2\n0 0 0\n1 0 0\n0 1 0\n1 1 0\n0 0 1\n1 0 1\n0 1 1\n1 1 1\n"], { type: "text/plain" }), "StudioWarm.cube");
    const lutUp = await api("POST", `/style-guides/${guide.id}/assets`, lutForm);
    expect(lutUp.status).toBe(201);
    const { asset: lutAsset } = await lutUp.json() as { asset: StyleGuideAsset };

    const updatedRes = await api("PUT", `/style-guides/${guide.id}`, {
      sounds: [
        ...guide.sounds,
        { id: "sfx_custom", name: "Custom swoosh", source: "asset", assetId: audioAsset.id, volumeDb: -12, usageRule: "When lower thirds enter" },
      ],
      colorLook: {
        ...guide.colorLook!,
        lutAssetId: lutAsset.id,
        lutName: lutAsset.name,
      },
    });
    expect(updatedRes.status).toBe(200);

    const editTask = (await (await api("POST", `/projects/${project.id}/tasks`, {
      agent: "claude",
      instruction: "Grade cameras and add transitions",
    })).json() as { task: Task }).task;
    const builtPrompt = await prompt(editTask);
    expect(builtPrompt).toContain("### Preferred transitions");
    expect(builtPrompt).toContain("Section push [Default]: push left, 0.4 s");
    expect(builtPrompt).toContain("### Sound effects (SFX)");
    expect(builtPrompt).toContain("Custom swoosh");
    expect(builtPrompt).toContain("### Camera color look");
    expect(builtPrompt).toContain(`${guide.id}/assets/${lutAsset.id}/${lutAsset.name}`);

    const imp1Res = await api("POST", `/projects/${project.id}/media/from-style-sound`, {
      styleGuideId: guide.id,
      soundId: "sfx_whoosh",
    });
    expect(imp1Res.status).toBe(201);
    const imp1 = await imp1Res.json() as { media: MediaAsset; volumeDb: number; volume: number };
    expect(imp1.media.kind).toBe("audio");
    expect(imp1.volumeDb).toBe(-14);
    expect(imp1.volume).toBeCloseTo(0.1995, 3);

    const imp2Res = await api("POST", `/projects/${project.id}/media/from-style-sound`, {
      builtInId: "soft-whoosh",
    });
    expect(imp2Res.status).toBe(201);
    const imp2 = await imp2Res.json() as { media: MediaAsset };
    expect(imp2.media.id).toBe(imp1.media.id);

    const delLutRes = await api("DELETE", `/style-guides/${guide.id}/assets/${lutAsset.id}`);
    expect(delLutRes.status).toBe(200);
    const afterDel = (await delLutRes.json() as { styleGuide: StyleGuideRecord }).styleGuide;
    expect(afterDel.colorLook?.lutAssetId).toBeUndefined();
    expect(afterDel.assets.some(a => a.id === lutAsset.id)).toBe(false);
  });

  it("allows style_guide_edit tasks to update transitions, sounds, and colorLook without replacing instructions", async () => {
    const guide = (await (await api("POST", "/style-guides", {
      name: "keep-instructions",
      instructions: "ORIGINAL_GRAPHICS_RULES",
    })).json() as { styleGuide: StyleGuideRecord }).styleGuide;

    const { task } = await (await api("POST", `/style-guides/${guide.id}/edit`, {
      prompt: "Add a whip transition and warm look",
      agent: "claude",
    })).json() as { task: Task };
    const startedAt = "2026-11-26T10:00:00.000Z";
    saveTask(workspace.ctx, { ...task, state: "running", hostId: "host_1", startedAt });

    const saveRes = await api(
      "POST",
      `/projects/${project.id}/tasks/${task.id}/style-guide-edit`,
      {
        styleGuideId: guide.id,
        hostId: "host_1",
        transitions: [{ id: "tr_w", name: "Quick whip", type: "whip", duration: 0.3, direction: "left", soundId: "builtin:airy-slide", usageRule: "Into demos", isDefault: true }],
        colorLook: { name: "Warm Studio", notes: "Clean warm look", adjustments: { warmth: 0.18 } },
      },
      { [TASK_HEADER]: task.id, [ATTEMPT_HEADER]: startedAt },
    );
    expect(saveRes.status).toBe(200);
    const { styleGuide: updated } = await saveRes.json() as { styleGuide: StyleGuideRecord };
    expect(updated.instructions).toBe("ORIGINAL_GRAPHICS_RULES");
    expect(updated.transitions).toHaveLength(1);
    expect(updated.colorLook?.name).toBe("Warm Studio");
  });

  it("preserves existing saved graphic html when style_guide_edit keeps a graphic without resending its html", async () => {
    const guide = (await (await api("POST", "/style-guides", {
      name: "keep-graphic-html",
      instructions: "Rules",
    })).json() as { styleGuide: StyleGuideRecord }).styleGuide;
    await api("PUT", `/style-guides/${guide.id}`, {
      graphics: [{ id: "gfx_card", name: "Card", kind: "graphic", html: "<div data-slot=\"title\">Saved</div>", editableText: true, usageRule: "Main" }],
    });

    const { task } = await (await api("POST", `/style-guides/${guide.id}/edit`, {
      prompt: "Add a second card while keeping the first",
      agent: "claude",
    })).json() as { task: Task };
    const startedAt = "2026-11-26T10:00:00.000Z";
    saveTask(workspace.ctx, { ...task, state: "running", hostId: "host_1", startedAt });

    const saveRes = await api(
      "POST",
      `/projects/${project.id}/tasks/${task.id}/style-guide-edit`,
      {
        styleGuideId: guide.id,
        hostId: "host_1",
        graphics: [
          { id: "gfx_card", name: "Card", kind: "graphic", editableText: true, usageRule: "Updated rule" },
          { id: "gfx_card_2", name: "Card 2", kind: "graphic", html: "<div>New</div>", editableText: true, usageRule: "Alt" },
        ],
      },
      { [TASK_HEADER]: task.id, [ATTEMPT_HEADER]: startedAt },
    );
    expect(saveRes.status).toBe(200);
    const { styleGuide: updated } = await saveRes.json() as { styleGuide: StyleGuideRecord };
    expect(updated.graphics).toHaveLength(2);
    expect(updated.graphics[0]).toMatchObject({ id: "gfx_card", html: "<div data-slot=\"title\">Saved</div>", usageRule: "Updated rule" });

    // Brand-new graphic without html or assetId is still rejected.
    const badRes = await api(
      "POST",
      `/projects/${project.id}/tasks/${task.id}/style-guide-edit`,
      {
        styleGuideId: guide.id,
        hostId: "host_1",
        graphics: [{ id: "gfx_brand_new", name: "Empty", kind: "graphic", editableText: true, usageRule: "" }],
      },
      { [TASK_HEADER]: task.id, [ATTEMPT_HEADER]: startedAt },
    );
    expect(badRes.status).toBe(400);
  });

  it("imports a portable .style.json file defining graphics, transitions, sounds, and color look, and reads YAML docs", async () => {
    const def = {
      version: 1,
      name: "dropped-studio-kit",
      description: "Full dropped style kit",
      instructions: "## Typography\nUse SF Pro Display.",
      sounds: [{ name: "Soft whoosh", builtInId: "soft-whoosh", volumeDb: -15 }],
      transitions: [{ name: "Chapter push", type: "push", duration: 0.4, direction: "left", sound: "Soft whoosh", usageRule: "Between chapters", isDefault: true }],
      colorLook: { name: "Warm Filmic", notes: "Soft highlight rolloff", adjustments: { exposure: 0.15, warmth: 0.22, highlights: -0.2 } },
    };

    const form = new FormData();
    form.append("file", new Blob([JSON.stringify(def)], { type: "application/json" }), "dropped-studio-kit.style.json");
    const impRes = await api("POST", "/style-guides/import-file", form);
    expect(impRes.status).toBe(201);
    const impBody = await impRes.json() as { imported: true; styleGuide: StyleGuideRecord };
    expect(impBody.imported).toBe(true);
    expect(impBody.styleGuide.name).toBe("dropped-studio-kit");
    expect(impBody.styleGuide.transitions).toHaveLength(1);
    expect(impBody.styleGuide.sounds).toHaveLength(1);
    expect(impBody.styleGuide.colorLook?.name).toBe("Warm Filmic");

    // Updating an existing guide in place via ?styleGuideId=
    const updForm = new FormData();
    updForm.append("file", new Blob([JSON.stringify({ description: "Updated via file drop", colorLook: { name: "Cool Studio", adjustments: { warmth: -0.15 } } })], { type: "application/json" }), "update.style.json");
    const updRes = await api("POST", `/style-guides/import-file?styleGuideId=${impBody.styleGuide.id}`, updForm);
    expect(updRes.status).toBe(200);
    const updBody = await updRes.json() as { imported: true; styleGuide: StyleGuideRecord };
    expect(updBody.imported).toBe(true);
    expect(updBody.styleGuide.description).toBe("Updated via file drop");
    expect(updBody.styleGuide.transitions).toHaveLength(1); // untouched section preserved
    expect(updBody.styleGuide.colorLook?.name).toBe("Cool Studio");

    // Unrecognized JSON returns { imported: false } so UI routes it to Scarlet in chat
    const otherForm = new FormData();
    otherForm.append("file", new Blob([JSON.stringify({ figmaTokens: { primary: "#111" } })], { type: "application/json" }), "tokens.json");
    const otherRes = await api("POST", "/style-guides/import-file", otherForm);
    expect(otherRes.status).toBe(200);
    expect(await otherRes.json()).toEqual({ imported: false });

    // YAML settings file uploaded as asset is readable via attachment_read
    const yamlForm = new FormData();
    yamlForm.append("file", new Blob(["transitions:\n  - type: push\n    duration: 0.4\n"], { type: "text/yaml" }), "style.yaml");
    const yamlUp = await api("POST", `/style-guides/${impBody.styleGuide.id}/assets`, yamlForm);
    expect(yamlUp.status).toBe(201);
    const { asset: yamlAsset } = await yamlUp.json() as { asset: StyleGuideAsset };
    const readRes = await api("POST", `/style-guides/${impBody.styleGuide.id}/assets/${yamlAsset.id}/read`, {});
    expect(readRes.status).toBe(200);
    const readDoc = await readRes.json() as { text?: string };
    expect(readDoc.text).toContain("type: push");
  });

  it("exports a full .style.json via GET /style-guides/:id/export and restores preview and assets on import", async () => {
    const createRes = await api("POST", "/style-guides", {
      name: "exportable-kit",
      description: "Bold orange editorial",
      instructions: "# Exportable Kit\nUse #FF5033.",
    });
    expect(createRes.status).toBe(201);
    const { styleGuide: created } = await createRes.json() as { styleGuide: StyleGuideRecord };

    const lutForm = new FormData();
    lutForm.append("file", new Blob(["TITLE TestLUT\n"], { type: "text/plain" }), "Test.cube");
    const lutUp = await api("POST", `/style-guides/${created.id}/assets`, lutForm);
    expect(lutUp.status).toBe(201);
    const { asset: lutAsset } = await lutUp.json() as { asset: StyleGuideAsset };

    const putRes = await api("PUT", `/style-guides/${created.id}`, {
      colorLook: { name: "Test LUT", lutAssetId: lutAsset.id, lutName: "Test.cube", adjustments: { warmth: 0.1 } },
    });
    expect(putRes.status).toBe(200);

    // Seed a valid PNG preview on disk and in the style guide record.
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      0x00, 0x00, 0x05, 0x00, 0x00, 0x00, 0x02, 0xd0,
      0x08, 0x02, 0x00, 0x00, 0x00,
    ]);
    const previewDir = workspace.ctx.paths.styleGuidePreview(created.id);
    mkdirSync(previewDir, { recursive: true });
    writeFileSync(join(previewDir, "preview.png"), pngBytes);
    writeFileSync(join(previewDir, "index.html"), "<html><body>Preview</body></html>", "utf8");
    const current = workspace.ctx.repos.styleGuides.get(created.id)!;
    workspace.ctx.repos.styleGuides.put({
      ...current,
      preview: { updatedAt: new Date().toISOString(), width: 1280, height: 720 },
    });

    const expRes = await api("GET", `/style-guides/${created.id}/export`);
    expect(expRes.status).toBe(200);
    const { definition } = await expRes.json() as { definition: Record<string, unknown> };
    expect(definition.name).toBe("exportable-kit");
    expect(definition.preview).toMatchObject({ width: 1280, height: 720, pngBase64: pngBytes.toString("base64") });
    expect(definition.assets).toEqual([expect.objectContaining({ id: lutAsset.id, name: "Test.cube" })]);

    const impForm = new FormData();
    impForm.append("file", new Blob([JSON.stringify(definition)], { type: "application/json" }), "exportable-kit.style.json");
    const impRes = await api("POST", "/style-guides/import-file", impForm);
    expect(impRes.status).toBe(201);
    const { styleGuide: imported } = await impRes.json() as { imported: true; styleGuide: StyleGuideRecord };
    expect(imported.name).toBe("exportable-kit-2");
    expect(imported.preview).toMatchObject({ width: 1280, height: 720 });
    expect(imported.colorLook?.lutName).toBe("Test.cube");
    expect(imported.colorLook?.lutAssetId).toBeTruthy();

    const previewRes = await api("GET", `/style-guides/${imported.id}/preview`);
    expect(previewRes.status).toBe(200);
    expect(Buffer.from(await previewRes.arrayBuffer())).toEqual(pngBytes);

    const sourceRes = await api("GET", `/style-guides/${imported.id}/preview/source`);
    expect(sourceRes.status).toBe(200);
    expect(await sourceRes.json()).toMatchObject({ html: "<html><body>Preview</body></html>", width: 1280, height: 720 });

    const assetRes = await api("GET", `/style-guides/${imported.id}/assets/${imported.colorLook!.lutAssetId}`);
    expect(assetRes.status).toBe(200);
    expect(await assetRes.text()).toBe("TITLE TestLUT\n");
  });

  it("imports a style guide graphic into a project via /media/from-style-media and serves its thumbnail", async () => {
    const mediaProject = workspace.ctx.repos.projects.insert(createProject("Media Import Demo"));
    const createRes = await api("POST", "/style-guides", { name: "brand-graphics" });
    const { styleGuide: guide } = await createRes.json() as { styleGuide: StyleGuideRecord };

    // Valid 1x1 transparent PNG so real ffprobe in route tests can probe it.
    const tinyPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      "base64",
    );
    const fd = new FormData();
    fd.append("file", new Blob([tinyPng], { type: "image/png" }), "corner-bug.png");
    const upRes = await api("POST", `/style-guides/${guide.id}/assets`, fd);
    expect(upRes.status).toBe(201);
    const { asset } = await upRes.json() as { asset: { id: string } };

    const putRes = await api("PUT", `/style-guides/${guide.id}`, {
      graphics: [{
        id: "gfx_bug",
        name: "Corner bug",
        kind: "overlay",
        assetId: asset.id,
        editableText: false,
        placement: "top right",
        hasAlpha: true,
        usageRule: "Whole video",
      }],
    });
    expect(putRes.status).toBe(200);

    const thumbRes = await api("GET", `/style-guides/${guide.id}/graphics/gfx_bug/thumbnail`);
    expect(thumbRes.status).toBe(200);
    expect(thumbRes.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await thumbRes.arrayBuffer())).toEqual(tinyPng);

    const missingThumb = await api("GET", `/style-guides/${guide.id}/graphics/gfx_nope/thumbnail`);
    expect(missingThumb.status).toBe(404);

    const imp1 = await api("POST", `/projects/${mediaProject.id}/media/from-style-media`, {
      styleGuideId: guide.id,
      graphicId: "gfx_bug",
    });
    expect(imp1.status).toBe(201);
    const body1 = await imp1.json() as { media: { id: string; kind: string }; name: string; graphicKind: string; placement: string };
    expect(body1).toMatchObject({ name: "Corner bug", graphicKind: "overlay", placement: "top right" });
    expect(body1.media.kind).toBe("graphic");

    // Re-importing deduplicates cleanly.
    const imp2 = await api("POST", `/projects/${mediaProject.id}/media/from-style-media`, {
      styleGuideId: guide.id,
      graphicId: "gfx_bug",
    });
    expect(imp2.status).toBe(201);
    const body2 = await imp2.json() as { media: { id: string } };
    expect(body2.media.id).toBe(body1.media.id);
  });

  it("uploads custom preview footage, pulls from an existing project video, supports task updates, and resets cleanly", async () => {
    const createRes = await api("POST", "/style-guides", { name: "backdrop-kit" });
    const { styleGuide: guide } = await createRes.json() as { styleGuide: StyleGuideRecord };

    // Before anything is set, GET returns 404.
    expect((await api("GET", `/style-guides/${guide.id}/preview-backdrop`)).status).toBe(404);

    // 1. Upload an image via multipart form data.
    const sampleFrame = readFileSync(join(process.cwd(), "..", "web", "public", "sample-frame.jpg"));
    const fd = new FormData();
    fd.append("file", new Blob([sampleFrame], { type: "image/jpeg" }), "studio-still.jpg");
    const uploadRes = await api("POST", `/style-guides/${guide.id}/preview-backdrop`, fd);
    expect(uploadRes.status).toBe(200);
    const { styleGuide: afterUpload } = await uploadRes.json() as { styleGuide: StyleGuideRecord };
    expect(afterUpload.previewBackdrop).toMatchObject({
      kind: "image",
      name: "studio-still.jpg",
    });
    expect(afterUpload.previewBackdrop!.width).toBeGreaterThan(0);
    expect(afterUpload.previewBackdrop!.height).toBeGreaterThan(0);

    const posterRes = await api("GET", `/style-guides/${guide.id}/preview-backdrop?variant=poster`);
    expect(posterRes.status).toBe(200);
    expect(posterRes.headers.get("content-type")).toBe("image/jpeg");
    expect((await posterRes.arrayBuffer()).byteLength).toBeGreaterThan(20);

    // 2. Reject non-visual files cleanly.
    const badFd = new FormData();
    badFd.append("file", new Blob(["not an image"], { type: "text/plain" }), "notes.txt");
    const badRes = await api("POST", `/style-guides/${guide.id}/preview-backdrop`, badFd);
    expect(badRes.status).toBe(400);

    // 3. Seed an existing project with a real video file and list preview sources.
    const sampleMp4 = join(process.cwd(), "..", "web", "public", "sample.mp4");
    const mediaDir = workspace.ctx.paths.media(project.id);
    mkdirSync(mediaDir, { recursive: true });
    const destClip = join(mediaDir, "interview-cam.mp4");
    writeFileSync(destClip, readFileSync(sampleMp4));
    const mediaAsset: MediaAsset = {
      id: "med_interview",
      projectId: project.id,
      kind: "video",
      name: "interview-cam.mp4",
      path: "interview-cam.mp4",
      duration: 20,
      width: 640,
      height: 360,
      fps: 30,
      hasAudio: true,
      hash: "h_interview",
      status: "ready",
      createdAt: new Date().toISOString(),
    };
    workspace.ctx.repos.projects.putMedia(project.id, mediaAsset, "ready");

    const sourcesRes = await api("GET", "/style-guides/preview-sources");
    expect(sourcesRes.status).toBe(200);
    const { projects } = await sourcesRes.json() as {
      projects: Array<{ projectId: string; projectName: string; clips: Array<{ mediaId: string; name: string; kind: string; suggestedTime: number }> }>;
    };
    expect(projects).toHaveLength(1);
    expect(projects[0]).toMatchObject({ projectId: project.id, projectName: "Style Guides Test" });
    expect(projects[0]!.clips[0]).toMatchObject({ mediaId: "med_interview", name: "interview-cam.mp4", kind: "video" });

    // 4. Pull a looping video clip from that existing project video.
    const fromVideoRes = await api("POST", `/style-guides/${guide.id}/preview-backdrop`, {
      projectId: project.id,
      mediaId: "med_interview",
      time: 2,
      mode: "video",
    });
    expect(fromVideoRes.status).toBe(200);
    const { styleGuide: afterVideo } = await fromVideoRes.json() as { styleGuide: StyleGuideRecord };
    expect(afterVideo.previewBackdrop).toMatchObject({
      kind: "video",
      name: "interview-cam.mp4",
      sourceProjectId: project.id,
      sourceProjectName: "Style Guides Test",
      sourceMediaId: "med_interview",
      sourceTime: 2,
    });
    expect(afterVideo.previewBackdrop!.duration).toBeGreaterThan(0);

    const videoRes = await api("GET", `/style-guides/${guide.id}/preview-backdrop?variant=video`);
    expect(videoRes.status).toBe(200);
    expect(videoRes.headers.get("content-type")).toBe("video/mp4");
    expect((await videoRes.arrayBuffer()).byteLength).toBeGreaterThan(1000);

    // 5. Authorized style_guide_edit task can auto-grab from existing video (omitting projectId/mediaId) and clear it.
    const editStart = await api("POST", `/style-guides/${guide.id}/edit`, { prompt: "get from existing video for the preview" });
    expect(editStart.status).toBe(201);
    const { task: editTask } = await editStart.json() as { task: Task };
    const startedAt = "2026-12-02T12:00:00.000Z";
    const claimed = { ...editTask, state: "running" as const, hostId: "host_1", startedAt };
    saveTask(workspace.ctx, claimed);

    const taskPromptText = await prompt(claimed);
    expect(taskPromptText).toContain("style_guide_preview_backdrop");
    expect(taskPromptText).toContain("Design preview background:");

    const taskSetRes = await api(
      "POST",
      `/projects/${claimed.projectId}/tasks/${claimed.id}/style-guide-preview-backdrop`,
      { styleGuideId: guide.id, hostId: "host_1", action: "set", mode: "image", time: 3 },
      { [TASK_HEADER]: claimed.id, [ATTEMPT_HEADER]: startedAt },
    );
    expect(taskSetRes.status).toBe(200);
    const { styleGuide: afterTaskSet } = await taskSetRes.json() as { styleGuide: StyleGuideRecord };
    expect(afterTaskSet.previewBackdrop).toMatchObject({
      kind: "image",
      name: "interview-cam.mp4",
      sourceMediaId: "med_interview",
      sourceTime: 3,
    });

    // Wrong hostId is forbidden.
    const badHost = await api(
      "POST",
      `/projects/${claimed.projectId}/tasks/${claimed.id}/style-guide-preview-backdrop`,
      { styleGuideId: guide.id, hostId: "wrong_host", action: "clear" },
      { [TASK_HEADER]: claimed.id, [ATTEMPT_HEADER]: startedAt },
    );
    expect(badHost.status).toBe(403);

    // 6. Reset clears metadata and removes files on disk.
    const delRes = await api("DELETE", `/style-guides/${guide.id}/preview-backdrop`);
    expect(delRes.status).toBe(200);
    const { styleGuide: afterReset } = await delRes.json() as { styleGuide: StyleGuideRecord };
    expect(afterReset.previewBackdrop).toBeUndefined();
    expect((await api("GET", `/style-guides/${guide.id}/preview-backdrop`)).status).toBe(404);
  });
});
