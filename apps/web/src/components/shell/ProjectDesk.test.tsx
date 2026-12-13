// @vitest-environment happy-dom
import { act, useContext, useLayoutEffect, type ComponentProps } from "react";
import { createPortal } from "react-dom";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { flushSaves } from "../../lib/pendingSaves";
import { api } from "../../lib/client";
import { PageCovered } from "../../lib/pageVisibility";
import { trashLibraryProjects } from "../../pages/projects/deviceProjects";
import { usePlayerStore } from "../../stores/player";
import { useProjectStore } from "../../stores/project";
import { closeTrashedTab, loadTabs, saveTabs, projectTab } from "../../stores/projectTabs";
import { useUiStore } from "../../stores/ui";
import type { GridPreview } from "../player/GridPreview";
import { ProjectDesk } from "./ProjectDesk";
import { ProjectDeskContext } from "./ProjectDeskContext";

const computer = vi.hoisted(() => ({ active: "" }));
vi.mock("../../lib/client", async original => {
  const client = await original<typeof import("../../lib/client")>();
  const { MockClient } = await import("../../lib/mock/MockClient");
  const api = new MockClient(() => "test");
  return { ...client, api, get activeDevice() { return computer.active; }, clientForDevice: () => api };
});

vi.mock("../player/GridPreview", () => ({
  GridPreview: (props: ComponentProps<typeof GridPreview>) => {
    useLayoutEffect(() => {
      if (props.playback) props.onPlaying(props.playback.playing);
    }, [props.playback]);
    return <div className="grid-preview-test" data-playing={props.playback?.playing} data-aspect={props.previewAspect}>
      <button onClick={() => props.onSelect(true)}>Pick {props.name}</button>
      <button onClick={() => props.onTime(18)}>Scrub {props.name}</button>
    </div>;
  },
}));

const initial = useProjectStore.getState();
const initialUi = useUiStore.getState();
const initialPlayer = usePlayerStore.getState();
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

