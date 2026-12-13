// @vitest-environment happy-dom
import { openOptions, selectOption } from "../../../test/selectOption";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createMemoryRouter, Route, Routes, RouterProvider } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ScarletApiError } from "@scarlet/shared/clientTransport";
import { api, clientForDevice } from "../../lib/client";
import { desktop } from "../../lib/desktop";
import * as realtime from "../../lib/realtime";
import { invalidateStorageScan } from "../../lib/storage";
import { buildDb, PRJ } from "../../lib/mock/fixtures";
import { useUiStore } from "../../stores/ui";
import { usePlayerStore } from "../../stores/player";
import { useAuthStore } from "../../stores/auth";
import { useHostsStore } from "../../stores/hosts";
import { useSkillsStore } from "../../stores/skills";
import { useProjectStore } from "../../stores/project";
import { SettingsPage } from "../../pages/SettingsPage";
import { SkillsPage } from "../../pages/SkillsPage";
import { SkillEditorPage } from "../../pages/SkillEditorPage";
import { AppShell } from "./AppShell";
import { ProjectSettingsDrawer } from "./ProjectSettingsDrawer";
import { useState } from "react";
import type { DeviceIdentity } from "@scarlet/shared";
import { TrashView, useTrash } from "./TrashView";
import { ReportProblemDialog } from "./ReportProblem";
import { ShortcutsModal } from "./ShortcutsModal";

let el: HTMLDivElement;
let root: Root;
const resets = [
  () => useUiStore.setState(useUiStore.getInitialState()),
  () => usePlayerStore.setState(usePlayerStore.getInitialState()),
  () => useSkillsStore.setState(useSkillsStore.getInitialState()),
  () => useProjectStore.setState(useProjectStore.getInitialState()),
  () => useAuthStore.setState(useAuthStore.getInitialState()),
  () => useHostsStore.setState(useHostsStore.getInitialState()),
];
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
});
afterEach(async () => {
  await act(async () => root.unmount());
  el.remove();
  for (const reset of resets) reset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
// A data router, as the app has: Settings asks before leaving with unsaved changes, which only one can do.
const mount = (component: ReactNode, path = "/") => act(async () => root.render(
  <RouterProvider router={createMemoryRouter([{ path: "*", element: component }], { initialEntries: [path] })} />));
const click = (button: HTMLElement) => act(async () => button.click());
const named = (label: string) => el.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!;

it("opens shortcut help from Settings and dismisses its modal", async () => {
  await mount(<><SettingsPage /><ShortcutsModal /></>, "/settings/skills");
  expect(named("Projects").getAttribute("href")).toBe("/");
  expect(el.querySelector(".studio-topbar")).toBeNull();
  // The sections have Shortcuts and no second button for it: the list opens from that tab's page or with ?.
  expect([...el.querySelectorAll("button")].some(b => b.textContent === "Keyboard shortcuts")).toBe(false);
  expect([...el.querySelectorAll('nav[aria-label="Settings sections"] a')].map(a => a.textContent)).toEqual(["General", "Models & accounts", "Connectors", "Media", "Skills", "Styles", "Shortcuts", "Usage", "Advanced", "Updates", "About"]);
  // The way back heads the sections, before the title.
  expect(el.querySelector(".settings-sidebar-head")!.firstElementChild).toBe(named("Projects"));
  await act(async () => useUiStore.getState().setShortcutsOpen(true));
  const dialog = el.querySelector("dialog")!;
  expect(dialog.open).toBe(true);
  expect(dialog.textContent).toContain("Apply the suggestion");
  await click(dialog.querySelector('[aria-label="Close"]')!);
  expect(el.querySelector("dialog")).toBeNull();
});

it("opens the shortcut list with ? and closes it with ? again, once however long the key is held", async () => {
  useAuthStore.setState({ status: "ready", bootstrap: async () => {} });
  useHostsStore.setState({ load: async () => {} });
  vi.spyOn(realtime, "startRealtime").mockReturnValue(() => {});
  vi.spyOn(api, "settings").mockResolvedValue({ settings: buildDb().settings });
  await act(async () => root.render(<RouterProvider router={createMemoryRouter(
    [{ element: <AppShell />, children: [{ path: "*", element: <p>Page</p> }] }], { initialEntries: ["/settings"] })} />));
  const press = (key: string, repeat = false) => act(async () => {
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key, repeat, bubbles: true, cancelable: true }));
  });
  /** The key held down: it repeats until it is let go. */
  const hold = async (key: string) => { for (let i = 0; i < 3; i++) await press(key, true); };
  await press("?");
  expect(el.querySelector("dialog")?.textContent).toContain("Keyboard shortcuts");
  // Held, the key that opened the list doesn't shut it again.
  await hold("?");
  expect(el.querySelector("dialog")).not.toBeNull();
  // Another key isn't the list's.
  await press("k");
  expect(el.querySelector("dialog")).not.toBeNull();
  // Page shortcuts stop while a dialog is open. The list still closes on its own key, and opens on it again.
  await press("?");
  expect(el.querySelector("dialog")).toBeNull();
  // Held, the key that closed the list doesn't open it again.
  await hold("?");
  expect(el.querySelector("dialog")).toBeNull();
  await press("?");
  expect(el.querySelector("dialog")).not.toBeNull();
});

it("lets the editor type a question in a report opened over keyboard help", async () => {
  useUiStore.setState({ shortcutsOpen: true });
  await mount(<><ShortcutsModal /><ReportProblemDialog open onClose={() => {}} /></>);
  const field = el.querySelector("dialog[open] textarea")!;
  const question = new KeyboardEvent("keydown", { key: "?", shiftKey: true, bubbles: true, cancelable: true });
  await act(async () => { field.dispatchEvent(question); });
  expect(question.defaultPrevented).toBe(false);
  expect(el.querySelectorAll("dialog[open]")).toHaveLength(2);
});

