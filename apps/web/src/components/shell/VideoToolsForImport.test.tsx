// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "../../lib/client";
import * as desktopModule from "../../lib/desktop";
import { desktop, type FfmpegStatus } from "../../lib/desktop";
import { dropTargets } from "../../lib/dropTargets";
import { buildDb, PRJ } from "../../lib/mock/fixtures";
import { pendingImports } from "../../lib/pendingImports";
import * as upload from "../../lib/upload";
import { useVideoTools } from "../../lib/videoTools";
import { ProjectsPage } from "../../pages/ProjectsPage";
import { useProjectStore } from "../../stores/project";
import { useUiStore } from "../../stores/ui";
import { enqueueImports, resumeImports } from "../media/importQueue";
import { VideoToolsForImport } from "./FfmpegSetup";

const missing = { installed: false, canInstall: true };
const installed = { installed: true, canInstall: true };
const files = ["/clips/Interview.mov", "/clips/B-roll.mp4"];
const initialProjects = useProjectStore.getState();
const initialUi = useUiStore.getState();
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const button = (label: string) => [...container.querySelectorAll("button")].findLast(b => b.textContent?.trim() === label)!;
const click = async (label: string) => act(async () => button(label).click());

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(desktopModule, "isDesktop").mockReturnValue(true);
  vi.spyOn(desktop, "ffmpegStatus").mockResolvedValue(missing);
  vi.spyOn(desktop, "ffmpegInstall").mockResolvedValue(installed);
  const db = buildDb();
  vi.spyOn(api, "trash").mockResolvedValue({ projects: [] });
  vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings });
  vi.spyOn(api, "expandMediaPaths").mockImplementation(async paths => ({ files: [...paths], folders: 0, emptyFolders: [] }));
  vi.spyOn(upload, "importLocalFile").mockResolvedValue(db.media[PRJ]![0]!);
  const project = db.projects.find(p => p.id === PRJ)!;
  useProjectStore.setState({ list: [], listStatus: "ready", loadList: vi.fn(), createProject: vi.fn().mockResolvedValue(project),
    createSampleProject: vi.fn().mockResolvedValue(project), upsertMedia: vi.fn(), updateProject: vi.fn() });
  useUiStore.setState({ signInLater: true });
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  useVideoTools.setState(useVideoTools.getInitialState(), true);
  useProjectStore.setState(initialProjects, true);
  useUiStore.setState(initialUi, true);
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const showLibrary = () => act(async () => root.render(<MemoryRouter>
  <Routes><Route path="/" element={<ProjectsPage />} /><Route path="/p/:id" element={<output>Workspace</output>} /></Routes>
  <VideoToolsForImport />
</MemoryRouter>));

it("holds dropped files and the project name through cancel and a failed install, then continues exactly once", async () => {
  const { createProject } = useProjectStore.getState();
  vi.mocked(desktop.ffmpegInstall).mockRejectedValueOnce(new Error("Download interrupted."));
  await showLibrary();
  await act(async () => { dropTargets.get(container.querySelector("[data-file-drop]")!)!.drop(files); });
  await click("Create project");
  expect(button("Install and continue")).toBeDefined();
  expect(createProject).not.toHaveBeenCalled();
  await click("Cancel");
  expect(desktop.ffmpegInstall).not.toHaveBeenCalled();
  expect(container.querySelector<HTMLInputElement>("#np-name")?.value).toBe("Interview");
  expect(container.querySelectorAll(".new-project-files li")).toHaveLength(2);
  await click("Create project");
  await click("Install and continue");
  expect(container.querySelector("dialog:last-of-type [role=alert]")?.textContent).toContain("Download interrupted.");
  expect(createProject).not.toHaveBeenCalled();
  expect(upload.importLocalFile).not.toHaveBeenCalled();
  await click("Install and continue");
  expect(createProject).toHaveBeenCalledExactlyOnceWith({ name: "Interview" });
  expect(vi.mocked(upload.importLocalFile).mock.calls.map(call => call[1])).toEqual(files);
  expect(container.textContent).toBe("Workspace");
  expect(pendingImports(PRJ)).toEqual([]);
});

it("doesn’t require an installation to open an empty project", async () => {
  await showLibrary();
  await click("New project");
  await click("Create project");
  expect(desktop.ffmpegInstall).not.toHaveBeenCalled();
  expect(container.textContent).toBe("Workspace");
});

it("waits for the first check before making a sample, even if its button was already visible", async () => {
  const { createSampleProject } = useProjectStore.getState();
  let checked!: (result: FfmpegStatus) => void;
  vi.mocked(desktop.ffmpegStatus).mockReturnValueOnce(new Promise(resolve => { checked = resolve; }));
  await showLibrary();
  await click("Try a sample project");
  expect(createSampleProject).not.toHaveBeenCalled();
  await act(async () => checked(missing));
  expect(desktop.ffmpegStatus).toHaveBeenCalledOnce();
  await click("Install and continue");
  expect(createSampleProject).toHaveBeenCalledOnce();
  expect(container.textContent).toBe("Workspace");
});

it("holds existing-project imports during a shared installation, including on reopen, and respects cancellation", async () => {
  let finish!: (status: FfmpegStatus) => void;
  vi.mocked(desktop.ffmpegInstall).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await showLibrary();
  await click("Install FFmpeg");
  let job!: Promise<void>;
  await act(async () => {
    job = enqueueImports(PRJ, files);
    await resumeImports(PRJ, []);
  });
  expect(pendingImports(PRJ).map(i => i.source)).toEqual(files);
  expect(upload.importLocalFile).not.toHaveBeenCalled();
  await click("Cancel");
  await job;
  expect(pendingImports(PRJ)).toEqual([]);
  await act(async () => { job = enqueueImports(PRJ, [files[1]!]); });
  await act(async () => { finish(installed); await job; });
  expect(desktop.ffmpegInstall).toHaveBeenCalledOnce();
  expect(vi.mocked(upload.importLocalFile).mock.calls.map(call => call[1])).toEqual([files[1]]);
});

it("recovers a failed check and supports a manual installation without dropping an import", async () => {
  vi.mocked(desktop.ffmpegStatus).mockRejectedValueOnce(new Error("Status unavailable."))
    .mockResolvedValueOnce({ installed: false, canInstall: false }).mockResolvedValueOnce(installed);
  await act(async () => root.render(<VideoToolsForImport />));
  let job!: Promise<void>;
  await act(async () => { job = enqueueImports(PRJ, files); });
  expect(container.textContent).toContain("Status unavailable.");
  await click("Check again");
  expect(container.textContent).toContain("package manager");
  expect(upload.importLocalFile).not.toHaveBeenCalled();
  await click("Check again");
  await job;
  expect(desktop.ffmpegInstall).not.toHaveBeenCalled();
  expect(vi.mocked(upload.importLocalFile).mock.calls.map(call => call[1])).toEqual(files);
});