function Rail() {
  const current = useProjectStore(s => s.current!);
  const { search } = useLocation();
  const desk = useContext(ProjectDeskContext);
  const expand = desk?.expandGrid;
  useLayoutEffect(() => useUiStore.getState().openDraft(current.id), [current.id]);
  return <>
    {desk?.singleProjectMenu}
    {desk?.playerToolsHost && createPortal(<span data-tools>{current.id}</span>, desk.playerToolsHost)}
    <output>{current.project.name}{search}</output>
    <button onClick={() => desk?.reportStatus({ id: current.id, need: 12, working: true })}>Update review</button>
    {expand && <button onClick={expand}>Review</button>}
  </>;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useUiStore.getState().setAlphaFeatures({ projectTabs: true });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  useProjectStore.setState(initial, true);
  useUiStore.setState(initialUi, true);
  usePlayerStore.setState(initialPlayer, true);
  sessionStorage.clear();
  localStorage.clear();
  computer.active = "";
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function open(count = 1) {
  const { projects } = await api.projects();
  const list = projects.slice(0, 2).map((p, index) => ({ ...p, name: index ? "Second" : "First" }));
  // The catalog can include projects outside the current grid.
  for (let n = 3; n <= 5; n++) list.push({ ...list[0]!, id: "extra-" + n, name: "Extra " + n });
  const tabs = list.slice(0, count).map(p => projectTab(p));
  saveTabs({ tabs, places: new Map(), grid: false, visible: [] });
  useProjectStore.setState({ list, listStatus: "ready" });
  await renderDesk(tabs[0]!.id);
  return list;
}

function Library() {
  const { state } = useLocation();
  return <output data-closed={state?.closeProject}>Library</output>;
}

async function renderDesk(id: string, covered = false) {
  await act(async () => root.render(<PageCovered.Provider value={covered}><MemoryRouter initialEntries={["/p/" + id]}><Routes>
    <Route path="/p/:id" element={<ProjectDesk />}><Route index element={<Rail />} /></Route>
    <Route index element={<Library />} />
  </Routes></MemoryRouter></PageCovered.Provider>));
  await waitForProject(id);
}

async function waitForProject(id: string) {
  await act(async () => vi.waitFor(() => expect(useProjectStore.getState().current?.id).toBe(id)));
}
async function click(button: Element | null | undefined) {
  expect(button).toBeInstanceOf(HTMLButtonElement);
  await act(async () => (button as HTMLButtonElement).click());
}
function byText(label: string) {
  return Array.from(document.querySelectorAll("button")).find(b => b.textContent === label);
}
const tabs = () => container.querySelectorAll('[role="tab"]');
const monitors = () => container.querySelectorAll(".project-monitor");
const playback = () => Array.from(monitors(), monitor => monitor.querySelector<HTMLElement>(".grid-preview-test")?.dataset.playing);
const space = () => act(async () => {
  document.body.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", bubbles: true, cancelable: true }));
});
const addProject = () => container.querySelector('button[aria-label="Open project in a tab"], button[aria-label="Add project to grid"]');
function expectNoTabRow() {
  expect(container.querySelector('.project-tabs, [role="tablist"], [role="tab"]')).toBeNull();
  expect(addProject()).toBeTruthy();
}

it("keeps the active project tools in the tab row only while editing multiple projects", async () => {
  const [first, second] = await open(2);
  const tools = () => container.querySelector(".project-tabs [data-tools]")?.textContent;
  expect(tools()).toBe(first!.id);
  await click(tabs()[1]);
  await waitForProject(second!.id);
  expect(tools()).toBe(second!.id);
  await click(byText("Grid"));
  expect(tools()).toBeUndefined();
  await click(byText("Back to editor"));
  expect(tools()).toBe(second!.id);
  await click(container.querySelectorAll(".project-tab-close")[0]);
  expect(tools()).toBeUndefined();
  expect(addProject()).toBeTruthy();
});

it("opens a second tab, preserves drafts and clocks, closes its neighbor and returns to Projects after the last close", async () => {
  const [first, second] = await open();
  expectNoTabRow();
  expect(container.querySelector(".project-desk-editor")?.contains(addProject())).toBe(true);
  usePlayerStore.getState().setTime(9.5);
  useUiStore.setState({ agentDraft: "Shorten the intro" });
  await click(addProject());
  await click(byText("Second"));
  await waitForProject(second!.id);
  expect(tabs()).toHaveLength(2);
  expect(useUiStore.getState().agentDraft).toBe("");
  await click(tabs()[0]);
  await waitForProject(first!.id);
  expect(container.querySelector("output")?.textContent).toContain("?t=9.5");
  expect(useUiStore.getState().agentDraft).toBe("Shorten the intro");
  await click(container.querySelectorAll(".project-tab-close")[1]);
  expectNoTabRow();
  expect(useProjectStore.getState().current?.id).toBe(first!.id);
  await click(addProject());
  await click(byText("Close project"));
  expect(container.textContent).toBe("Library");
  expect(container.querySelector("output")?.dataset.closed).toBe("true");
  expect(loadTabs().tabs).toEqual([]);
});

it("distinguishes a visit to Projects from closing the last project", async () => {
  await open();
  await click(addProject());
  await click(byText("All projects"));
  expect(container.textContent).toBe("Library");
  expect(container.querySelector("output")?.dataset.closed).toBeUndefined();
  expect(loadTabs().tabs).toHaveLength(1);
});

it("never navigates to another tab when the covered project goes to Trash", async () => {
  const [first, second] = await open(2);
  await renderDesk(first!.id, true);
  const read = vi.spyOn(api, "workspace");
  await act(async () => closeTrashedTab(projectTab(first!).key));
  expect(read).not.toHaveBeenCalled();
  expect(useProjectStore.getState().current?.id).toBe(first!.id);
  expect(flushSaves(true)).toBe("ready");
  expect(loadTabs().tabs.map(t => t.id)).toEqual([second!.id]);
});

it("pauses a covered grid and ignores Space until returning to the same pictures", async () => {
  const [first] = await open(2);
  await click(byText("Grid"));
  await click(monitors()[0]?.querySelector(".grid-preview-test button:last-child"));
  await space();
  expect(playback()[0]).toBe("true");
  const monitor = monitors()[0];
  await renderDesk(first!.id, true);
  expect(playback()[0]).toBe("false");
  await space();
  expect(playback()[0]).toBe("false");
  expect(flushSaves(true)).toBe("ready");
  expect(loadTabs().places.get(projectTab(first!).key)?.time).toBe(18);
  await renderDesk(first!.id);
  expect(monitors()[0]).toBe(monitor);
  expect(playback()[0]).toBe("false");
  await space();
  expect(playback()[0]).toBe("true");
});

it("sizes each preview from its own project before loading the cut", async () => {
  const [first, second, third] = await open(3);
  await act(async () => useProjectStore.setState({ list: [first!, second!, { ...third!, duration: 0 }] }));
  await click(byText("Grid"));
  const aspects = Array.from(container.querySelectorAll<HTMLElement>(".grid-preview-test"), el => el.dataset.aspect);
  expect(aspects).toEqual([String(16 / 9), String(9 / 16), undefined]);
});

it("keeps at most four previews mounted as the rail changes and returns to the selected time", async () => {
  const [first, second] = await open(5);
  await click(byText("Grid"));
  expectNoTabRow();
  expect(monitors()).toHaveLength(4);
  expect(container.querySelector(".project-grid")?.previousElementSibling?.contains(addProject())).toBe(true);
  const original = monitors()[0];
  expect(byText("Play all")).toBeUndefined();
  await click(byText("Scrub Second"));
  expect(usePlayerStore.getState().time).toBe(0);
  await click(byText("Pick Second"));
  await waitForProject(second!.id);
  expect(usePlayerStore.getState().time).toBe(18);
  expect(monitors()[0]).toBe(original);
  expect(monitors()[1]?.getAttribute("data-selected")).toBe("true");
  await click(byText("Back to editor"));
  expect(tabs()).toHaveLength(5);
  expect(tabs()[1]?.getAttribute("aria-selected")).toBe("true");
  expect(monitors()).toHaveLength(0);
  expect(container.querySelector("output")?.textContent).toContain("?t=18");
  await click(byText("Back to grid"));
  expectNoTabRow();
  expect(container.querySelector("[data-playing]")).toBeNull();
  await click(byText("Review"));
  expect(monitors()).toHaveLength(0);
  await click(container.querySelectorAll(".project-tab-close")[1]);
  expect(tabs()).toHaveLength(4);
  expect(loadTabs().tabs.some(t => t.id === second!.id)).toBe(false);
  expect(loadTabs().tabs[0]?.id).toBe(first!.id);
});

it.each(["picture", "tab", "expand"])("switches by %s without flashing the opening screen during the read", async via => {
  const [, second] = await open(2);
  if (via !== "tab") await click(byText("Grid"));
  const detail = await act(async () => api.workspace(second!.id));
  let finish!: (value: typeof detail) => void;
  const read = vi.spyOn(api, "workspace").mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const monitor = monitors()[1];
  const outgoing = container.querySelector("output")!;
  await click(via === "tab" ? tabs()[1] : via === "picture" ? byText("Pick Second") :
    monitor?.querySelector('[aria-label="Expand Second"]'));
  expect(read).toHaveBeenCalledWith(second!.id);
  expect(container.textContent).not.toContain("Opening project");
  expect(container.querySelector("output")).toBe(outgoing);
  expect(outgoing.closest("[inert]")).toBeTruthy();
  const shortcut = vi.fn();
  window.addEventListener("keydown", shortcut);
  try {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "k" }));
    expect(shortcut).not.toHaveBeenCalled();
  } finally { window.removeEventListener("keydown", shortcut); }
  if (via !== "tab") {
    expectNoTabRow();
    expect(monitors()[1]).toBe(monitor);
    const add = addProject()!;
    await act(async () => { add.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })); });
    expect(add.getAttribute("aria-expanded")).toBe("true");
    await click(add);
  }
  await act(async () => finish(detail));
  await waitForProject(second!.id);
  if (via === "picture") {
    expectNoTabRow();
    expect(monitors()[1]?.getAttribute("data-selected")).toBe("true");
  } else {
    expect(tabs()[1]?.getAttribute("aria-selected")).toBe("true");
  }
  expect(monitors()).toHaveLength(via === "picture" ? 2 : 0);
  expect(container.querySelector("[inert]")).toBeNull();
});

