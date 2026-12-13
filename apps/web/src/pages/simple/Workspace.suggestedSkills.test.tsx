// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Task } from "@scarlet/shared";
import { buildDb, PRJ } from "../../lib/mock/fixtures";
import { api } from "../../lib/client";
import { useProjectStore, type ProjectData } from "../../stores/project";
import { useSkillsStore } from "../../stores/skills";
import { useUiStore } from "../../stores/ui";
import { SimpleWorkspace } from "../SimpleWorkspace";

function stubMedia() {
  Object.defineProperty(HTMLMediaElement.prototype, "pause", { configurable: true, value: vi.fn() });
  Object.defineProperty(HTMLMediaElement.prototype, "play", { configurable: true, value: vi.fn(() => Promise.resolve()) });
  Object.defineProperty(HTMLMediaElement.prototype, "load", { configurable: true, value: vi.fn() });
}

describe("starter skill suggestions in the workspace", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  const initialUi = useUiStore.getState();
  const initialProject = useProjectStore.getState();
  const initialSkills = useSkillsStore.getState();

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    stubMedia();
    localStorage.clear();
    useUiStore.setState(initialUi, true);
    useProjectStore.setState(initialProject, true);
    useSkillsStore.setState(initialSkills, true);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    localStorage.clear();
    useUiStore.setState(initialUi, true);
    useProjectStore.setState(initialProject, true);
    useSkillsStore.setState(initialSkills, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function renderWorkspace(opts: { editorRequests: number | null; editorUsageLoaded?: boolean; tasks?: Task[] }) {
    const db = buildDb();
    const project = db.projects.find(p => p.id === PRJ)!;
    const data: ProjectData = {
      id: PRJ,
      project,
      timeline: db.timelines[project.head!]!,
      media: project.media,
      changes: [],
      notes: [],
      renders: [],
      tasks: opts.tasks ?? [],
      taskEvents: {},
      versions: db.versions[PRJ]!,
    };
    useProjectStore.setState({
      current: data,
      list: [db.summaries[PRJ]!],
      listStatus: "ready",
      status: "ready",
      load: vi.fn(),
      refreshHead: vi.fn(),
      loadTaskEvents: vi.fn().mockResolvedValue(undefined),
    });
    useSkillsStore.setState({ status: "ready", skills: db.skills, load: vi.fn().mockResolvedValue(undefined) });
    useUiStore.setState({
      editorRequests: opts.editorRequests,
      editorUsageLoaded: opts.editorUsageLoaded ?? true,
      sampleThreadId: null,
      skillSuggestionsDismissed: false,
    });
    vi.spyOn(api, "renders").mockResolvedValue({ renders: [] });
    vi.spyOn(api, "preparePlayback").mockResolvedValue(undefined);
    vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [] });
    vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true, editorRequests: opts.editorRequests ?? 0 });
    vi.spyOn(api, "branches").mockResolvedValue({ branches: [{ name: "main", head: project.head, settings: project.settings }] });
    await act(async () => {
      root.render(<MemoryRouter initialEntries={[`/p/${PRJ}`]}><SimpleWorkspace /></MemoryRouter>);
    });
    await act(async () => {});
  }

  it("shows suggested skills above the input box for a first-time user with an empty project", async () => {
    await renderWorkspace({ editorRequests: 0, tasks: [] });
    const panel = container.querySelector(".composer-suggestions");
    expect(panel?.textContent).not.toContain("Try a skill");
    expect(panel?.querySelector(".composer-suggestion + .composer-suggestions-all")?.textContent).toBe("All skills");
    const labels = Array.from(container.querySelectorAll(".composer-suggestion")).map(el => el.textContent);
    expect(labels).toEqual(["Talking head", "Short", "Product demo", "Podcast", "Vlog"]);
  });

  it("still shows suggested skills in the built-in sample project before the editor sends a real request", async () => {
    const sampleTask = Task.parse({
      id: "tsk_sample_1",
      projectId: PRJ,
      kind: "edit",
      agent: "claude",
      instruction: "Make it about 30 seconds",
      context: { message: "Make it about 30 seconds", sample: true },
      state: "done",
      createdBy: { type: "human", name: "Editor" },
      changeIds: [],
      createdAt: "2026-12-01T10:00:00.000Z",
    });
    await renderWorkspace({ editorRequests: 0, tasks: [sampleTask] });
    expect(container.querySelector(".composer-suggestions")).not.toBeNull();
    expect(container.querySelector(".sample-project-start button")?.textContent).toContain("Edit my own footage");
  });

  it("recognizes an older sample by its saved request even after more work, never by the project name", async () => {
    const task = buildDb().tasks.find(task => task.kind === "edit" && task.projectId === PRJ)!;
    await renderWorkspace({ editorRequests: 3, tasks: [task] });
    const current = useProjectStore.getState().current!;
    await act(async () => useProjectStore.setState({
      current: { ...current, project: { ...current.project, name: "Sample: Scott Kelly on bullying" } },
    }));
    expect(container.querySelector(".sample-project-start")).toBeNull();
    await act(async () => useUiStore.getState().setEditorUsage(3, task.id));
    expect(container.querySelector(".sample-project-start")).not.toBeNull();
    await act(async () => useUiStore.getState().setEditorUsage(3, "another-project"));
    expect(container.querySelector(".sample-project-start")).toBeNull();
  });

  it("hides suggested skills once the editor has already used Scarlet or sent a request in this project", async () => {
    await renderWorkspace({ editorRequests: 3, tasks: [] });
    expect(container.querySelector(".composer-suggestions")).toBeNull();

    const realTask = Task.parse({
      id: "tsk_real_1",
      projectId: PRJ,
      kind: "edit",
      agent: "claude",
      instruction: "Tighten the intro",
      context: { message: "Tighten the intro" },
      state: "done",
      createdBy: { type: "human", name: "Editor" },
      changeIds: [],
      createdAt: "2026-12-01T10:00:00.000Z",
    });
    await renderWorkspace({ editorRequests: 1, tasks: [realTask] });
    expect(container.querySelector(".composer-suggestions")).toBeNull();
  });
});
