// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { expect, it, vi } from "vitest";
import * as client from "../lib/client";
import { api } from "../lib/client";
import * as desktopModule from "../lib/desktop";
import { desktop } from "../lib/desktop";
import * as linkedDevices from "../lib/linkedDevices";
import { dropTargets } from "../lib/dropTargets";
import { pendingImports } from "../lib/pendingImports";
import * as upload from "../lib/upload";
import { createProject } from "@scarlet/timeline";
import { ScarletApiError } from "@scarlet/shared/clientTransport";
import { useLibraryTrash } from "../stores/libraryTrash";
import type { DeviceProjects, LinkedDevicesView, ProjectSummary } from "@scarlet/shared";
import { buildDb, PRJ } from "../lib/mock/fixtures";
import { useProjectStore } from "../stores/project";
import { loadTabs, projectTab, saveTabs } from "../stores/projectTabs";
import { useUiStore } from "../stores/ui";
import { ProjectsPage } from "./ProjectsPage";
import { UploadList, useUploader } from "../components/media/UploadDropzone";

it.each(["empty", "populated"])("can start a project from the %s library and creates it only on submit", async (library) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const previous = useProjectStore.getState();
  const previousUi = useUiStore.getState();
  const db = buildDb();
  const create = vi.fn().mockResolvedValue(db.projects.find(p => p.id === PRJ)!);
  const projects = library === "empty" ? [] : [{ ...db.summaries[PRJ]!, poster: null }];
  vi.spyOn(api, "projects").mockResolvedValue({ projects });
  useProjectStore.setState({ list: projects, listStatus: "ready", createProject: create });
  vi.spyOn(api, "trash").mockResolvedValue({ projects: [] });
  vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings });
  const picker = vi.spyOn(desktop, "pickFiles").mockResolvedValueOnce(["/clips/take-one.mov"]).mockResolvedValueOnce([]);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const button = (text: string, within: ParentNode = container) => [...within.querySelectorAll("button")].find(b => b.textContent?.trim() === text)!;
  function Workspace() {
    const { search } = useLocation();
    return <p>Project workspace{search}</p>;
  }
  try {
    await act(async () => root.render(<MemoryRouter><Routes>
      <Route path="/" element={<ProjectsPage />} /><Route path="/p/:id" element={<Workspace />} />
    </Routes></MemoryRouter>));
    expect(container.querySelector(".library-first-edit") !== null).toBe(library === "empty");
    expect(button("Quick start")).toBeUndefined();
    await act(() => button("New project").click());
    expect(container.querySelectorAll("dialog[open]")).toHaveLength(1);
    const name = container.querySelector<HTMLInputElement>("#np-name")!;
    expect(document.activeElement).toBe(name);
    expect(picker).not.toHaveBeenCalled();
    // Neither a name nor files are required to start a new project.
    expect(button("Create project").disabled).toBe(false);
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "Interview");
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(container.querySelector("#np-file-types")?.textContent).toMatch(/MP4.*WAV.*JPEG/);
    await act(async () => button("Choose files…").click());
    expect(picker).toHaveBeenCalledOnce();
    await act(async () => button("Add files…").click());
    expect(picker).toHaveBeenCalledTimes(2);
    expect(name.value).toBe("Interview");
    expect(container.querySelector('[aria-label="Selected files"]')?.textContent).toBe("take-one.mov");
    expect(create).not.toHaveBeenCalled();
    expect(container.querySelector("dialog")?.textContent).not.toMatch(/optional|Clear|format will match|on this computer/);
    await act(() => container.querySelector<HTMLButtonElement>('[aria-label="Remove take-one.mov"]')!.click());
    await act(async () => button("Create project").click());
    expect(create).toHaveBeenCalledExactlyOnceWith({ name: "Interview" });
    // Creating a project with no files opens the blank workspace directly instead of forcing Media open.
    expect(container.textContent).toBe("Project workspace");
    expect(useUiStore.getState().firstEditHint).toBe(library === "empty" ? PRJ : null);
  } finally {
    await act(() => root.unmount());
    container.remove();
    useProjectStore.setState(previous, true);
    useUiStore.setState(previousUi, true);
    localStorage.removeItem("scarlet.firstEditHint");
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("offers New project in an empty library, names the project for the first video chosen, and takes videos dropped on the dialog", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const previous = useProjectStore.getState();
  const db = buildDb();
  useProjectStore.setState({ list: [], listStatus: "ready", createProject: vi.fn(), loadList: vi.fn() });
  vi.spyOn(api, "trash").mockResolvedValue({ projects: [] });
  vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings });
  vi.spyOn(api, "expandMediaPaths").mockImplementation(async paths => ({ files: [...paths], folders: 0, emptyFolders: [] }));
  vi.spyOn(client, "IS_DESKTOP", "get").mockReturnValue(true);
  const picked = vi.spyOn(desktop, "pickFiles").mockResolvedValue(["/clips/Sam interview.mov", "/clips/b-roll.mov"]);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const buttons = (text: string) => [...container.querySelectorAll("button")].filter(b => b.textContent?.trim() === text);
  const chosen = () => [...container.querySelectorAll('[aria-label="Selected files"] li')].map(li => li.textContent);
  try {
    await act(async () => root.render(<MemoryRouter><ProjectsPage /></MemoryRouter>));
    const welcome = container.querySelector(".library-first-edit")!;
    expect(welcome.textContent).toContain("Drop your footage here");
    expect(buttons("New project")).toEqual([welcome.querySelector(".btn-primary")]);
    await act(() => buttons("New project")[0]!.click());
    const name = container.querySelector<HTMLInputElement>("#np-name")!;
    expect(buttons("Create project")[0]!.disabled).toBe(false);
    // Choosing videos with no name typed names the project for the first, as dropping them on the library does.
    await act(async () => buttons("Choose files…")[0]!.click());
    expect(name.value).toBe("Sam interview");
    // The button reads the same with files as without: the files are listed right above it.
    expect(buttons("Create project")[0]!.disabled).toBe(false);
    expect(container.querySelector("#new-project legend")?.textContent).toBe("Files");
    // Videos are added one pick at a time: each pick joins the list, once each.
    picked.mockResolvedValue(["/clips/Dana interview.mov", "/clips/b-roll.mov"]);
    await act(async () => buttons("Add files…")[0]!.click());
    expect(chosen()).toEqual(["Sam interview.mov", "b-roll.mov", "Dana interview.mov"]);
    expect(name.value).toBe("Sam interview");
    // Each video has its own ×. Until the editor names it, the project follows the first video left.
    await act(() => container.querySelector<HTMLButtonElement>('[aria-label="Remove Sam interview.mov"]')!.click());
    expect(chosen()).toEqual(["b-roll.mov", "Dana interview.mov"]);
    expect(name.value).toBe("b-roll");
    // A name the editor typed is theirs: changing the videos leaves it.
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "Episode 12");
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(() => buttons("Clear")[0]!.click());
    picked.mockResolvedValue(["/clips/wide.mov"]);
    await act(async () => buttons("Choose files…")[0]!.click());
    expect(name.value).toBe("Episode 12");
    expect(chosen()).toEqual(["wide.mov"]);
    // Videos dropped on the dialog join the ones chosen, once each.
    const zone = container.querySelector("dialog [data-file-drop]")!;
    await act(async () => { dropTargets.get(zone)!.drop(["/clips/cutaway.mov", "/clips/wide.mov"]); });
    expect(chosen()).toEqual(["wide.mov", "cutaway.mov"]);
    expect(name.value).toBe("Episode 12");
  } finally {
    await act(() => root.unmount());
    container.remove();
    useProjectStore.setState(previous, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("expands a folder dropped onto Projects or New project into its video files, and reports an empty folder", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const previous = useProjectStore.getState();
  const db = buildDb();
  useProjectStore.setState({ list: [], listStatus: "ready", createProject: vi.fn(), loadList: vi.fn() });
  vi.spyOn(api, "trash").mockResolvedValue({ projects: [] });
  vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings });
  const expand = vi.spyOn(api, "expandMediaPaths")
    .mockResolvedValueOnce({ files: [], folders: 1, emptyFolders: [{ path: "D:\\Matt B\\docs", name: "docs" }] })
    .mockResolvedValueOnce({ files: ["D:\\Matt B\\raw\\intro.mp4", "D:\\Matt B\\raw\\main.mov"], folders: 1, emptyFolders: [] })
    .mockResolvedValueOnce({ files: ["D:\\Matt B\\b-roll\\extra.mp4"], folders: 1, emptyFolders: [] });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const chosen = () => [...container.querySelectorAll('[aria-label="Selected files"] li')].map(li => li.textContent);
  try {
    await act(async () => root.render(<MemoryRouter><ProjectsPage /></MemoryRouter>));
    const pageZone = container.querySelector("[data-file-drop]")!;

    // Dropping a folder with no videos shows a plain error without opening an empty modal.
    await act(async () => { dropTargets.get(pageZone)!.drop(["D:\\Matt B\\docs"]); });
    expect(container.querySelector("dialog[open]")).toBeNull();
    expect(container.textContent).toContain("No video files found in “docs”.");

    // Dropping a folder with videos opens New project with every detected video listed.
    await act(async () => { dropTargets.get(pageZone)!.drop(["D:\\Matt B\\raw"]); });
    expect(container.querySelector("dialog[open]")).toBeTruthy();
    expect(container.querySelector<HTMLInputElement>("#np-name")!.value).toBe("intro");
    expect(chosen()).toEqual(["intro.mp4", "main.mov"]);

    // Dropping another folder onto the open dialog appends its videos too.
    const modalZone = container.querySelector("dialog [data-file-drop]")!;
    await act(async () => { dropTargets.get(modalZone)!.drop(["D:\\Matt B\\b-roll"]); });
    expect(chosen()).toEqual(["intro.mp4", "main.mov", "extra.mp4"]);
    expect(expand).toHaveBeenCalledTimes(3);
  } finally {
    await act(() => root.unmount());
    container.remove();
    useProjectStore.setState(previous, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("creates a named project from a drop, handles a bad file, and matches the first successfully probed video", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const previous = useProjectStore.getState();
  const db = buildDb();
  const project = db.projects.find(p => p.id === PRJ)!;
  const create = vi.fn().mockResolvedValue(project);
  useProjectStore.setState({ list: [], listStatus: "ready", createProject: create, loadList: vi.fn() });
  vi.spyOn(api, "trash").mockResolvedValue({ projects: [] });
  vi.spyOn(api, "settings").mockResolvedValue({ settings: { ...db.settings, transcription: { ...db.settings.transcription, provider: "openai" } }, transcriptionAvailable: true });
  const format = vi.spyOn(api, "updateProject").mockResolvedValue({ project });
  const video = { ...db.media[PRJ]!.find(m => m.kind === "video")!, width: 720, height: 1280, fps: 24 };
  let finishImport!: (media: typeof video) => void;
  vi.spyOn(api, "expandMediaPaths").mockImplementation(async paths => ({ files: [...paths], folders: 0, emptyFolders: [] }));
  const transfer = vi.spyOn(upload, "importLocalFile").mockImplementation((_id, path) =>
    path.endsWith("bad.mov") ? Promise.reject(new Error("Unreadable")) : new Promise(resolve => { finishImport = resolve; }));
  function Workspace() {
    const { items, dismiss } = useUploader(PRJ);
    const { search } = useLocation();
    return <><p>Project workspace{search}</p><UploadList items={items} onDismiss={dismiss} /></>;
  }
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<MemoryRouter><Routes>
      <Route path="/" element={<ProjectsPage />} /><Route path="/p/:id" element={<Workspace />} />
    </Routes></MemoryRouter>));
    expect(container.textContent).toContain("Make your first edit");
    expect(container.textContent).not.toContain("sent to OpenAI");
    const zone = container.querySelector("[data-file-drop]")!;
    await act(async () => { dropTargets.get(zone)!.drop(["/clips/bad.mov", "/clips/portrait.mp4"]); });
    const name = container.querySelector<HTMLInputElement>("#np-name")!;
    expect(name.value).toBe("bad");
    expect(container.querySelector("dialog")?.textContent).toContain("sent to OpenAI");
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "First interview");
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(create).not.toHaveBeenCalled();
    await act(async () => [...container.querySelectorAll("button")].find(b => b.textContent?.includes("Create project"))!.click());
    expect(create).toHaveBeenCalledExactlyOnceWith({ name: "First interview" });
    expect(transfer).toHaveBeenCalledTimes(2);
    expect(format).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Project workspace?panel=media");
    expect(container.textContent).toContain("Unreadable");
    await act(async () => finishImport(video));
    expect(format).toHaveBeenCalledExactlyOnceWith(PRJ, { settings: { width: 720, height: 1280, fps: 24, aspect: "9:16" }, expectedFormat: { settings: project.settings, head: project.head } });
    await act(() => container.querySelectorAll<HTMLButtonElement>('[aria-label="Dismiss"]').forEach(button => button.click()));
  } finally {
    await act(() => root.unmount());
    container.remove();
    useProjectStore.setState(previous, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("remembers a new project's chosen files as the ones that set its format, until every one of them is in", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const previous = useProjectStore.getState();
  const db = buildDb();
  const project = db.projects.find(p => p.id === PRJ)!;
  useProjectStore.setState({ list: [], listStatus: "ready", createProject: vi.fn().mockResolvedValue(project), loadList: vi.fn() });
  vi.spyOn(api, "trash").mockResolvedValue({ projects: [] });
  vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings });
  vi.spyOn(client, "IS_DESKTOP", "get").mockReturnValue(true);
  vi.spyOn(desktop, "pickFiles").mockResolvedValue(["/clips/take-one.mov", "/clips/take-two.mov"]);
  const format = vi.spyOn(api, "updateProject").mockResolvedValue({ project });
  const video = { ...db.media[PRJ]!.find(m => m.kind === "video")!, width: 720, height: 1280, fps: 24 };
  const finish: (() => void)[] = [];
  const imports = vi.spyOn(api, "importMedia").mockImplementation(() => new Promise(resolve => { finish.push(() => resolve({ media: video })); }));
  // What a quit at this moment would leave saved for the next launch.
  const saved = () => pendingImports(PRJ).map(i => [i.source, !!i.setsFormat]);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const button = (text: string) => [...container.querySelectorAll("button")].find(b => b.textContent?.trim() === text)!;
  try {
    await act(async () => root.render(<MemoryRouter><Routes>
      <Route path="/" element={<ProjectsPage />} /><Route path="/p/:id" element={<p>Project workspace</p>} />
    </Routes></MemoryRouter>));
    await act(() => button("New project").click());
    const name = container.querySelector<HTMLInputElement>("#np-name")!;
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "Interview");
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button("Choose files…").click());
    await act(async () => button("Create project").click());
    expect(container.textContent).toContain("Project workspace");
    expect(imports.mock.calls.map(call => call[1].path)).toEqual(["/clips/take-one.mov"]);
    expect(saved()).toEqual([["/clips/take-one.mov", true], ["/clips/take-two.mov", true]]);
    await act(async () => {
      finish[0]!();
      await vi.waitFor(() => expect(finish).toHaveLength(2));
    });
    // The format waits for every chosen file, and the one that arrived stays saved until it is set.
    expect(format).not.toHaveBeenCalled();
    expect(imports.mock.calls.map(call => call[1].deferFormat)).toEqual([true, true]);
    expect(saved()).toEqual([["/clips/take-one.mov", true], ["/clips/take-two.mov", true]]);
    await act(async () => {
      finish[1]!();
      await vi.waitFor(() => expect(saved()).toEqual([]));
    });
    expect(format).toHaveBeenCalledExactlyOnceWith(PRJ, { settings: { width: 720, height: 1280, fps: 24, aspect: "9:16" }, expectedFormat: { settings: project.settings, head: project.head } });
  } finally {
    await act(() => root.unmount());
    container.remove();
    localStorage.removeItem("scarlet.imports.v1");
    useProjectStore.setState(previous, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("manages a project from either library layout", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const previous = useProjectStore.getState();
  const db = buildDb();
  const project = db.projects.find(p => p.id === PRJ)!;
  const summary = { ...db.summaries[PRJ]!, name: "Interview", poster: null };
  vi.spyOn(api, "projects").mockResolvedValue({ projects: [summary] });
  useProjectStore.setState({ list: [summary], listStatus: "ready", current: null });
  vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings });
  const trash = vi.spyOn(api, "trash").mockResolvedValue({ projects: [] });
  const update = vi.spyOn(api, "updateProject").mockImplementation(async (_id, patch) => ({
    project: { ...project, name: patch.name ?? summary.name, archived: patch.archived, mediaPaused: patch.mediaPaused },
  }));
  const remove = vi.spyOn(api, "deleteProject").mockResolvedValue({});
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const tap = (button: Element | null | undefined) => act(async () => {
    expect(button).toBeTruthy();
    (button as HTMLButtonElement).click();
  });
  const textButton = (text: string) => [...container.querySelectorAll("button")].find(b => b.textContent?.trim() === text);
  const actions = () => tap(container.querySelector('[aria-label="Actions for Interview"]'));
  try {
    await act(async () => root.render(<MemoryRouter><ProjectsPage /></MemoryRouter>));
    expect(container.querySelector(".library-count")).toBeNull();
    // Idle project has no media work running, so Pause is omitted.
    await actions();
    expect(textButton("Pause media processing")).toBeUndefined();
    expect(textButton("Resume media processing")).toBeUndefined();
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    // Once media processing is active, Pause appears and switches to Resume while paused.
    await act(async () => useProjectStore.setState({ list: [{ ...summary, activity: [{ kind: "caching", fraction: 0.4 }] }] }));
    await actions();
    // The row says what it pauses, in its own words and not only on hover.
    expect(textButton("Pause")).toBeUndefined();
    await tap(textButton("Pause media processing"));
    expect(update).toHaveBeenLastCalledWith(PRJ, { mediaPaused: true });
    expect(useProjectStore.getState().list[0]?.mediaPaused).toBe(true);
    await tap(container.querySelector('[aria-label="Grid view"]'));
    await actions();
    expect(textButton("Resume")).toBeUndefined();
    await tap(textButton("Resume media processing"));
    expect(update).toHaveBeenLastCalledWith(PRJ, { mediaPaused: false });
    await actions(); await tap(textButton("Archive"));
    expect(update).toHaveBeenLastCalledWith(PRJ, { archived: true });
    expect(container.querySelector(".project-link")).toBeNull();
    await tap(textButton("Archived"));
    await tap(container.querySelector('[aria-label="List view"]'));
    await actions(); await tap(textButton("Unarchive"));
    await tap(textButton("Active"));
    await actions(); await tap(textButton("Rename"));
    expect(container.querySelector<HTMLInputElement>('dialog input')?.value).toBe("Interview");
    await tap(textButton("Cancel"));
    // The Trash is in the heading before anything is in it, dim, so the heading doesn't change when something is.
    const trashButton = () => container.querySelector<HTMLButtonElement>(".library-heading .library-trash-button");
    expect(trashButton()?.getAttribute("aria-label")).toBe("Trash");
    expect(trashButton()?.classList.contains("is-empty")).toBe(true);
    expect(container.querySelector(".library-filter")).toBeNull();
    // No question first: it goes at once, and the note at the foot offers to take it back.
    const tab = projectTab(summary);
    saveTabs({ tabs: [tab], places: new Map(), grid: true, visible: [tab.key] });
    const restore = vi.spyOn(api, "restoreProject").mockResolvedValue({ project: summary } as never);
    trash.mockResolvedValue({ projects: [{ id: PRJ, name: summary.name, deletedAt: new Date().toISOString(), purgeAt: new Date().toISOString() }] });
    await actions(); await tap(textButton("Move to Trash"));
    expect(container.querySelector("dialog[open]")).toBeNull();
    expect(remove).toHaveBeenCalledWith(PRJ);
    expect(loadTabs()).toMatchObject({ tabs: [], grid: false, visible: [] });
    expect(container.querySelector(".project-link")).toBeNull();
    const note = () => container.querySelector(".trash-undo-note");
    expect(note()?.textContent).toContain("“Interview” moved to Trash");
    await tap(textButton("Undo"));
    expect(restore).toHaveBeenCalledWith(PRJ);
    expect(note()).toBeNull();
    // ⌘Z takes it back too, while the note is there.
    await actions(); await tap(textButton("Move to Trash"));
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true, cancelable: true })); });
    expect(restore).toHaveBeenCalledTimes(2);
    await actions(); await tap(textButton("Move to Trash"));
    await tap(container.querySelector('.trash-undo-note [aria-label="Dismiss"]'));
    expect(note()).toBeNull();
    expect(remove).toHaveBeenCalledTimes(3);
    await act(async () => { await vi.waitFor(() => expect(trashButton()?.getAttribute("aria-label")).toBe("Trash (1)")); });
    expect(trashButton()?.classList.contains("is-empty")).toBe(false);
    expect(trashButton()?.querySelector(".library-trash-badge")?.textContent).toBe("1");
    const deletedAt = (await api.trash()).projects[0]!.deletedAt;
    const clean = vi.spyOn(api, "cleanStorage").mockResolvedValue({ projects: 1 });
    const measure = vi.spyOn(desktop, "measureProjectStorage").mockResolvedValue({ [PRJ]: { bytes: 3 * 1024 ** 3, files: 4, estimated: false } });
    await tap(trashButton());
    expect(trashButton()?.getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector(".library-trash")).toBeTruthy();
    // The title says where the editor is; "Projects" before it is the way back.
    expect(container.querySelector(".library-heading h1")?.textContent).toBe("ProjectsTrash");
    await tap(textButton("Empty Trash"));
    expect(measure).toHaveBeenCalledWith([{ id: PRJ, deletedAt, segments: [] }]);
    const confirmDialog = document.querySelector("dialog[open]")?.textContent ?? "";
    expect(confirmDialog).toContain("Space to be freed");
    expect(confirmDialog).toContain("3.00 GB");
    expect(confirmDialog).toContain(summary.name);
    expect(confirmDialog).toContain("This cannot be undone.");
    expect(clean).not.toHaveBeenCalled();
    await tap(textButton("Cancel"));
    expect(textButton("Restore")).toBeTruthy();
    await tap(textButton("Empty Trash"));
    trash.mockResolvedValue({ projects: [] });
    await tap(textButton("Delete permanently"));
    expect(clean).toHaveBeenCalledWith({ kind: "trash", projects: [{ id: PRJ, deletedAt }] });
    // Nothing left anywhere: the empty library's welcome has no Trash to offer.
    expect(trashButton()).toBeNull();
    expect(container.querySelector(".library-trash")).toBeNull();
  } finally {
    await act(() => root.unmount());
    container.remove();
    sessionStorage.removeItem("scarlet.projectTabs");
    localStorage.removeItem("scarlet.projectTabs");
    localStorage.removeItem("scarlet.projectView");
    useProjectStore.setState(previous, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("selects visible projects across layouts and retries only failed bulk actions", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const previous = useProjectStore.getState();
  const db = buildDb();
  const project = db.projects.find(p => p.id === PRJ)!;
  let library = ["A", "B", "C", "D", "E"].map(name => ({
    ...db.summaries[PRJ]!, id: name, name, archived: name === "E", poster: null,
  }));
  vi.spyOn(api, "projects").mockImplementation(async () => ({ projects: library }));
  vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings });
  vi.spyOn(api, "trash").mockResolvedValue({ projects: [] });
  const archive: typeof api.updateProject = async (id, patch) => {
    library = library.map(p => p.id === id ? { ...p, archived: !!patch.archived } : p);
    return { project: { ...project, id, name: id, archived: patch.archived } };
  };
  const update = vi.spyOn(api, "updateProject").mockImplementation(archive);
  const remove = vi.spyOn(api, "deleteProject").mockImplementation(async id => {
    library = library.filter(p => p.id !== id);
    return {};
  });
  useProjectStore.setState({ list: library, listStatus: "ready", current: null });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const check = (label: string) => container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
  const button = (text: string, scope: ParentNode = container) =>
    [...scope.querySelectorAll("button")].find(b => b.textContent?.trim() === text)!;
  const click = (element: HTMLElement, modifiers: MouseEventInit = {}) => act(async () => {
    element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ...modifiers }));
  });
  const row = (id: string) => check(`Select ${id}`).closest(".project-entry")!.querySelector<HTMLElement>(".project-link")!;
  const selected = () => [...container.querySelectorAll<HTMLInputElement>(".project-selector input:checked")].map(el => el.id);
  const shortcut = (key: string, options: KeyboardEventInit = {}) => act(() => {
    (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options }));
  });
  try {
    await act(async () => root.render(<MemoryRouter><Routes>
      <Route path="/" element={<ProjectsPage />} /><Route path="/p/:id" element={<p>Project workspace</p>} />
    </Routes></MemoryRouter>));
    // No row is kept for selecting: the box for every project is in the list's heading row, and the bar isn't there
    // until something is selected.
    const bar = () => container.querySelector(".library-selection-bar");
    expect(bar()).toBeNull();
    const everyBox = check("Select all visible projects");
    expect(everyBox.closest(".project-columns")).toBeTruthy();
    expect(container.textContent).not.toContain("Select all");
    // A refresh can move a project between the first click and Shift-click.
    const original = library;
    library = [original[0]!, original[2]!, original[1]!, ...original.slice(3)];
    await act(async () => { await useProjectStore.getState().loadList(); });
    await click(row("A"), { metaKey: true });
    library = original;
    await act(async () => { await useProjectStore.getState().loadList(); });
    await click(row("C"), { shiftKey: true });
    expect(selected()).toEqual(["project-select-A", "project-select-B", "project-select-C"]);
    expect(check("Select all visible projects").indeterminate).toBe(true);
    expect(bar()?.textContent).toContain("3 selected");
    expect(container.querySelector('[role="status"]')?.textContent).toBe("3 selected");
    // The one bar comes in on the heading row, beside the box that was there, and not as a row of its own above the
    // projects, which would move them from under the pointer.
    expect(container.querySelectorAll(".library-selection-bar")).toHaveLength(1);
    expect(bar()?.parentElement).toBe(everyBox.closest(".project-columns"));
    expect(check("Select all visible projects")).toBe(everyBox);
    // The grid has no heading row, so its box sits beside the layout switch, and knows what is selected. Its bar is in
    // the page's top row too, straight after the title it lies over.
    await click(container.querySelector('[aria-label="Grid view"]')!);
    expect(container.querySelectorAll('input[aria-label="Select all visible projects"]')).toHaveLength(1);
    expect(check("Select all visible projects").closest(".library-heading")).toBeTruthy();
    expect(check("Select all visible projects").indeterminate).toBe(true);
    expect(container.querySelectorAll(".library-selection-bar")).toHaveLength(1);
    expect(bar()?.closest(".library-heading")).toBeTruthy();
    expect(bar()?.parentElement?.previousElementSibling?.textContent).toBe("Projects");
    await click(row("B"));
    expect(selected()).toEqual(["project-select-A", "project-select-C"]);
    // While the batch runs, the bar's buttons and the box are off there as they are in the list.
    let finish!: () => void;
    const held = new Promise<void>(resolve => { finish = resolve; });
    update.mockImplementationOnce(async (...args) => { await held; return archive(...args); });
    await click(button("Archive"));
    expect([...bar()!.querySelectorAll("button")].map(b => b.disabled)).toEqual([true, true, true]);
    expect(check("Select all visible projects").disabled).toBe(true);
    await act(async () => { finish(); await vi.waitFor(() => expect(bar()).toBeNull()); });
    expect(update.mock.calls).toEqual([["A", { archived: true }], ["C", { archived: true }]]);
    expect(selected()).toEqual([]);

    await click(check("Select B"));
    await click(button("Archived"));
    expect(selected()).toEqual([]);
    await shortcut("a", { ctrlKey: true });
    expect(selected()).toEqual(["project-select-A", "project-select-C", "project-select-E"]);
    await click(check("Select E"));
    await click(button("Unarchive"));
    expect(update.mock.calls.slice(2)).toEqual([["A", { archived: false }], ["C", { archived: false }]]);

    await click(button("Active"));
    await click(check("Select all visible projects"));
    expect(check("Select all visible projects").checked).toBe(true);
    await shortcut("Escape");
    expect(selected()).toEqual([]);
    await click(check("Select C"));
    await click(check("Select A"), { shiftKey: true });
    // Bulk Move to Trash stays neutral monochrome like Archive. It asks nothing first: the note after it offers Undo.
    expect(button("Archive", bar()!).className).toBe("btn-ghost");
    expect(button("Move to Trash", bar()!).className).toBe("btn-ghost");
    expect(selected()).toHaveLength(3);

    const tabs = library.slice(0, 4).map(p => projectTab(p));
    const places = new Map(tabs.map((tab, i) => [tab.key, { time: i + 1 }]));
    saveTabs({ tabs, places, grid: true, visible: tabs.map(tab => tab.key) });
    let fail!: () => void;
    remove.mockImplementationOnce(() => new Promise((_, reject) => { fail = () => reject(new Error("Project is busy")); }));
    await click(button("Move to Trash", bar()!));
    expect(remove.mock.calls.flat()).toEqual(["A"]);
    for (const id of ["A", "B", "C"]) {
      expect(check(`Select ${id}`).closest(".project-entry")?.querySelector('[role="status"]')?.textContent).toBe("Moving to Trash…");
    }
    expect(check("Select D").closest(".project-entry")?.textContent).not.toContain("Moving to Trash");
    await act(async () => fail());
    expect(container.querySelector("dialog")).toBeNull();
    expect(remove.mock.calls.flat()).toEqual(["A", "B", "C"]);
    // A new window must remember only the surviving projects and their clocks.
    sessionStorage.clear();
    const remaining = loadTabs();
    expect(remaining.tabs.map(tab => tab.id)).toEqual(["A", "D"]);
    expect(remaining.grid).toBe(true);
    expect(remaining.visible).toEqual([tabs[0]!.key, tabs[3]!.key]);
    expect([...remaining.places].map(([key, place]) => [key, place.time])).toEqual([[tabs[0]!.key, 1], [tabs[3]!.key, 4]]);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("A: Project is busy");
    // Only what went is offered back.
    expect(container.querySelector(".trash-undo-note")?.textContent).toContain("2 projects moved to Trash");
    expect(selected()).toEqual(["project-select-A"]);
    await click(button("Move to Trash", bar()!));
    expect(container.querySelector(".trash-undo-note")?.textContent).toContain("“A” moved to Trash");
    expect(remove.mock.calls.flat()).toEqual(["A", "B", "C", "A"]);
    expect(library.map(p => p.id)).toEqual(["D", "E"]);
    await click(row("D"));
    expect(container.textContent).toContain("Project workspace");
  } finally {
    await act(() => root.unmount());
    container.remove();
    sessionStorage.removeItem("scarlet.projectTabs");
    localStorage.removeItem("scarlet.projectTabs");
    localStorage.removeItem("scarlet.projectView");
    useProjectStore.setState(previous, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("shows the welcome only after the engine confirms an empty library and keeps it through refreshes", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const previous = useProjectStore.getState();
  const db = buildDb();
  let answer!: (value: { projects: [] }) => void;
  const projects = vi.spyOn(api, "projects").mockReturnValue(new Promise(resolve => { answer = resolve; }));
  vi.spyOn(api, "trash").mockResolvedValue({ projects: [] });
  vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings });
  // The window opens behind another one: the library still loads.
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  useProjectStore.setState({ list: [], listStatus: "idle", listError: null });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<MemoryRouter><ProjectsPage /></MemoryRouter>));
    expect(projects).toHaveBeenCalledTimes(1);
    expect(container.textContent).not.toContain("Make your first edit");
    await act(async () => answer({ projects: [] }));
    expect(container.querySelector("section h2")?.textContent).toBe("Make your first edit");
    expect(container.querySelector(".first-edit-steps")).toBeNull();
    // A refresh of an empty library doesn't swap that for a spinner.
    hidden.mockReturnValue(false);
    projects.mockReturnValue(new Promise(() => {}));
    await act(async () => { void useProjectStore.getState().loadList(); });
    expect(useProjectStore.getState().listStatus).toBe("ready");
    expect(container.textContent).toContain("Make your first edit");
  } finally {
    await act(() => root.unmount());
    container.remove();
    useProjectStore.setState(previous, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("says a project's length, then its files, with its frame's size only when it isn't 16:9, and rewords Last edited as time passes", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
  vi.setSystemTime(new Date("2030-01-10T12:00:00Z"));
  const previous = useProjectStore.getState();
  const db = buildDb();
  const base = db.projects.find(p => p.id === PRJ)!;
  const summary = { id: base.id, name: base.name, head: base.head, createdAt: base.createdAt, updatedAt: new Date(Date.now() - 10_000).toISOString(),
    settings: { ...base.settings, aspect: "custom" as const, width: 2560, height: 1600 }, mediaCount: 0, poster: null, pendingChanges: 0, openNotes: 0 };
  const wide = { ...base.settings, aspect: "16:9" as const, width: 1920, height: 1080 };
  const library = [summary, { ...summary, id: "prj_cut", settings: wide, duration: 1002, mediaCount: 3 },
    { ...summary, id: "prj_tall", settings: { ...wide, aspect: "9:16" as const, width: 1080, height: 1920 }, duration: 4000, mediaCount: 1 },
    // A frame given as a size is still 16:9, and a project with no video yet has no length.
    { ...summary, id: "prj_new", settings: { ...wide, aspect: "custom" as const, width: 3840, height: 2160 }, duration: 0, mediaCount: 2 }];
  vi.spyOn(api, "projects").mockResolvedValue({ projects: library });
  vi.spyOn(api, "trash").mockResolvedValue({ projects: [] });
  vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings });
  useProjectStore.setState({ list: library, listStatus: "ready", listError: null });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<MemoryRouter><ProjectsPage /></MemoryRouter>));
    // The frame reads as its size: "9:16" after a length would read as a second time.
    expect([...container.querySelectorAll(".project-caption p")].map(el => el.textContent)).toEqual(["2560×1600·0 files", "16:42·3 files", "1:06:40·1080×1920·1 file", "2 files"]);
    expect(container.querySelector(".project-date")?.textContent).toBe("just now");
    // The library is unchanged, so nothing else redraws the row.
    await act(async () => { vi.advanceTimersByTime(3 * 60_000); });
    expect(container.querySelector(".project-date")?.textContent).toBe("3m ago");
  } finally {
    await act(() => root.unmount());
    container.remove();
    useProjectStore.setState(previous, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it("says what waits on the editor in the chat's words, with no heading over that column", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const previous = useProjectStore.getState();
  const db = buildDb();
  const library = [5, 1, 0].map((pendingChanges, i) => ({ ...db.summaries[PRJ]!, id: `prj_${i}`, name: `Project ${i}`, pendingChanges, poster: null }));
  vi.spyOn(api, "projects").mockResolvedValue({ projects: library });
  vi.spyOn(api, "trash").mockResolvedValue({ projects: [] });
  vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings });
  useProjectStore.setState({ list: library, listStatus: "ready", listError: null });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<MemoryRouter><ProjectsPage /></MemoryRouter>));
    // The engine counts as the project's chat does, so the row counts what waits in Needs review.
    expect([...container.querySelectorAll(".project-review")].map(el => el.textContent)).toEqual(["5 to review", "1 to review", "Nothing to review"]);
    expect(container.querySelectorAll(".review-badge")).toHaveLength(2);
    expect([...container.querySelectorAll(".project-columns span")].map(el => el.textContent)).toEqual(["Project", "", "Format", "Size", "Last edited"]);
    expect(container.textContent).not.toMatch(/needs? you/);
  } finally {
    await act(() => root.unmount());
    container.remove();
    useProjectStore.setState(previous, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("says under a project's details what Scarlet is doing in it, and nothing while it is idle", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const previous = useProjectStore.getState();
  const db = buildDb();
  const activities: Array<ProjectSummary["activity"]> = [
    [{ kind: "editing", count: 1 }, { kind: "transcribing", count: 2, fraction: 0.425 }],
    [{ kind: "importing", count: 2 }, { kind: "caching", count: 1 }],
    [{ kind: "caching", count: 1, fraction: 0.999, paused: true }],
    undefined,
  ];
  const library = activities.map((activity, i) => ({ ...db.summaries[PRJ]!, id: `prj_${i}`, name: `Project ${i}`, poster: null, ...(activity && { activity }) }));
  vi.spyOn(api, "projects").mockResolvedValue({ projects: library });
  vi.spyOn(api, "trash").mockResolvedValue({ projects: [] });
  vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings });
  useProjectStore.setState({ list: library, listStatus: "ready", listError: null });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<MemoryRouter><ProjectsPage /></MemoryRouter>));
    const rows = [...container.querySelectorAll(".project-card")];
    // A job under way gives its figure once the engine has one, never 100%; a paused one says so and its ring stands still.
    expect(rows.map(row => row.querySelector(".project-activity")?.textContent ?? null))
      .toEqual(["Editing·Transcribing 42%", "Importing 2 files·Caching", "Caching paused", null]);
    expect(rows.slice(0, 3).map(row => row.querySelector(".project-activity-mark")?.getAttribute("data-state"))).toEqual(["working", "working", "paused"]);
    // The row's link reads the status with its details.
    expect(rows[0]!.querySelector(".project-link")!.getAttribute("aria-describedby")).toBe("project-meta-prj_0 project-activity-prj_0 project-size-prj_0 project-review-prj_0");
    expect(rows[3]!.querySelector(".project-link")!.getAttribute("aria-describedby")).toBe("project-meta-prj_3 project-size-prj_3 project-review-prj_3");
  } finally {
    await act(() => root.unmount());
    container.remove();
    useProjectStore.setState(previous, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("shows Format and Size columns with cache breakdown and graceful fallbacks", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const previous = useProjectStore.getState();
  const db = buildDb();
  const base = db.summaries[PRJ]!;
  const library: ProjectSummary[] = [
    {
      ...base,
      id: "prj_4k",
      name: "4K Edit",
      poster: null,
      settings: { ...base.settings, aspect: "16:9", width: 3840, height: 2160, fps: 30000 / 1001 },
      sizeBytes: Math.round(4.86 * 1024 ** 3),
      cacheBytes: Math.round(1.42 * 1024 ** 3),
    },
    {
      ...base,
      id: "prj_small_cache",
      name: "HD Edit",
      poster: null,
      settings: { ...base.settings, aspect: "16:9", width: 1920, height: 1080, fps: 60 },
      sizeBytes: Math.round(612.4 * 1024 ** 2),
      cacheBytes: 512 * 1024,
    },
    {
      ...base,
      id: "prj_custom",
      name: "Custom Frame",
      poster: null,
      settings: { ...base.settings, aspect: "custom", width: 2560, height: 1600, fps: 24 },
      sizeBytes: 0,
      cacheBytes: 0,
    },
    {
      ...base,
      id: "prj_legacy",
      name: "Old Engine",
      poster: null,
      settings: { ...base.settings, aspect: "9:16", width: 1080, height: 1920, fps: 30 },
      sizeBytes: undefined,
      cacheBytes: undefined,
    },
  ];
  vi.spyOn(api, "projects").mockResolvedValue({ projects: library });
  vi.spyOn(api, "trash").mockResolvedValue({ projects: [] });
  vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings });
  useProjectStore.setState({ list: library, listStatus: "ready", listError: null });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<MemoryRouter><ProjectsPage /></MemoryRouter>));
    const rows = [...container.querySelectorAll(".project-card")];
    expect(rows.map(r => r.querySelector(".project-format")?.textContent)).toEqual([
      "4K · 29.97 fps",
      "1080p · 60 fps",
      "2560×1600 · 24 fps",
      "1080p · 30 fps",
    ]);
    expect(rows[0]!.querySelector(".project-format")?.getAttribute("title")).toBe("3840×2160 · 29.97 fps · 16:9");
    expect(rows[3]!.querySelector(".project-format")?.getAttribute("title")).toBe("1080×1920 · 30 fps · 9:16");

    expect(rows.map(r => r.querySelector(".project-size-total")?.textContent)).toEqual([
      "4.86 GB",
      "612.4 MB",
      "—",
      "—",
    ]);
    // Cache sub-line appears only when cache is at least 1 MB; smaller caches still appear in the tooltip.
    expect(rows.map(r => r.querySelector(".project-size-cache")?.textContent ?? null)).toEqual([
      "1.42 GB cache",
      null,
      null,
      null,
    ]);
    expect(rows[0]!.querySelector(".project-size")?.getAttribute("title")).toBe("3.44 GB media · 1.42 GB cache");
    expect(rows[1]!.querySelector(".project-size")?.getAttribute("title")).toBe("611.9 MB media · 512 KB cache");
    expect(rows[2]!.querySelector(".project-size")?.classList.contains("is-empty")).toBe(true);
    expect(rows[3]!.querySelector(".project-size")?.classList.contains("is-empty")).toBe(true);
    expect(rows[2]!.querySelector(".project-link")?.getAttribute("aria-describedby")).toBe("project-meta-prj_custom project-review-prj_custom");
  } finally {
    await act(() => root.unmount());
    container.remove();
    useProjectStore.setState(previous, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("opens the Updates page from Projects without restarting", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const previous = useProjectStore.getState();
  const db = buildDb();
  // A library with a project in it: an empty one has its New project in its card, not in the heading.
  const library = [{ ...db.summaries[PRJ]!, poster: null }];
  vi.spyOn(api, "projects").mockResolvedValue({ projects: library });
  useProjectStore.setState({ list: library, listStatus: "ready" });
  vi.spyOn(api, "trash").mockResolvedValue({ projects: [] });
  vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings });
  const status = vi.spyOn(desktop, "updateStatus").mockResolvedValue({ ready: null, building: null });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const { enableUpdateStatus, refreshUpdateStatus } = await import("../lib/updateStatus");
  const restart = vi.spyOn(desktop, "restartForUpdate").mockResolvedValue();
  vi.spyOn(desktop, "updateChangelog").mockResolvedValue("");
  enableUpdateStatus();
  try {
    function Destination() {
      const { pathname, hash } = useLocation();
      return <output>{pathname}{hash}</output>;
    }
    await act(async () => root.render(<MemoryRouter><Routes>
      <Route path="/" element={<ProjectsPage />} /><Route path="/settings" element={<Destination />} />
    </Routes></MemoryRouter>));
    expect(container.querySelector(".library-heading .update-trigger")).toBeNull();

    const revision = "d".repeat(40);
    status.mockResolvedValue({ ready: null, building: { revision, done: 0.6, step: 0, stepStarted: 0, stepSeconds: 1 } });
    await act(async () => refreshUpdateStatus());
    const shortcut = () => container.querySelector<HTMLButtonElement>(".library-heading button.update-trigger")!;
    expect(shortcut().parentElement?.nextElementSibling?.getAttribute("aria-label")).toBe("Settings");
    expect(shortcut().getAttribute("aria-haspopup")).toBe("menu");
    expect(shortcut().textContent).toBe("Update Scarlet 60%");
    expect(shortcut().getAttribute("aria-description")).toBe("Preparing Scarlet update · 60%");
    expect(shortcut().querySelector(".update-button-ring")).not.toBeNull();

    status.mockResolvedValue({ ready: revision, building: null });
    await act(async () => refreshUpdateStatus());
    expect(shortcut().getAttribute("aria-label")).toBe("Update Scarlet");
    expect(shortcut().textContent).toBe("Update Scarlet");
    expect(shortcut().classList.contains("is-ready")).toBe(true);
    expect(shortcut().querySelector(".update-button-ring")).toBeNull();
    await act(async () => shortcut().click());
    await act(async () => document.querySelector<HTMLAnchorElement>('[role="menu"] a[href="/settings#updates"]')!.click());
    expect(container.querySelector("output")?.textContent).toBe("/settings#updates");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(restart).not.toHaveBeenCalled();
  } finally {
    await act(() => root.unmount());
    container.remove();
    useProjectStore.setState(previous, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("offers Try a sample project on an empty library, opens it on success, and reports errors inline", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const previous = useProjectStore.getState();
  const db = buildDb();
  const sample = { ...db.projects.find(p => p.id === PRJ)!, id: "prj_sample", name: "Sample project" };
  const createSample = vi.fn<() => Promise<typeof sample>>()
    .mockRejectedValueOnce(new Error("Install FFmpeg first to create the sample project."))
    .mockResolvedValueOnce(sample);
  vi.spyOn(api, "projects").mockResolvedValue({ projects: [] });
  vi.spyOn(api, "trash").mockResolvedValue({ projects: [] });
  vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings });
  useProjectStore.setState({ list: [], listStatus: "ready", createSampleProject: createSample });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const button = (text: string) => [...container.querySelectorAll("button")].find(b => b.textContent?.trim() === text)!;
  try {
    await act(async () => root.render(<MemoryRouter><Routes>
      <Route path="/" element={<ProjectsPage />} />
      <Route path="/p/:id" element={<p>Opened sample workspace</p>} />
    </Routes></MemoryRouter>));
    expect(button("Try a sample project")).toBeTruthy();
    await act(async () => button("Try a sample project").click());
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Install FFmpeg first");
    await act(async () => button("Try a sample project").click());
    expect(createSample).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("Opened sample workspace");
  } finally {
    await act(() => root.unmount());
    container.remove();
    useProjectStore.setState(previous, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("waits to offer the sample project until FFmpeg is installed, since the sample clip is made with it", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const previous = useProjectStore.getState();
  const db = buildDb();
  const missing = { installed: false, canInstall: true };
  vi.spyOn(desktopModule, "isDesktop").mockReturnValue(true);
  vi.spyOn(desktop, "ffmpegStatus").mockResolvedValue(missing);
  vi.spyOn(desktop, "ffmpegInstall").mockResolvedValue({ ...missing, installed: true });
  vi.spyOn(api, "projects").mockResolvedValue({ projects: [] });
  vi.spyOn(api, "trash").mockResolvedValue({ projects: [] });
  vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings });
  useProjectStore.setState({ list: [], listStatus: "ready" });
  // On the desktop an empty library first asks to sign in to a plan; this editor chose to look around first.
  const previousUi = useUiStore.getState().signInLater;
  useUiStore.setState({ signInLater: true });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const button = (text: string) => [...container.querySelectorAll("button")].find(b => b.textContent?.trim() === text);
  try {
    await act(async () => root.render(<MemoryRouter><ProjectsPage /></MemoryRouter>));
    await vi.waitFor(() => expect(button("Install FFmpeg")).toBeTruthy());
    expect(button("Try a sample project")).toBeUndefined();
    await act(async () => button("Install FFmpeg")!.click());
    expect(button("Install FFmpeg")).toBeUndefined();
    expect(button("Try a sample project")).toBeTruthy();
  } finally {
    await act(() => root.unmount());
    container.remove();
    useProjectStore.setState(previous, true);
    useUiStore.setState({ signInLater: previousUi });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("lets the editor start a blank project from New project without giving a name or uploading files", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const previous = useProjectStore.getState();
  const previousUi = useUiStore.getState();
  const db = buildDb();
  const blankProject = createProject("Untitled project");
  const create = vi.fn().mockResolvedValue(blankProject);
  vi.spyOn(api, "projects").mockResolvedValue({ projects: [] });
  vi.spyOn(api, "trash").mockResolvedValue({ projects: [] });
  vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings });
  useProjectStore.setState({ list: [], listStatus: "ready", createProject: create });
  useUiStore.setState({ firstEditHint: null });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const button = (text: string, within: ParentNode = container) => [...within.querySelectorAll("button")].find(b => b.textContent?.trim() === text);
  function Workspace() {
    const { search } = useLocation();
    return <p>Blank workspace{search}</p>;
  }
  try {
    await act(async () => root.render(<MemoryRouter><Routes>
      <Route path="/" element={<ProjectsPage />} /><Route path="/p/:id" element={<Workspace />} />
    </Routes></MemoryRouter>));
    expect([...container.querySelectorAll(".first-edit-actions button")].map(b => b.textContent?.trim())).toEqual(["New project", "Try a sample project"]);
    expect(button("Quick start")).toBeUndefined();
    await act(() => button("New project")!.click());
    const dialog = container.querySelector("dialog[open]")!;
    expect(button("Create project", dialog)!.disabled).toBe(false);
    await act(async () => button("Create project", dialog)!.click());
    expect(create).toHaveBeenCalledExactlyOnceWith({ name: "Untitled project" });
    expect(container.textContent).toBe("Blank workspace");
    expect(useUiStore.getState().firstEditHint).toBe(blankProject.id);
  } finally {
    await act(() => root.unmount());
    container.remove();
    useProjectStore.setState(previous, true);
    useUiStore.setState(previousUi, true);
    localStorage.removeItem("scarlet.firstEditHint");
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("keeps a fixed top window drag strip above the scrolling projects list and welcome view", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const previous = useProjectStore.getState();
  const db = buildDb();
  const populated = [{ ...db.summaries[PRJ]!, poster: null }];
  vi.spyOn(api, "projects").mockResolvedValue({ projects: populated });
  vi.spyOn(api, "trash").mockResolvedValue({ projects: [] });
  vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings });
  useProjectStore.setState({ list: populated, listStatus: "ready" });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<MemoryRouter><ProjectsPage /></MemoryRouter>));
    const strip = container.querySelector(".window-drag-strip");
    expect(strip?.getAttribute("data-tauri-drag-region")).toBe("deep");
    expect(strip?.nextElementSibling?.querySelector("main.library-page")).not.toBeNull();
    expect(container.querySelector("header.library-heading")?.getAttribute("data-tauri-drag-region")).toBe("deep");
  } finally {
    await act(() => root.unmount());
    container.remove();
    useProjectStore.setState(previous, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("hides the devices dropdown and per-project device labels unless multiple devices are set up, and resets the filter when peers leave", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const previous = useProjectStore.getState();
  const db = buildDb();
  const localProject = { ...db.summaries[PRJ]!, id: "prj_local", name: "Local cut", poster: null };
  const studioProject = { ...db.summaries[PRJ]!, id: "prj_studio", name: "Studio cut", poster: null };
  const macbook = { id: "11111111-1111-4111-8111-111111111111", name: "MacBook Pro" };
  const studio = { id: "22222222-2222-4222-8222-222222222222", name: "Edit suite", kind: "mac-studio" as const };
  let deviceState: { view: LinkedDevicesView | null; peers: DeviceProjects[] } = {
    view: { state: "off", device: macbook, peers: [] },
    peers: [],
  };
  vi.spyOn(linkedDevices, "useDeviceList").mockImplementation(() => ({
    ...deviceState,
    refresh: vi.fn(),
    error: "",
  }));
  vi.spyOn(linkedDevices, "useProjectMoves").mockReturnValue({ moves: [], reload: vi.fn() });
  vi.spyOn(api, "projects").mockResolvedValue({ projects: [localProject] });
  vi.spyOn(api, "trash").mockResolvedValue({ projects: [] });
  vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings });
  useProjectStore.setState({ list: [localProject], listStatus: "ready" });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const renderPage = () => act(async () => root.render(<MemoryRouter><ProjectsPage /></MemoryRouter>));
  try {
    // Signed out (single device): no devices dropdown and no device label on projects.
    await renderPage();
    expect(container.querySelector(".device-filter")).toBeNull();
    expect(container.querySelectorAll(".device-pill")).toHaveLength(0);

    // Signed in on only one computer (0 peers): still hidden in both list and grid views.
    deviceState = { view: { state: "on", account: "editor@example.com", device: macbook, peers: [] }, peers: [] };
    await renderPage();
    expect(container.querySelector(".device-filter")).toBeNull();
    expect(container.querySelectorAll(".device-pill")).toHaveLength(0);
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Grid view"]')!.click());
    expect(container.querySelector(".device-filter")).toBeNull();
    expect(container.querySelectorAll(".device-pill")).toHaveLength(0);
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="List view"]')!.click());

    // Multiple devices linked: shows dropdown and device label on every project.
    deviceState = {
      view: { state: "on", account: "editor@example.com", device: macbook, peers: [{ ...studio, online: true, projects: 1 }] },
      peers: [{ ...studio, online: true, projects: [studioProject] }],
    };
    await renderPage();
    expect(container.querySelector(".device-filter")).not.toBeNull();
    expect([...container.querySelectorAll(".device-pill")].map(el => el.textContent)).toEqual(["MacBook Pro", "Edit suite"]);
    expect([...container.querySelectorAll(".device-pill .computer-icon")].map(el => el.getAttribute("title"))).toEqual(["Laptop", "Mac Studio"]);

    expect([...container.querySelectorAll(".device-pill")].map(el => !!el.querySelector(".computer-connected"))).toEqual([false, true]);
    expect(container.querySelector(".device-pill .computer-icon .computer-connected")).toBeNull();

    // Filter to the remote device, then remove it: dropdown and pills disappear and local projects stay visible.
    const trigger = container.querySelector<HTMLButtonElement>(".device-filter button")!;
    await act(async () => trigger.click());
    expect(document.querySelectorAll('[role="listbox"] .preference-divider')).toHaveLength(1);
    const studioOption = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(el => el.textContent?.trim() === "Edit suite")!;
    expect(studioOption.querySelector(".computer-icon")?.getAttribute("title")).toBe("Mac Studio");
    expect(studioOption.querySelector(".computer-icon .computer-connected")).toBeNull();
    expect(studioOption.querySelector(".computer-connected")).not.toBeNull();
    await act(async () => studioOption.click());
    expect(trigger.querySelector(".computer-icon .computer-connected")).toBeNull();
    expect(trigger.querySelector(".computer-connected")).not.toBeNull();
    expect(trigger.querySelector(".computer-icon")?.getAttribute("title")).toBe("Mac Studio");
    expect([...container.querySelectorAll(".project-caption h2")].map(el => el.textContent)).toEqual(["Studio cut"]);

    deviceState = { view: { state: "on", account: "editor@example.com", device: macbook, peers: [] }, peers: [] };
    await renderPage();
    expect(container.querySelector(".device-filter")).toBeNull();
    expect(container.querySelectorAll(".device-pill")).toHaveLength(0);
    expect([...container.querySelectorAll(".project-caption h2")].map(el => el.textContent)).toEqual(["Local cut"]);
    expect(container.textContent).not.toContain("No projects on this device");

    // Empty library with multiple devices linked: dropdown stays hidden when there are no projects to filter.
    deviceState = {
      view: { state: "on", account: "editor@example.com", device: macbook, peers: [{ ...studio, online: true, projects: 0 }] },
      peers: [{ ...studio, online: true, projects: [] }],
    };
    await act(async () => {
      useProjectStore.setState({ list: [], listStatus: "ready" });
      root.render(<MemoryRouter><ProjectsPage /></MemoryRouter>);
    });
    expect(container.querySelector(".device-filter")).toBeNull();
  } finally {
    await act(() => root.unmount());
    container.remove();
    localStorage.removeItem("scarlet.projectDeviceFilter");
    localStorage.removeItem("scarlet.projectView");
    useProjectStore.setState(previous, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("keeps incoming files on the local project row when a linked computer has the same project ID", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const previous = useProjectStore.getState();
  const db = buildDb();
  const project = { ...db.summaries[PRJ]!, name: "Local cut", poster: null };
  const here = { id: "here", name: "Laptop" };
  const studio = { id: "studio", name: "Mac Studio", online: true };
  vi.spyOn(linkedDevices, "useDeviceList").mockReturnValue({
    view: { state: "on", device: here, peers: [studio] },
    peers: [{ ...studio, projects: [{ ...project, name: "Studio cut" }] }], refresh: vi.fn(), error: "",
  });
  const job = { projectId: PRJ, state: "sending" as const, file: 1, files: 1, sent: 20, total: 50 };
  vi.spyOn(linkedDevices, "useFileSends").mockReturnValue([
    { ...job, id: "in", source: studio.id, destination: here.id, name: "studio.mov" },
    { ...job, id: "out", destination: studio.id, name: "laptop.mov" },
  ]);
  vi.spyOn(linkedDevices, "useProjectMoves").mockReturnValue({ moves: [], reload: vi.fn() });
  vi.spyOn(api, "projects").mockResolvedValue({ projects: [project] });
  vi.spyOn(api, "trash").mockResolvedValue({ projects: [] });
  vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings });
  useProjectStore.setState({ list: [project], listStatus: "ready", current: null });
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => root.render(<MemoryRouter><ProjectsPage /></MemoryRouter>));
    const progress = (name: string) => container.querySelector(`[aria-label="Open ${name}"]`)?.closest(".project-entry")?.querySelector(".file-send-head > span");
    expect(progress("Local cut")?.textContent).toBe("Receiving studio.mov");
    expect(progress("Studio cut")?.textContent).toBe("Sending laptop.mov");
  } finally {
    await act(() => root.unmount());
    useProjectStore.setState(previous, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("marks a linked project busy, hides it through stale refreshes and brings it back on Undo", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const previous = useProjectStore.getState();
  const db = buildDb();
  const localProject = { ...db.summaries[PRJ]!, id: "prj_local", name: "Local cut", poster: null };
  const studioProjects = ["Studio cut", "B-roll pass"].map((name, i) => ({ ...db.summaries[PRJ]!, id: `prj_studio_${i}`, name, poster: null }));
  const macbook = { id: "11111111-1111-4111-8111-111111111111", name: "MacBook Pro" };
  const studio = { id: "22222222-2222-4222-8222-222222222222", name: "Edit suite", kind: "mac-studio" as const };
  // The library's copy of the other computer's projects is read later, so it still lists what was trashed.
  vi.spyOn(linkedDevices, "useDeviceList").mockImplementation(() => ({
    view: { state: "on", account: "editor@example.com", device: macbook, peers: [{ ...studio, online: true, projects: 2 }] },
    peers: [{ ...studio, online: true, projects: studioProjects }],
    refresh: vi.fn(),
    error: "",
  }));
  vi.spyOn(linkedDevices, "useProjectMoves").mockReturnValue({ moves: [], reload: vi.fn() });
  vi.spyOn(linkedDevices, "useFileSends").mockReturnValue([]);
  vi.spyOn(api, "projects").mockResolvedValue({ projects: [localProject] });
  vi.spyOn(api, "trash").mockResolvedValue({ projects: [] });
  vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings });
  const trashed: { id: string; name: string; deletedAt: string; purgeAt: string }[] = [];
  const studioApi = {
    trash: vi.fn(async () => ({ projects: [...trashed] })),
    deleteProject: vi.fn(async (id: string) => {
      trashed.push({ id, name: studioProjects.find(p => p.id === id)!.name, deletedAt: new Date().toISOString(), purgeAt: new Date().toISOString() });
      return {};
    }),
    restoreProject: vi.fn(async (id: string) => {
      trashed.splice(trashed.findIndex(p => p.id === id), 1);
      return {};
    }),
  };
  vi.spyOn(client, "clientForDevice").mockImplementation(id => (id === studio.id ? studioApi : api) as never);
  useProjectStore.setState({ list: [localProject], listStatus: "ready", current: null });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const button = (text: string, scope: ParentNode = container) => [...scope.querySelectorAll("button")].find(b => b.textContent?.trim() === text);
  const tap = (element: Element | null | undefined) => act(async () => {
    expect(element).toBeTruthy();
    (element as HTMLElement).click();
  });
  try {
    await act(async () => root.render(<MemoryRouter><ProjectsPage /></MemoryRouter>));
    const trashTab = (n: number) => container.querySelector<HTMLButtonElement>(`.library-trash-button[aria-label="Trash (${n})"]`);
    expect(trashTab(1)).toBeNull();
    const local = projectTab(studioProjects[0]!);
    const remote = studioProjects.map(p => projectTab(p, studio.id));
    saveTabs({ tabs: [local, ...remote], places: new Map(), grid: false, visible: [] });
    // The other computer can take a while to answer, then take longer to update its list.
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const move = studioApi.deleteProject.getMockImplementation()!;
    studioApi.deleteProject.mockImplementationOnce(async id => { await pending; return move(id); });
    await tap(container.querySelector('[aria-label="Actions for Studio cut"]'));
    await tap(button("Move to Trash"));
    expect(studioApi.deleteProject).toHaveBeenCalledWith("prj_studio_0");
    const entry = () => [...container.querySelectorAll(".project-entry")].find(el => el.textContent?.includes("Studio cut"));
    expect(entry()?.querySelector('[role="status"]')?.textContent).toBe("Moving to Trash…");
    expect(entry()?.querySelector("a, .project-actions")).toBeNull();
    expect(entry()?.querySelector("input")?.disabled).toBe(true);
    await tap(container.querySelector('[aria-label="Grid view"]'));
    await tap(container.querySelector('[aria-label="Select all visible projects"]'));
    expect(entry()?.querySelector("input")?.checked).toBe(false);
    expect(container.querySelector(".library-selection-bar")?.textContent).toContain("2 selected");
    await tap(button("Clear selection"));
    expect(entry()?.querySelector(".project-actions")).toBeNull();
    expect(studioApi.deleteProject).toHaveBeenCalledOnce();
    await act(async () => finish());
    expect(entry()).toBeUndefined();
    expect(loadTabs().tabs.map(t => t.key)).toEqual([local.key, remote[1]!.key]);
    await vi.waitFor(() => expect(trashTab(1)).toBeTruthy());
    // Undo puts it back on the computer it lives on.
    await tap(button("Undo", container.querySelector(".trash-undo-note")!));
    expect(studioApi.restoreProject).toHaveBeenCalledWith("prj_studio_0");
    expect(entry()?.querySelector("a")).toBeTruthy();
    await vi.waitFor(() => expect(container.querySelector('.library-trash-button[aria-label="Trash"]')).toBeTruthy());
    // And from a selection.
    await tap(container.querySelector('input[aria-label="Select B-roll pass"]'));
    await tap(button("Move to Trash", container.querySelector(".library-selection-bar")!));
    expect(studioApi.deleteProject).toHaveBeenCalledWith("prj_studio_1");
    expect(container.querySelector('[aria-label="Select B-roll pass"]')).toBeNull();
    expect(loadTabs().tabs.map(t => t.key)).toEqual([local.key]);
    await vi.waitFor(() => expect(trashTab(1)).toBeTruthy());
    // An old list can also arrive after the move was made in another window.
    const stale = studioProjects[0]!;
    const missing = new ScarletApiError(404, "not_found", `project ${stale.id} not found`);
    studioApi.deleteProject.mockRejectedValueOnce(missing).mockRejectedValueOnce(missing);
    await tap(container.querySelector('[aria-label="Actions for Studio cut"]'));
    await tap(button("Move to Trash"));
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Studio cut: This project is no longer available.");
    expect(entry()?.querySelector("input")?.disabled).toBe(false);
    trashed.push({ ...stale, deletedAt: new Date().toISOString(), purgeAt: new Date().toISOString() });
    await tap(container.querySelector('[aria-label="Actions for Studio cut"]'));
    await tap(button("Move to Trash"));
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(entry()).toBeUndefined();
    await vi.waitFor(() => expect(trashTab(2)).toBeTruthy());
  } finally {
    await act(() => root.unmount());
    useLibraryTrash.setState({ moves: new Map() });
    container.remove();
    sessionStorage.removeItem("scarlet.projectTabs");
    localStorage.removeItem("scarlet.projectTabs");
    localStorage.removeItem("scarlet.projectView");
    useProjectStore.setState(previous, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