it("keeps the grid usable when expanding a just-selected picture and changing your mind", async () => {
  const [, second] = await open(2);
  await click(byText("Grid"));
  const detail = await act(async () => api.workspace(second!.id));
  let finish!: (value: typeof detail) => void;
  vi.spyOn(api, "workspace").mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await click(byText("Pick Second"));
  const tile = monitors()[1]!;
  await space();
  expect(playback()).toEqual([undefined, "true"]);
  await click(tile.querySelector('[aria-label="Expand Second"]'));
  expect(monitors()[1]).toBe(tile);
  expect(playback()).toEqual([undefined, "true"]);
  await click(tile.querySelector(".project-monitor-name"));
  await act(async () => finish(detail));
  await waitForProject(second!.id);
  expect(monitors()[1]).toBe(tile);
  expect(playback()).toEqual([undefined, "true"]);
  await space();
  expect(playback()).toEqual([undefined, "false"]);
});

it("ignores a slow tab after switching back and still surfaces a failed switch", async () => {
  const [first, second] = await open(2);
  const detail = await act(async () => api.workspace(second!.id));
  let finish!: (value: typeof detail) => void;
  const read = vi.spyOn(api, "workspace").mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await click(tabs()[1]);
  await click(tabs()[0]);
  await act(async () => finish(detail));
  await act(async () => vi.waitFor(() => expect(useProjectStore.getState().status).toBe("ready")));
  expect(useProjectStore.getState().current?.id).toBe(first!.id);
  expect(container.querySelector("[inert]")).toBeNull();
  read.mockRejectedValueOnce(new Error("Project unavailable"));
  await click(tabs()[1]);
  expect(container.textContent).toContain("Project unavailable");
  expect(container.querySelector("output")).toBeNull();
  await click(byText("Retry"));
  await waitForProject(second!.id);
});