it("lists Settings once, with the key of the computer it is on, and the keys of the project library", async () => {
  const keysFor = (what: string) => [...el.querySelectorAll("dialog tr")].filter(row => row.children[1]!.textContent === what)
    .map(row => [...row.querySelectorAll("kbd")].map(key => key.textContent).join(" "));
  const computer = vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36");
  useUiStore.setState({ shortcutsOpen: true });
  await mount(<ShortcutsModal />);
  expect(keysFor("Open Settings")).toEqual(["Ctrl ,"]);
  expect(keysFor("Report a problem")).toEqual(["Ctrl Shift B"]);
  expect(keysFor("Zoom interface in")).toEqual(["Ctrl +"]);
  expect(keysFor("Zoom interface out")).toEqual(["Ctrl −"]);
  expect(keysFor("Reset interface zoom")).toEqual(["Ctrl 0"]);
  expect(keysFor("Select all projects")).toEqual(["Ctrl A"]);
  expect(keysFor("Clear the marked range (also Esc or Delete)")).toEqual(["Alt X"]);
  expect(keysFor("Clear the selection")).toEqual(["Esc"]);
  // The same rows name ⌘ and ⌥ on a Mac.
  computer.mockReturnValue("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15");
  await act(async () => useUiStore.setState({ shortcutsOpen: false }));
  await act(async () => useUiStore.setState({ shortcutsOpen: true }));
  expect(keysFor("Open Settings")).toEqual(["⌘ ,"]);
  expect(keysFor("Report a problem")).toEqual(["⌘ ⇧ B"]);
  expect(keysFor("Zoom interface in")).toEqual(["⌘ +"]);
  expect(keysFor("Zoom interface out")).toEqual(["⌘ −"]);
  expect(keysFor("Reset interface zoom")).toEqual(["⌘ 0"]);
  expect(keysFor("Select all projects")).toEqual(["⌘ A"]);
  expect(keysFor("Clear the marked range (also Esc or Delete)")).toEqual(["⌥ X"]);
  // No row is for another computer.
  expect(el.querySelector("dialog")!.textContent).not.toMatch(/macOS|Ctrl/);

  // The L row stays read-only (no inline picker) and reflects the chosen speed-up rate.
  expect(el.querySelector('dialog [role="combobox"]')).toBeNull();
  expect(keysFor("Play at 1×, then speed up to 1.5× (again for +0.5×, Shift slower)")).toEqual(["L"]);
  await act(async () => usePlayerStore.getState().setSpeedUpRate(2));
  expect(keysFor("Play at 1×, then speed up to 2× (again for +0.5×, Shift slower)")).toEqual(["L"]);
  await act(async () => usePlayerStore.getState().setSpeedUpRate(1.5));
});

it("searches skills across projects and agents even from an old project-filtered link", async () => {
  const fixture = buildDb().skills[0]!;
  useSkillsStore.setState({
    skills: [{ ...fixture, id: "qa-a", name: "one-skill", description: "Trim dialogue", agents: ["claude"] },
      { ...fixture, id: "qa-b", name: "two-skill", description: "Balance audio", agents: ["codex"] }],
    status: "ready", load: vi.fn().mockResolvedValue(undefined),
  });
  await mount(<Routes><Route path="/settings" element={<SettingsPage />}>
    <Route path="skills" element={<SkillsPage />} />
  </Route></Routes>, "/settings/skills?project=a");
  expect(el.querySelector('nav[aria-label="Settings sections"] a[aria-current="page"]')?.textContent).toBe("Skills");
  expect(el.querySelector('.page-heading a[href="/settings/skills/new"]')).toBeTruthy();
  expect([...el.querySelectorAll("h2, h3")].filter(node => node.textContent === "Skills")).toHaveLength(1);
  const secondSkill = () => el.querySelector('a[href="/settings/skills/qa-b"]');
  expect(secondSkill()?.textContent).toContain("two-skill");
  expect(el.querySelector('[aria-label="Agent filter"]')).toBeNull();
  expect(el.querySelector('[aria-label="Project filter"]')).toBeNull();
  expect(el.querySelector('a[href="/settings/skills/qa-a"]')).toBeTruthy();
  const search = el.querySelector<HTMLInputElement>('[aria-label="Search skills"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "AUDIO");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(el.querySelector('a[href="/settings/skills/qa-a"]')).toBeNull();
  expect(secondSkill()?.textContent).toContain("two-skill");
});

it("reviews cache cleanup separately from permanent project deletion", async () => {
  invalidateStorageScan();
  const live = { id: "prj_live", name: "Working cut", busy: false, missingSource: false, segments: ["a.mp4"], deletedAt: null };
  const deletedAt = new Date(Date.now() - 49 * 3_600_000).toISOString();
  const trashed = { ...live, id: "prj_old", name: "Retired cut", deletedAt, purgeAt: new Date(Date.parse(deletedAt) + 30 * 86_400_000).toISOString() };
  const catalog = vi.spyOn(api, "storage").mockResolvedValue({ projects: [live, trashed] });
  vi.spyOn(desktop, "measureProjectStorage").mockResolvedValue({
    prj_live: { bytes: 4096, files: 1, estimated: false }, prj_old: { bytes: 8192, files: 2, estimated: false },
  });
  const clean = vi.spyOn(api, "cleanStorage").mockResolvedValue({ projects: 1 });
  const button = (text: string) => [...document.querySelectorAll("button")].find(b => b.textContent === text)!;
  await mount(<SettingsPage />, "/settings#storage");
  expect(el.querySelector('nav a[aria-current="page"]')?.textContent).toBe("Usage");
  // The figure at the top is what cleaning up gives back, and is titled for that.
  expect(el.querySelector('[aria-label="Storage overview"]')?.textContent).toContain("Space you can free");
  expect(el.querySelector('[aria-label="Storage overview"]')?.textContent).toContain("12 KB");
  // The Trash has one name, and a project in it reads as it does in the Trash opened from the project list.
  const trash = el.querySelector('section[aria-label="Trash"]')!;
  expect(trash.querySelector("h3")?.textContent).toBe("Trash");
  expect(trash.textContent).toContain("Moved to Trash 2d ago · deleted for good in 28 days");
  await click(button("Clear cache"));
  expect(document.querySelector("dialog")?.textContent).toContain("Working cut");
  await click(button("Cancel"));
  expect(clean).not.toHaveBeenCalled();
  await click(button("Empty Trash"));
  expect(document.querySelector("dialog h2")?.textContent).toBe("Empty Trash?");
  const confirmText = document.querySelector("dialog")?.textContent ?? "";
  expect(confirmText).toContain("Retired cut");
  expect(confirmText).toContain("Space to be freed");
  expect(confirmText).toContain("8 KB");
  expect(confirmText).toContain("This cannot be undone.");
  catalog.mockResolvedValue({ projects: [live] });
  await click(button("Delete permanently"));
  expect(clean).toHaveBeenCalledWith({ kind: "trash", projects: [{ id: trashed.id, deletedAt: trashed.deletedAt }] });
  expect(el.textContent).toContain("Trash is empty.");
  invalidateStorageScan();
});

it("chooses a preference with the keyboard and saves it", async () => {
  const { settings } = buildDb();
  expect(settings.transcription.provider).toBe("whispercpp");
  vi.spyOn(api, "settings").mockResolvedValue({ settings, transcriptionAvailable: true });
  const save = vi.spyOn(api, "updateSettings").mockResolvedValue({ settings });
  await mount(<SettingsPage />, "/settings#media");
  const trigger = el.querySelector<HTMLButtonElement>('#tr-provider[role="combobox"]')!;
  const options = await openOptions(trigger);
  expect(options.find(o => o.getAttribute("aria-selected") === "true")?.textContent).toBe(trigger.textContent);
  for (const key of ["End", "Enter"]) {
    await act(async () => { trigger.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); });
  }
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  // The choice is saved as it is made: this tab has no Save.
  expect(save).toHaveBeenCalledExactlyOnceWith({ transcription: expect.objectContaining({ provider: "elevenlabs" }) });
  expect(el.querySelector('button[type="submit"]')).toBeNull();
});

