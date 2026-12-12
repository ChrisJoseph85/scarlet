import { execFileSync } from "node:child_process";
import { existsSync, fstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createProject } from "@scarlet/timeline";
import type { TransitionPack } from "@scarlet/shared";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken, editorToken, localUser } from "../auth.js";
import { scarletRenderAdapter } from "../render/scarletRender.js";
import { taskPrompt } from "../services/taskPrompts.js";
import { createTask } from "../services/tasks.js";
import { deleteTransitionPack, importTransitionPack, listTransitionPacks } from "../services/transitions.js";

describe("transition packs API", () => {
  let fixtureDir: string;
  let dataDir: string;
  let scarlet: ScarletApp;
  let token: string;
  let sampleMp4: string;
  let sampleMatte: string;

  beforeAll(() => {
    fixtureDir = mkdtempSync(join(tmpdir(), "scarlet-tx-api-"));
    dataDir = join(fixtureDir, "library");
    sampleMp4 = join(fixtureDir, "35mm-film_burn.mp4");
    sampleMatte = join(fixtureDir, "ink_wipe_matte.mp4");
    execFileSync("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", "color=c=#ff9933:s=160x90:r=30:d=0.6",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", sampleMp4,
    ]);
    execFileSync("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", "color=c=white:s=160x90:r=30:d=0.6",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", sampleMatte,
    ]);
    scarlet = createApp({ dataDir, env: {}, log: () => {} });
    const user = localUser(scarlet.ctx);
    token = accessToken(scarlet.ctx, user);
  });

  afterAll(async () => {
    await scarlet?.ctx.close();
    rmSync(fixtureDir, { recursive: true, force: true });
  });

  it("imports, lists, streams, and deletes custom transition packs globally", async () => {
    const empty = await scarlet.app.request("/api/transitions", { headers: { Authorization: `Bearer ${token}` } });
    expect(empty.status).toBe(200);
    expect(await empty.json()).toEqual({ packs: [] });

    // Import via JSON file path (desktop import flow) -> detects screen mode + friendly name.
    const pathImport = await scarlet.app.request("/api/transitions/import", {
      method: "POST",
      headers: { Authorization: `Bearer ${editorToken(scarlet.ctx)}`, "Content-Type": "application/json" },
      body: JSON.stringify({ path: sampleMp4 }),
    });
    expect(pathImport.status).toBe(201);
    const { pack: burnPack } = (await pathImport.json()) as { pack: TransitionPack };
    expect(burnPack.name).toBe("35mm film burn");
    expect(burnPack.mode).toBe("screen");
    expect(burnPack.duration).toBeGreaterThan(0.4);

    // Import via multipart upload -> filename with "matte" detects luma mode.
    const form = new FormData();
    form.append("file", new File([readFileSync(sampleMatte)], "ink_wipe_matte.mp4", { type: "video/mp4" }));
    const uploadImport = await scarlet.app.request("/api/transitions/import", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    });
    expect(uploadImport.status).toBe(201);
    const { pack: mattePack } = (await uploadImport.json()) as { pack: TransitionPack };
    expect(mattePack.name).toBe("Ink wipe matte");
    expect(mattePack.mode).toBe("luma");

    // List returns both packs newest-first.
    const listRes = await scarlet.app.request("/api/transitions", { headers: { Authorization: `Bearer ${token}` } });
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as { packs: TransitionPack[] };
    expect(listed.packs.map(p => p.id)).toEqual([mattePack.id, burnPack.id]);

    // Media endpoint streams video bytes cleanly.
    const mediaRes = await scarlet.app.request(`/api/transitions/${burnPack.id}/media`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(mediaRes.status).toBe(200);
    expect((await mediaRes.arrayBuffer()).byteLength).toBeGreaterThan(200);

    // Delete removes both manifest entry and file on disk.
    const storedFile = join(scarlet.ctx.paths.transitions, burnPack.path);
    expect(existsSync(storedFile)).toBe(true);
    const delRes = await scarlet.app.request(`/api/transitions/${burnPack.id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(delRes.status).toBe(200);
    expect(existsSync(storedFile)).toBe(false);

    const after = (await (await scarlet.app.request("/api/transitions", {
      headers: { Authorization: `Bearer ${token}` },
    })).json()) as { packs: TransitionPack[] };
    expect(after.packs.map(p => p.id)).toEqual([mattePack.id]);

    // Imported transition packs are automatically included in edit prompts without any alpha toggle.
    const project = scarlet.ctx.repos.projects.insert(createProject("Prompt pack check"));
    const task = createTask(scarlet.ctx, {
      projectId: project.id,
      kind: "edit",
      agent: "claude",
      instruction: "Use my wipe transition at 0:05",
      context: {},
      createdBy: { type: "human", name: "Editor" },
    });
    const prompt = taskPrompt(scarlet.ctx, task).systemPrompt;
    expect(prompt).toContain("# Imported transition packs");
    expect(prompt).toContain(`"${mattePack.name}" (packId: ${mattePack.id}`);
  });
});

// The probe is a stand-in that waits until it is let go, so imports can be lined up to finish together. No FFmpeg runs.
describe("the saved list of transition packs", () => {
  let directory: string;
  let scarlet: ScarletApp;
  let waiting: Array<() => void>;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "scarlet-tx-list-"));
    waiting = [];
    scarlet = createApp({
      dataDir: join(directory, "library"), env: {}, log: () => {},
      render: {
        ...scarletRenderAdapter,
        async probeMedia() {
          await new Promise<void>(resolve => { waiting.push(resolve); });
          return { kind: "video", duration: 0.6, width: 160, height: 90, fps: 30, hasAudio: false, hasAlpha: false };
        },
      },
    });
  });

  afterEach(async () => {
    await scarlet.ctx.close();
    rmSync(directory, { recursive: true, force: true });
  });

  async function* bytes() { yield new Uint8Array([1, 2, 3]); }
  const start = (name: string) => importTransitionPack(scarlet.ctx, { filename: `${name}.mp4`, stream: bytes() });
  const probing = async (count: number) => {
    for (let i = 0; i < 400 && waiting.length < count; i++) await new Promise(resolve => setTimeout(resolve, 5));
    expect(waiting).toHaveLength(count);
  };
  const letGo = () => { for (const resolve of waiting.splice(0)) resolve(); };

  it("keeps every pack when several are imported at once", async () => {
    const imports = Array.from({ length: 6 }, (_, i) => start(`burn-${i}`));
    await probing(6);
    letGo();
    const results = await Promise.allSettled(imports);
    expect(results.map(r => r.status)).toEqual(Array(6).fill("fulfilled"));
    const ids = results.map(r => (r as PromiseFulfilledResult<TransitionPack>).value.id);
    expect(listTransitionPacks(scarlet.ctx).map(p => p.id).sort()).toEqual([...ids].sort());
    // Nothing half-written is left beside the list.
    expect(readdirSync(scarlet.ctx.paths.transitions).filter(name => name.startsWith("index.json.")).sort()).toEqual([]);
  });

  it("keeps a pack that finishes importing while another is deleted", async () => {
    const first = start("old-wipe");
    await probing(1);
    letGo();
    const old = await first;

    const second = start("new-wipe");
    await probing(1);
    letGo();
    const [added] = await Promise.all([second, deleteTransitionPack(scarlet.ctx, old.id)]);
    expect(listTransitionPacks(scarlet.ctx).map(p => p.id)).toEqual([added.id]);
  });

  it.skipIf(process.platform === "win32")("doesn't leave a file open when it turns down a file that isn't a video", async () => {
    const notes = join(directory, "notes.txt");
    writeFileSync(notes, "not a transition");
    const { ino, dev } = statSync(notes);
    const openHandles = () => readdirSync("/dev/fd").filter(fd => {
      try {
        const info = fstatSync(Number(fd));
        return info.ino === ino && info.dev === dev;
      } catch {
        return false;
      }
    }).length;
    expect(openHandles()).toBe(0);

    const res = await scarlet.app.request("/api/transitions/import", {
      method: "POST",
      headers: { Authorization: `Bearer ${editorToken(scarlet.ctx)}`, "Content-Type": "application/json" },
      body: JSON.stringify({ path: notes }),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("unsupported_transition_file");
    // A stream opens its file a moment after it is made.
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(openHandles()).toBe(0);
  });
});