it("offers a direct way back to the same grid after expanding a video", async () => {
  const [, second] = await open(2);
  await click(byText("Grid"));
  await click(byText("Scrub Second"));
  await click(monitors()[1]?.querySelector('[aria-label="Expand Second"]'));
  await waitForProject(second!.id);
  expect(monitors()).toHaveLength(0);
  expect(container.querySelector("output")?.textContent).toContain("?t=18");
  await click(byText("Back to grid"));
  expect(monitors()).toHaveLength(2);
  expect(monitors()[1]?.getAttribute("data-selected")).toBe("true");
});

it("uses Space to play and pause only the selected preview without showing group controls", async () => {
  const [, second] = await open(2);
  await click(byText("Grid"));
  await space();
  expect(playback()).toEqual(["true", undefined]);
  expect(byText("Pause all")).toBeUndefined();
  await click(monitors()[1]?.querySelector(".project-monitor-name"));
  await waitForProject(second!.id);
  await space();
  expect(playback()).toEqual(["true", "true"]);
  await space();
  expect(playback()).toEqual(["true", "false"]);
  await click(byText("Back to editor"));
  await click(byText("Back to grid"));
  expect(playback()).toEqual([undefined, undefined]);
});

it("closes the active project in grid without exiting or dropping the surviving monitor", async () => {
  const [, second] = await open(2);
  await click(byText("Grid"));
  const other = monitors()[1];
  await click(monitors()[0]?.querySelector('[aria-label^="Close "]'));
  await waitForProject(second!.id);
  expect(monitors()).toHaveLength(1);
  expect(monitors()[0]).toBe(other);
  expectNoTabRow();
  expect(loadTabs().tabs.map(t => t.id)).toEqual([second!.id]);
  await click(byText("Back to editor"));
  expectNoTabRow();
  expect(monitors()).toHaveLength(0);
  await click(addProject());
  await click(byText("Back to grid"));
  expectNoTabRow();
  expect(monitors()).toHaveLength(1);
});