it("shows the desktop build version and telemetry disclosure under About", async () => {
  vi.spyOn(api, "settings").mockResolvedValue({ settings: buildDb().settings });
  await mount(<SettingsPage />, "/settings/skills");
  await click(el.querySelector('a[href="/settings#about"]')!);
  const about = el.querySelector('section[aria-label="About Scarlet"]')!;
  expect(about.querySelector("dd")?.textContent).toBe(__SCARLET_VERSION__);
  if (__SCARLET_REVISION__) expect(about.textContent).toContain(__SCARLET_REVISION__.slice(0, 7));
  const telemetry = about.querySelector('section[aria-labelledby="telemetry-heading"]')!;
  expect(telemetry.textContent).toContain("PostHog in the US");
  for (const text of ["keep an applied edit", "send a revision", "installation-specific code", "revision text", "change.approve", "media.import"])
    expect(telemetry.textContent).toContain(text);
  expect(telemetry.querySelector("code")?.textContent).toBe("SCARLET_TELEMETRY_ENABLED=false");
  expect(about.querySelector(".computer-updates, #changelog-heading")).toBeNull();
  await click(about.querySelector('a[href="/settings#updates"]')!);
  const updates = el.querySelector(".computer-updates")!;
  expect(el.querySelector(".settings-section-title")?.textContent).toBe("Updates");
  expect(el.querySelector("#changelog-heading")?.textContent).toBe("What’s new");
  const check = updates.querySelector<HTMLButtonElement>("button")!;
  expect(check.getAttribute("aria-label")).toBe("Check this computer for updates");
  const latest = vi.spyOn(desktop, "latestUpdateRevision").mockRejectedValueOnce("Connection failed.");
  await click(check);
  expect(updates.querySelector('.computer-update-info [aria-live]')?.textContent).toBe("Connection failed.");
  if (__SCARLET_REVISION__) {
    latest.mockResolvedValueOnce(__SCARLET_REVISION__).mockResolvedValueOnce("0".repeat(40));
    await click(check);
    expect(updates.textContent).toContain("Scarlet is up to date.");
    await click(check);
    expect(updates.textContent).toContain("An update is available.");
  }
});

it("lists Scarlet's tools under the skills, with nothing to switch off", async () => {
  await mount(<SettingsPage />, "/settings#tools");
  const tools = el.querySelector('[aria-label="Editing tools"]')!;
  expect(tools.querySelector("p")?.textContent).toBe("The tools Scarlet can use depend on your request and setup.");
  expect(tools.textContent).toContain("Needs review, Working and Done");
  expect(tools.textContent).not.toContain("Safe edits");
  expect(tools.textContent).toContain("Frame inspection");
  expect(tools.querySelector('[role="switch"]')).toBeNull();
  expect(el.textContent).not.toMatch(/Optional tools|Restore tool defaults/);
});

it("previews an older skill version, restores it into the draft, and protects unsaved work", async () => {
  const db = buildDb();
  const skill = db.skills.find(s => s.version > 1)!;
  vi.spyOn(api, "skill").mockResolvedValue({ skill, versions: db.skillVersions[skill.id]! });
  const router = createMemoryRouter([
    { path: "/settings/skills/:skillId", element: <SkillEditorPage /> },
    { path: "/settings/skills", element: <p>Skill library</p> },
  ], { initialEntries: [`/settings/skills/${skill.id}`] });
  await act(async () => root.render(<RouterProvider router={router} />));
  const editor = () => el.querySelector<HTMLTextAreaElement>('[aria-label="Skill markdown"]')!;
  await selectOption(named("Version history"), /^First version/);
  expect(editor()).toBeNull();
  // The version reads line by line; what Restore puts in the editor is the same text.
  const words = (text: string) => text.replaceAll("\u200b", "").replace(/\s+/g, "");
  const olderBody = words(el.querySelector('[aria-label="Skill markdown, v1"]')!.textContent!);
  expect(olderBody).toContain("(v1)");
  const button = (label: string) => [...el.querySelectorAll("button")].find(b => b.textContent?.trim() === label)!;
  await click(button("Restore v1"));
  expect(editor().readOnly).toBe(false);
  expect(words(editor().value)).toBe(olderBody);
  expect(button("Save").disabled).toBe(false);
  await click(button("← Skills"));
  expect(el.querySelector("dialog")?.textContent).toContain("Save your skill changes?");
  await click(button("Stay"));
  expect(words(editor().value)).toBe(olderBody);
  await click(button("← Skills"));
  await click(button("Discard changes"));
  expect(el.textContent).toBe("Skill library");
  router.dispose();
});