it("can add another preview from a single project in Grid and expand back to both tabs", async () => {
  const [, second] = await open();
  await click(addProject());
  await click(byText("Grid"));
  expectNoTabRow();
  expect(monitors()).toHaveLength(1);
  await click(addProject());
  await click(byText("Second"));
  await waitForProject(second!.id);
  expectNoTabRow();
  expect(monitors()).toHaveLength(2);
  await click(monitors()[1]?.querySelector('[aria-label^="Expand "]'));
  expect(tabs()).toHaveLength(2);
  expect(tabs()[1]?.getAttribute("aria-selected")).toBe("true");
});

it("shows the live rail count in the active tab and monitor while another edit is running", async () => {
  await open(2);
  await click(byText("Grid"));
  await click(byText("Update review"));
  expectNoTabRow();
  expect(monitors()[0]?.querySelector("small")?.textContent).toBe("12 to review");
  expect(monitors()[1]?.querySelector("small")?.textContent).not.toBe("12 to review");
  await click(byText("Back to editor"));
  expect(tabs()[0]?.querySelector(".project-tab-review")?.textContent).toBe("12");
  expect(tabs()[0]?.querySelector('[data-state="working"]')).toBeTruthy();
});

it("closes a linked tab if a late Trash confirmation arrives after returning to the editor", async () => {
  const { projects } = await api.projects();
  const local = projects[0]!;
  const device = { id: "11111111-2222-3333-4444-555555555555", name: "Studio" };
  const openTabs = [projectTab(local), projectTab(local, device.id)];
  saveTabs({ tabs: openTabs, places: new Map(), grid: false, visible: [] });
  let finish!: () => void;
  const remove = vi.spyOn(api, "deleteProject").mockReturnValueOnce(new Promise(resolve => { finish = () => resolve({}); }));
  const target = { ...local, device };
  const move = trashLibraryProjects([target]);
  const repeat = await trashLibraryProjects([target]);
  expect(remove).toHaveBeenCalledOnce();
  expect(repeat.trashed).toEqual([]);
  useProjectStore.setState({ list: projects, listStatus: "ready" });
  await renderDesk(local.id);
  expect(tabs()).toHaveLength(2);
  await act(async () => { finish(); await move; });
  expectNoTabRow();
  expect(useProjectStore.getState().current?.id).toBe(local.id);
  expect(flushSaves(true)).toBe("ready");
  await act(async () => root.render(null));
  sessionStorage.clear();
  expect(loadTabs().tabs.map(t => t.key)).toEqual([openTabs[0]!.key]);
});

it("leaves the linked computer when opening a local copy of the same project", async () => {
  computer.active = "11111111-2222-3333-4444-555555555555";
  useUiStore.getState().setAlphaFeatures({ projectTabs: false });
  const { settings } = await api.settings();
  vi.spyOn(api, "settings").mockResolvedValue({ settings: { ...settings, alphaFeatures: { ...settings.alphaFeatures, projectTabs: true } } });
  const move = vi.spyOn(window.location, "replace").mockImplementation(() => {});
  const [first] = await open();
  expect(tabs()).toHaveLength(2);
  expect(tabs()[1]?.getAttribute("aria-selected")).toBe("true");
  await click(tabs()[0]);
  expect(move).toHaveBeenCalledWith("/p/" + first!.id);
  expect(loadTabs().tabs.map(t => t.device)).toEqual([undefined, computer.active]);
});

it("starts a clicked video just once when switching back from another computer", async () => {
  computer.active = "11111111-2222-3333-4444-555555555555";
  const { settings } = await api.settings();
  vi.spyOn(api, "settings").mockResolvedValue({ settings: { ...settings, alphaFeatures: { ...settings.alphaFeatures, projectTabs: true } } });
  const move = vi.spyOn(window.location, "replace").mockImplementation(() => {});
  const [first] = await open(2);
  await click(byText("Grid"));
  await click(monitors()[0]?.querySelector(".grid-preview-test button"));
  expect(move).toHaveBeenCalledWith("/p/" + first!.id);
  computer.active = "";
  const reopen = async () => {
    await act(async () => root.render(null));
    useUiStore.getState().setAlphaFeatures({ projectTabs: true });
    await renderDesk(first!.id);
  };
  await reopen();
  expect(monitors()[0]?.querySelector('[data-playing="true"]')).toBeTruthy();
  expect(monitors()[1]?.querySelector("[data-playing]")).toBeNull();
  await reopen();
  expect(container.querySelector("[data-playing]")).toBeNull();
});

it("leaves the normal editor and saved session alone when the alpha is off", async () => {
  useUiStore.getState().setAlphaFeatures({});
  const [first] = await open(2);
  expect(useProjectStore.getState().current?.id).toBe(first!.id);
  expect(container.querySelector("output")).toBeTruthy();
  expect(tabs()).toHaveLength(0);
  expect(container.querySelector(".project-desk-body")).toBeNull();
  expect(addProject()).toBeNull();
  expect(loadTabs().tabs.map(t => t.name)).toEqual(["First", "Second"]);
});

it.each(["local", "linked"])("keeps the %s editor mounted when Settings turns project tabs on and off", async host => {
  if (host === "linked") computer.active = "11111111-2222-3333-4444-555555555555";
  const { settings } = await api.settings();
  const local = vi.spyOn(api, "settings");
  const chooseTabs = (projectTabs: boolean) => {
    local.mockResolvedValue({ settings: { ...settings, alphaFeatures: { ...settings.alphaFeatures, projectTabs } } });
    useUiStore.getState().setAlphaFeatures({ projectTabs });
  };
  chooseTabs(false);
  const [first] = await open(2);
  const editor = container.querySelector("output")!;
  expect(editor).toBeTruthy();
  expect(addProject()).toBeNull();
  const read = vi.spyOn(api, "workspace");
  usePlayerStore.getState().setTime(8.75);
  for (const enabled of [true, false]) {
    await renderDesk(first!.id, true);
    await act(async () => chooseTabs(enabled));
    await renderDesk(first!.id);
    expect(tabs().length > 0).toBe(enabled);
    expect(container.querySelector("output")).toBe(editor);
    expect(usePlayerStore.getState().time).toBe(8.75);
    expect(read).not.toHaveBeenCalled();
  }
});

it("falls back to the normal editor if the linked project's local preference cannot be read", async () => {
  computer.active = "11111111-2222-3333-4444-555555555555";
  vi.spyOn(api, "settings").mockRejectedValue(new Error("Unavailable"));
  await open();
  expect(container.querySelector("output")).toBeTruthy();
  expect(tabs()).toHaveLength(0);
});

it("restores all grid clocks on a native quit without replaying any monitor", async () => {
  const [first, second] = await open(5);
  await click(byText("Grid"));
  await space();
  expect(playback()).toEqual(["true", undefined, undefined, undefined]);
  await click(byText("Scrub Second"));
  expect(flushSaves(true)).toBe("ready");
  await act(async () => root.render(null));
  sessionStorage.clear();
  expect(loadTabs().places.get(projectTab(second!).key)?.time).toBe(18);
  await renderDesk(first!.id);
  expect(loadTabs().tabs).toHaveLength(5);
  expectNoTabRow();
  expect(monitors()).toHaveLength(4);
  expect(playback()).toEqual([undefined, undefined, undefined, undefined]);
});

it("shows a previously opened tab immediately while checking for changes", async () => {
  const [first, second] = await open(2);
  await click(tabs()[1]);
  await waitForProject(second!.id);
  const detail = await act(async () => api.workspace(first!.id));
  let finish!: (value: typeof detail) => void;
  vi.spyOn(api, "workspace").mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await click(tabs()[0]);
  try {
    expect(container.querySelector("output")?.textContent).toContain(detail.project.name);
    expect(useProjectStore.getState().current?.id).toBe(first!.id);
    expect(container.querySelector("[inert]")).toBeNull();
  } finally {
    await act(async () => finish(detail));
  }
});