it("sends only the name for a rename and includes format for a frame rate or aspect change", async () => {
  const db = buildDb();
  const project = db.projects.find(p => p.id === PRJ)!;
  const updateProject = vi.fn().mockResolvedValue(undefined);
  useProjectStore.setState({ current: {
    id: PRJ, project, timeline: db.timelines[project.head!]!,
    media: project.media, changes: db.changes, notes: db.notes, renders: db.renders,
    tasks: db.tasks, taskEvents: db.taskEvents, versions: db.versions[PRJ]!,
  }, updateProject });
  useUiStore.setState({ projectSettingsOpen: true });
  await mount(<ProjectSettingsDrawer onDeleted={vi.fn()} />);
  // The project's model is picked in the chat header.
  expect([...el.querySelectorAll(".label")].map(label => label.textContent)).toEqual(["Name", "Frame rate", "Aspect", "Resolution"]);
  // The name is the one field in view: the format matches the footage, so it is folded behind More options, which
  // says what it is (the editor's decision, 2026-11-28).
  expect([...el.querySelectorAll(".label")].filter(label => !label.closest("details")).map(label => label.textContent)).toEqual(["Name"]);
  expect(el.querySelector<HTMLDetailsElement>("form details")!.open).toBe(false);
  expect(el.querySelector("form details summary")!.textContent).toMatch(/^More options16:9 · \d+×\d+ · [\d.]+ fps$/);
  const name = el.querySelector<HTMLInputElement>("#ps-name")!;
  await act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "Renamed cut");
    name.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(() => { el.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  expect(updateProject).toHaveBeenLastCalledWith({ name: "Renamed cut" });
  await act(() => { useUiStore.setState({ projectSettingsOpen: true }); });
  // The first clip's format is matched while the drawer is open: the untouched fields show it, nothing warns of a
  // re-render, and a Save that only renames doesn't put the old format back.
  await act(() => { useProjectStore.setState(s => ({ current: { ...s.current!, project: { ...project, settings: { ...project.settings, fps: 23.976 } } } })); });
  expect(el.querySelector("#ps-fps")!.textContent).toContain("23.976 fps");
  expect(el.textContent).not.toContain("Scarlet prepares the video again the next time it plays.");
  await act(() => { el.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  expect(updateProject).toHaveBeenLastCalledWith({ name: project.name });
  await act(() => { useProjectStore.setState(s => ({ current: { ...s.current!, project } })); useUiStore.setState({ projectSettingsOpen: true }); });
  await selectOption(el.querySelector("#ps-aspect")!, /^9:16 vertical/);
  await selectOption(el.querySelector("#ps-fps")!, "24 fps");
  expect(el.textContent).toContain("Scarlet prepares the video again the next time it plays.");
  await act(async () => { el.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  expect(updateProject).toHaveBeenCalledWith(expect.objectContaining({
    settings: expect.objectContaining({ fps: 24, aspect: "9:16", width: 1080, height: 1920 }),
  }));
  expect(useUiStore.getState().projectSettingsOpen).toBe(false);
});

it("keeps a 4K project's resolution class when switching aspect and lets you choose resolution tiers", async () => {
  const db = buildDb();
  const base = db.projects.find(p => p.id === PRJ)!;
  const project = { ...base, settings: { ...base.settings, aspect: "16:9" as const, width: 3840, height: 2160 } };
  const updateProject = vi.fn().mockResolvedValue(undefined);
  useProjectStore.setState({ current: {
    id: PRJ, project, timeline: db.timelines[project.head!]!,
    media: project.media, changes: db.changes, notes: db.notes, renders: db.renders,
    tasks: db.tasks, taskEvents: db.taskEvents, versions: db.versions[PRJ]!,
  }, updateProject });
  useUiStore.setState({ projectSettingsOpen: true });
  await mount(<ProjectSettingsDrawer onDeleted={vi.fn()} />);

  expect(el.querySelector("#ps-aspect")!.textContent).toBe("16:9 landscape");
  expect(el.querySelector("#ps-resolution")!.textContent).toBe("4K · 3840×2160");

  const aspectOpts = await openOptions(el.querySelector("#ps-aspect")!);
  expect(aspectOpts.map(o => o.textContent)).toEqual([
    "16:9 landscape · 3840×2160",
    "9:16 vertical · 2160×3840",
    "1:1 square · 2160×2160",
    "4:5 portrait · 2160×2700",
  ]);
  await click(aspectOpts[1]!);
  expect(el.querySelector("#ps-aspect")!.textContent).toBe("9:16 vertical");
  expect(el.querySelector("#ps-resolution")!.textContent).toBe("4K · 2160×3840");
  expect(el.textContent).toContain("Scarlet prepares the video again the next time it plays.");

  const resOpts = await openOptions(el.querySelector("#ps-resolution")!);
  expect(resOpts.map(o => o.textContent)).toEqual([
    "4K · 2160×3840",
    "1440p · 1440×2560",
    "1080p · 1080×1920",
    "720p · 720×1280",
  ]);
  await click(resOpts[0]!);

  await act(async () => { el.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  expect(updateProject).toHaveBeenCalledWith(expect.objectContaining({
    settings: expect.objectContaining({ aspect: "9:16", width: 2160, height: 3840 }),
  }));
});

it("lets a 1080p project switch up to 4K or down to 720p via the Resolution picker", async () => {
  const db = buildDb();
  const base = db.projects.find(p => p.id === PRJ)!;
  const project = { ...base, settings: { ...base.settings, aspect: "16:9" as const, width: 1920, height: 1080 } };
  const updateProject = vi.fn().mockResolvedValue(undefined);
  useProjectStore.setState({ current: {
    id: PRJ, project, timeline: db.timelines[project.head!]!,
    media: project.media, changes: db.changes, notes: db.notes, renders: db.renders,
    tasks: db.tasks, taskEvents: db.taskEvents, versions: db.versions[PRJ]!,
  }, updateProject });
  useUiStore.setState({ projectSettingsOpen: true });
  await mount(<ProjectSettingsDrawer onDeleted={vi.fn()} />);

  await selectOption(el.querySelector("#ps-resolution")!, /^4K · 3840×2160$/);
  expect(el.textContent).toContain("Scarlet prepares the video again the next time it plays.");
  await act(async () => { el.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  expect(updateProject).toHaveBeenLastCalledWith(expect.objectContaining({
    settings: expect.objectContaining({ aspect: "16:9", width: 3840, height: 2160 }),
  }));

  await act(() => { useUiStore.setState({ projectSettingsOpen: true }); });
  await selectOption(el.querySelector("#ps-resolution")!, /^720p · 1280×720$/);
  await act(async () => { el.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  expect(updateProject).toHaveBeenLastCalledWith(expect.objectContaining({
    settings: expect.objectContaining({ aspect: "16:9", width: 1280, height: 720 }),
  }));
});

it("keeps an existing custom-aspect project as-is without showing Resolution until a preset aspect is picked", async () => {
  const db = buildDb();
  const base = db.projects.find(p => p.id === PRJ)!;
  const project = { ...base, settings: { ...base.settings, aspect: "custom" as const, width: 2560, height: 1080 } };
  const updateProject = vi.fn().mockResolvedValue(undefined);
  useProjectStore.setState({ current: {
    id: PRJ, project, timeline: db.timelines[project.head!]!,
    media: project.media, changes: db.changes, notes: db.notes, renders: db.renders,
    tasks: db.tasks, taskEvents: db.taskEvents, versions: db.versions[PRJ]!,
  }, updateProject });
  useUiStore.setState({ projectSettingsOpen: true });
  await mount(<ProjectSettingsDrawer onDeleted={vi.fn()} />);

  expect(el.querySelector("#ps-aspect")!.textContent).toBe("Custom · 2560×1080");
  expect(el.querySelector("#ps-resolution")).toBeNull();
  expect(el.textContent).not.toContain("Scarlet prepares the video again the next time it plays.");

  await act(async () => { el.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  expect(updateProject).toHaveBeenLastCalledWith({ name: project.name });
});

it("lists a project matched to NTSC footage at its own rate once, in place of the preset that reads the same", async () => {
  const db = buildDb();
  const project = db.projects.find(p => p.id === PRJ)!;
  const ntsc = { ...project, settings: { ...project.settings, fps: 30000 / 1001 } };
  useProjectStore.setState({ current: {
    id: PRJ, project: ntsc, timeline: db.timelines[project.head!]!,
    media: project.media, changes: db.changes, notes: db.notes, renders: db.renders,
    tasks: db.tasks, taskEvents: db.taskEvents, versions: db.versions[PRJ]!,
  } });
  useUiStore.setState({ projectSettingsOpen: true });
  await mount(<ProjectSettingsDrawer onDeleted={vi.fn()} />);
  const trigger = el.querySelector<HTMLElement>("#ps-fps")!;
  const options = await openOptions(trigger);
  const twins = options.filter(o => o.textContent === "29.97 fps");
  expect(twins).toHaveLength(1);
  expect(twins[0]!.getAttribute("aria-selected")).toBe("true");
  await click(twins[0]!);
  expect(el.textContent).not.toContain("Scarlet prepares the video again the next time it plays.");
});

it("takes a rate picked while the first clip's format lands as the footage's rate when they read the same", async () => {
  const db = buildDb();
  const project = db.projects.find(p => p.id === PRJ)!;
  const data = {
    id: PRJ, project: { ...project, settings: { ...project.settings, fps: 30 } }, timeline: db.timelines[project.head!]!,
    media: project.media, changes: db.changes, notes: db.notes, renders: db.renders,
    tasks: db.tasks, taskEvents: db.taskEvents, versions: db.versions[PRJ]!,
  };
  useProjectStore.setState({ current: data });
  useUiStore.setState({ projectSettingsOpen: true });
  await mount(<ProjectSettingsDrawer onDeleted={vi.fn()} />);
  const trigger = el.querySelector<HTMLElement>("#ps-fps")!;
  await click((await openOptions(trigger)).find(o => o.textContent === "29.97 fps")!);
  // The first clip matches the project to its 29.97 footage while the drawer is still open.
  await act(async () => useProjectStore.setState({ current: { ...data, project: { ...data.project, settings: { ...data.project.settings, fps: 30000 / 1001 } } } }));
  expect([trigger.textContent, el.textContent?.includes("Scarlet prepares the video again the next time it plays.")]).toEqual(["29.97 fps", false]);
});

it("keeps what was typed in Project settings, with the reason, when the save fails", async () => {
  const db = buildDb();
  const project = db.projects.find(p => p.id === PRJ)!;
  useProjectStore.setState({ current: {
    id: PRJ, project, timeline: db.timelines[project.head!]!,
    media: project.media, changes: db.changes, notes: db.notes, renders: db.renders,
    tasks: db.tasks, taskEvents: db.taskEvents, versions: db.versions[PRJ]!,
  } });
  vi.spyOn(api, "updateProject").mockRejectedValue(new Error("Engine disconnected"));
  useUiStore.setState({ projectSettingsOpen: true });
  await mount(<ProjectSettingsDrawer onDeleted={vi.fn()} />);
  const name = el.querySelector<HTMLInputElement>("#ps-name")!;
  await act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "Renamed cut");
    name.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await selectOption(el.querySelector("#ps-fps")!, "24 fps");
  await act(async () => { el.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  // The store put the project's own name back. The form still holds the editor's.
  expect(useProjectStore.getState().current?.project.name).toBe(project.name);
  expect(el.querySelector<HTMLInputElement>("#ps-name")!.value).toBe("Renamed cut");
  expect(el.querySelector("#ps-fps")?.textContent).toContain("24 fps");
  expect(el.textContent).toContain("Engine disconnected");
  expect(useUiStore.getState().projectSettingsOpen).toBe(true);
});

it("keeps Project settings open until its save settles, so a failed save is said", async () => {
  const db = buildDb();
  const project = db.projects.find(p => p.id === PRJ)!;
  useProjectStore.setState({ current: {
    id: PRJ, project, timeline: db.timelines[project.head!]!,
    media: project.media, changes: db.changes, notes: db.notes, renders: db.renders,
    tasks: db.tasks, taskEvents: db.taskEvents, versions: db.versions[PRJ]!,
  } });
  let fail!: (error: Error) => void;
  vi.spyOn(api, "updateProject").mockReturnValue(new Promise((_, reject) => { fail = reject; }));
  useUiStore.setState({ projectSettingsOpen: true });
  await mount(<ProjectSettingsDrawer onDeleted={vi.fn()} />);
  const name = el.querySelector<HTMLInputElement>("#ps-name")!;
  await act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "Renamed cut");
    name.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { el.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  // While the save runs, the ×, Esc and Cancel leave the drawer where it is.
  const cancel = [...el.querySelectorAll("button")].find(b => b.textContent === "Cancel")!;
  await click(named("Close"));
  expect(useUiStore.getState().projectSettingsOpen).toBe(true);
  await act(async () => { el.querySelector("dialog")!.dispatchEvent(new Event("cancel", { cancelable: true })); });
  expect(useUiStore.getState().projectSettingsOpen).toBe(true);
  expect(cancel.disabled).toBe(true);
  await act(async () => fail(new Error("Engine disconnected")));
  expect(el.textContent).toContain("Engine disconnected");
  expect(el.querySelector<HTMLInputElement>("#ps-name")!.value).toBe("Renamed cut");
  expect(cancel.disabled).toBe(false);
});

function TrashHarness({ here, others = [] }: { here?: DeviceIdentity; others?: DeviceIdentity[] } = {}) {
  const [open, setOpen] = useState(false);
  const trash = useTrash({ others, active: open });
  return (
    <>
      {trash.items.length > 0 && (
        <button type="button" aria-label={`Trash (${trash.items.length})`} aria-pressed={open} onClick={() => setOpen(true)}>
          Trash {trash.items.length}
        </button>
      )}
      {open && (
        <TrashView
          items={trash.items}
          here={here}
          localSizes={trash.localSizes}
          measuring={trash.measuring}
          onEmpty={() => setOpen(false)}
          refresh={trash.refresh}
        />
      )}
    </>
  );
}

it("restores one project from Trash at a time and never says a project is gone in 0 days", async () => {
  const deletedAt = new Date(Date.now() - 31 * 86_400_000).toISOString();
  const trashed = [
    { id: "prj_a", name: "Interview", deletedAt, purgeAt: new Date(Date.now() - 3_600_000).toISOString() },
    { id: "prj_b", name: "Launch film", deletedAt, purgeAt: new Date(Date.now() + 2 * 86_400_000).toISOString() },
  ];
  vi.spyOn(api, "trash").mockResolvedValue({ projects: trashed } as Awaited<ReturnType<typeof api.trash>>);
  vi.spyOn(desktop, "measureProjectStorage").mockResolvedValue({});
  vi.spyOn(api, "restoreProject").mockReturnValue(new Promise(() => {}));
  await mount(<TrashHarness />);
  await click(el.querySelector<HTMLButtonElement>('button[aria-label="Trash (2)"]')!);
  const listText = el.querySelector(".library-trash-list")!.textContent ?? "";
  expect(listText).toContain("deleted for good today");
  expect(listText).toContain("deleted for good in 2 days");
  expect(listText).not.toContain("0 days");
  const restore = () => [...el.querySelectorAll<HTMLButtonElement>("button")].filter(b => b.textContent?.trim() === "Restore");
  await click(restore()[0]!);
  // The first restore is still under way: the second can't start and take its spinner away.
  expect(restore().map(b => b.disabled)).toEqual([true, true]);
  expect(restore()[0]!.querySelector('[role="status"]')).not.toBeNull();
  expect(restore()[1]!.querySelector('[role="status"]')).toBeNull();
});

it("lists every project moved to Trash in a batch, whatever order the Trash reads come back in", async () => {
  const deletedAt = new Date(Date.now() - 60_000).toISOString();
  const purgeAt = new Date(Date.now() + 30 * 86_400_000).toISOString();
  const names = ["Interview", "Launch film", "B-roll", "Podcast", "Teaser", "Recap"];
  const trashedAfter = (n: number) => names.slice(0, n).map((name, i) => ({ id: `prj_${i}`, name, deletedAt, purgeAt }));
  const reads: Array<() => void> = [];
  vi.spyOn(api, "trash").mockImplementation(() => {
    // Each read answers with what was in Trash when it was asked.
    const answer = { projects: trashedAfter(names.length - useProjectStore.getState().list.length) };
    return new Promise(resolve => reads.push(() => resolve(answer)));
  });
  vi.spyOn(desktop, "measureProjectStorage").mockResolvedValue({});
  const list = names.map((name, i) => ({ id: `prj_${i}`, name })) as unknown as ReturnType<typeof useProjectStore.getState>["list"];
  useProjectStore.setState({ list });
  await mount(<TrashHarness />);
  // The batch moves one project at a time, and the Trash is read again after each.
  for (let left = names.length - 1; left >= 0; left--) {
    await act(async () => useProjectStore.setState({ list: list.slice(names.length - left) }));
  }
  // The newest read answers first; the older ones, finished after it, must not take projects off the list.
  await act(async () => { for (const read of reads.reverse()) read(); });
  expect(el.querySelector(`button[aria-label="Trash (${names.length})"]`)).toBeTruthy();
});

it("lists the projects in every linked computer's Trash, and restores and empties each on its own computer", async () => {
  const deletedAt = new Date(Date.now() - 60_000).toISOString();
  const purgeAt = new Date(Date.now() + 30 * 86_400_000).toISOString();
  const studio = { id: "dev_studio", name: "Mac Studio" };
  const here = { id: "dev_here", name: "MacBook Pro" };
  const remote = clientForDevice(studio.id);
  let studioTrash = [{ id: "prj_s1", name: "Studio interview", deletedAt, purgeAt }, { id: "prj_s2", name: "Studio teaser", deletedAt, purgeAt }];
  vi.spyOn(api, "trash").mockResolvedValue({ projects: [{ id: "prj_h1", name: "Laptop recap", deletedAt, purgeAt }] });
  vi.spyOn(remote, "trash").mockImplementation(async () => ({ projects: studioTrash }));
  const restore = vi.spyOn(remote, "restoreProject").mockImplementation(async (id) => {
    studioTrash = studioTrash.filter(p => p.id !== id);
    return { project: {} } as Awaited<ReturnType<typeof remote.restoreProject>>;
  });
  const localRestore = vi.spyOn(api, "restoreProject");
  const remoteClean = vi.spyOn(remote, "cleanStorage").mockResolvedValue({ projects: 1 });
  const localClean = vi.spyOn(api, "cleanStorage").mockResolvedValue({ projects: 1 });
  vi.spyOn(api, "projects").mockResolvedValue({ projects: [] });
  useProjectStore.setState({ list: [] });
  await mount(<TrashHarness here={here} others={[studio]} />);

  const trashTab = () => el.querySelector<HTMLButtonElement>('button[aria-label^="Trash ("]');
  expect(trashTab()?.getAttribute("aria-label")).toBe("Trash (3)");
  await act(async () => trashTab()!.click());
  const trashPane = el.querySelector(".library-trash")!;
  expect(trashPane.textContent).toContain("Studio interview");
  expect(trashPane.textContent).toContain("Mac Studio");
  expect(trashPane.textContent).toContain("MacBook Pro");

  const row = [...trashPane.querySelectorAll("li")].find(li => li.textContent?.includes("Studio interview"))!;
  await act(async () => [...row.querySelectorAll("button")].find(b => b.textContent?.includes("Restore"))!.click());
  expect(restore).toHaveBeenCalledWith("prj_s1");
  expect(localRestore).not.toHaveBeenCalled();
  expect(trashTab()?.getAttribute("aria-label")).toBe("Trash (2)");

  await act(async () => [...el.querySelectorAll("button")].find(b => b.textContent?.trim() === "Empty Trash")!.click());
  await act(async () => [...el.querySelectorAll("button")].find(b => b.textContent?.includes("Delete permanently"))!.click());
  expect(remoteClean).toHaveBeenCalledWith({ kind: "trash", projects: [{ id: "prj_s2", deletedAt }] });
  expect(localClean).toHaveBeenCalledWith({ kind: "trash", projects: [{ id: "prj_h1", deletedAt }] });
});

it("shows each trashed project's computer, dates, and space to be freed across linked computers in Empty Trash", async () => {
  const todayNoon = new Date();
  todayNoon.setHours(12, 0, 0, 0);
  const trashedToday = todayNoon.toISOString();
  const editedEarlier = new Date(todayNoon.getTime() - 5 * 86_400_000).toISOString();
  const purgeAt = new Date(todayNoon.getTime() + 30 * 86_400_000).toISOString();
  const studio = { id: "dev_studio", name: "Mac Studio", kind: "mac-studio" as const };
  const here = { id: "dev_here", name: "MacBook Pro", kind: "laptop" as const };
  const remote = clientForDevice(studio.id);

  vi.spyOn(api, "trash").mockResolvedValue({
    projects: [
      { id: "prj_h1", name: "Laptop recap", updatedAt: editedEarlier, deletedAt: trashedToday, purgeAt },
      { id: "prj_h2", name: "Same day test", updatedAt: trashedToday, deletedAt: trashedToday, purgeAt },
    ],
  });
  const remoteTrash = vi.spyOn(remote, "trash").mockImplementation(async (opts) => ({
    projects: [
      {
        id: "prj_s1",
        name: "Studio interview",
        updatedAt: editedEarlier,
        deletedAt: trashedToday,
        purgeAt,
        ...(opts?.sizes && { bytes: 2 * 1024 ** 3, estimated: true }),
      },
    ],
  }));
  vi.spyOn(desktop, "measureProjectStorage").mockResolvedValue({
    prj_h1: { bytes: 1024 ** 3, files: 4, estimated: false },
    prj_h2: { bytes: 512 * 1024 ** 2, files: 2, estimated: false },
  });

  await mount(<TrashHarness here={here} others={[studio]} />);
  expect(remoteTrash).toHaveBeenCalledWith();
  await click(el.querySelector<HTMLButtonElement>('button[aria-label="Trash (3)"]')!);
  expect(remoteTrash).toHaveBeenCalledWith({ sizes: true });

  await click([...el.querySelectorAll("button")].find(b => b.textContent?.trim() === "Empty Trash")!);
  const dialog = el.querySelector("dialog[open]")!;
  expect(dialog.querySelector("h2")?.textContent).toBe("Empty Trash?");
  // Summary shows total space across both computers plus each computer's breakdown.
  expect(dialog.querySelector(".empty-trash-summary-value")?.textContent).toBe("≈ 3.50 GB");
  const chips = [...dialog.querySelectorAll(".empty-trash-computer-chip")].map(c => c.textContent ?? "");
  expect(chips).toHaveLength(2);
  expect(chips.some(c => c.includes("MacBook Pro") && c.includes("1.50 GB"))).toBe(true);
  expect(chips.some(c => c.includes("Mac Studio") && c.includes("≈ 2.00 GB"))).toBe(true);
  // Each project sits on its own row with computer, dates (Edited omitted when same day), and size.
  const rows = [...dialog.querySelectorAll(".empty-trash-row")];
  expect(rows).toHaveLength(3);
  const byName = (name: string) => rows.find(r => r.querySelector(".empty-trash-name")?.textContent === name)!;
  expect(byName("Studio interview").textContent).toContain("Mac Studio");
  expect(byName("Studio interview").textContent).toContain("Edited ");
  expect(byName("Studio interview").textContent).toContain("Trashed today");
  expect(byName("Studio interview").querySelector(".empty-trash-size")?.textContent).toBe("≈ 2.00 GB");

  expect(byName("Laptop recap").textContent).toContain("MacBook Pro");
  expect(byName("Laptop recap").textContent).toContain("Edited ");
  expect(byName("Laptop recap").textContent).toContain("Trashed today");
  expect(byName("Laptop recap").querySelector(".empty-trash-size")?.textContent).toBe("1.00 GB");

  expect(byName("Same day test").textContent).toContain("MacBook Pro");
  expect(byName("Same day test").textContent).not.toContain("Edited ");
  expect(byName("Same day test").textContent).toContain("Trashed today");
  expect(byName("Same day test").querySelector(".empty-trash-size")?.textContent).toBe("512.0 MB");
});

it("shows a partial space total honestly when an older linked computer omits trash sizes", async () => {
  const trashedToday = new Date().toISOString();
  const purgeAt = new Date(Date.now() + 30 * 86_400_000).toISOString();
  const studio = { id: "dev_old_studio", name: "Older Studio" };
  const here = { id: "dev_here", name: "MacBook Pro" };
  const remote = clientForDevice(studio.id);

  vi.spyOn(api, "trash").mockResolvedValue({
    projects: [{ id: "prj_h1", name: "Local cut", deletedAt: trashedToday, purgeAt }],
  });
  vi.spyOn(remote, "trash").mockResolvedValue({
    projects: [{ id: "prj_s1", name: "Remote cut", deletedAt: trashedToday, purgeAt }],
  });
  vi.spyOn(desktop, "measureProjectStorage").mockResolvedValue({
    prj_h1: { bytes: 2 * 1024 ** 3, files: 3, estimated: false },
  });

  await mount(<TrashHarness here={here} others={[studio]} />);
  await click(el.querySelector<HTMLButtonElement>('button[aria-label="Trash (2)"]')!);
  await click([...el.querySelectorAll("button")].find(b => b.textContent?.trim() === "Empty Trash")!);
  const dialog = el.querySelector("dialog[open]")!;
  expect(dialog.querySelector(".empty-trash-summary-value")?.textContent).toBe("At least 2.00 GB");
  const rows = [...dialog.querySelectorAll(".empty-trash-row")];
  const remoteRow = rows.find(r => r.textContent?.includes("Remote cut"))!;
  expect(remoteRow.querySelector(".empty-trash-size")?.textContent).toBe("—");
});

it("warns about active jobs in Empty Trash and lets the user delete anyway with force", async () => {
  const deletedAt = new Date().toISOString();
  const purgeAt = new Date(Date.now() + 30 * 86_400_000).toISOString();
  let remaining = [{ id: "prj_busy", name: "Reimann2222", deletedAt, purgeAt, busy: true }];
  vi.spyOn(api, "trash").mockImplementation(async () => ({ projects: remaining }));
  vi.spyOn(desktop, "measureProjectStorage").mockResolvedValue({
    prj_busy: { bytes: 24 * 1024 * 1024, files: 1, estimated: false },
  });
  const clean = vi.spyOn(api, "cleanStorage").mockImplementation(async () => {
    remaining = [];
    return { projects: 1 };
  });

  await mount(<TrashHarness />);
  await click(el.querySelector<HTMLButtonElement>('button[aria-label="Trash (1)"]')!);
  const trashPane = el.querySelector(".library-trash")!;
  expect(trashPane.textContent).toContain("Active jobs");

  await click([...trashPane.querySelectorAll("button")].find(b => b.textContent?.trim() === "Empty Trash")!);
  const confirmDialog = el.querySelector("dialog[open]")!;
  expect(confirmDialog.textContent).toContain("Active jobs are still running on this project. Deleting now will stop them.");
  expect(confirmDialog.querySelector(".empty-trash-busy")?.textContent).toBe("Active jobs");

  const deleteAnyway = [...confirmDialog.querySelectorAll("button")].find(b => b.textContent?.trim() === "Delete anyway")!;
  expect(deleteAnyway).toBeTruthy();
  await click(deleteAnyway);
  expect(clean).toHaveBeenCalledWith({
    kind: "trash",
    projects: [{ id: "prj_busy", deletedAt }],
    force: true,
  });
});

it("falls back to the active-jobs warning if a job starts mid-flight and shows an error if force still fails", async () => {
  const deletedAt = new Date().toISOString();
  const purgeAt = new Date(Date.now() + 30 * 86_400_000).toISOString();
  let remaining = [{ id: "prj_race", name: "Race project", deletedAt, purgeAt, busy: false }];
  vi.spyOn(api, "trash").mockImplementation(async () => ({ projects: remaining }));
  vi.spyOn(desktop, "measureProjectStorage").mockResolvedValue({
    prj_race: { bytes: 1024 * 1024, files: 1, estimated: false },
  });
  const busyError = new ScarletApiError(409, "storage_busy", "Scarlet is working. Try again after the current jobs finish.");
  const clean = vi.spyOn(api, "cleanStorage")
    .mockRejectedValueOnce(busyError)
    .mockImplementationOnce(async () => {
      remaining = [];
      return { projects: 1 };
    });

  await mount(<TrashHarness />);
  await click(el.querySelector<HTMLButtonElement>('button[aria-label="Trash (1)"]')!);
  await click([...el.querySelectorAll("button")].find(b => b.textContent?.trim() === "Empty Trash")!);

  const dialog = () => el.querySelector("dialog[open]")!;
  expect(dialog().textContent).not.toContain("Active jobs are still running");
  await click([...dialog().querySelectorAll("button")].find(b => b.textContent?.trim() === "Delete permanently")!);

  // First click hit storage_busy: dialog stays open, shows warning instead of red error, and offers Delete anyway.
  expect(clean).toHaveBeenNthCalledWith(1, { kind: "trash", projects: [{ id: "prj_race", deletedAt }] });
  expect(dialog().querySelector('[role="alert"]')).toBeNull();
  expect(dialog().textContent).toContain("Active jobs are still running on this project. Deleting now will stop them.");

  await click([...dialog().querySelectorAll("button")].find(b => b.textContent?.trim() === "Delete anyway")!);
  expect(clean).toHaveBeenNthCalledWith(2, { kind: "trash", projects: [{ id: "prj_race", deletedAt }], force: true });
  expect(el.querySelector("dialog[open]")).toBeNull();
});
