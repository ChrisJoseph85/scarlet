// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api, clientForDevice } from "../lib/client";
import { clearDeviceCache } from "../lib/linkedDevices";
import { buildDb, PRJ } from "../lib/mock/fixtures";
import { useLibraryTrash } from "../stores/libraryTrash";
import { useProjectStore } from "../stores/project";
import { useTrashUndo } from "../components/shell/TrashUndo";
import { ProjectsPage } from "./ProjectsPage";

// Exercise the library's real linked-computer and transfer polls without starting a desktop engine.
vi.mock("../lib/client", async original => ({ ...await original<typeof import("../lib/client")>(), IS_DESKTOP: true }));

const here = { id: "laptop", name: "Laptop" };
const studio = { id: "studio", name: "Studio", online: true };
const db = buildDb();
const local = { ...db.summaries[PRJ]!, name: "Local cut", poster: null };
const remote = { ...local, name: "Studio cut" };
const job = { projectId: PRJ, state: "sending", file: 1, files: 1, sent: 20, total: 50 };
const previous = useProjectStore.getState();
const el = document.createElement("div");
let root: ReturnType<typeof createRoot>;
let trashed = false;
let stopped = false;
let holdCatalog: Promise<void> | undefined;
const row = (name: string) => el.querySelector(`[aria-label="Select ${name}"]`)?.closest(".project-entry");
const tap = (node: Element | undefined | null) => act(async () => { (node as HTMLElement).click(); });
const button = (text: string) => [...el.querySelectorAll("button")].find(b => b.textContent?.trim() === text);

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  trashed = false;
  stopped = false;
  holdCatalog = undefined;
  vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings });
  vi.spyOn(api, "projects").mockResolvedValue({ projects: [local] });
  vi.spyOn(api, "trash").mockResolvedValue({ projects: [] });
  vi.spyOn(clientForDevice(studio.id), "trash").mockResolvedValue({ projects: [] });
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const path = new URL(input).pathname;
    if (path === "/api/devices") return Response.json({ state: "on", device: here, peers: [studio] });
    if (path === "/api/devices/projects") {
      const projects = trashed ? [] : [remote];
      await holdCatalog;
      return Response.json({ devices: [{ ...studio, projects }] });
    }
    if (path === "/api/devices/sends") return Response.json({ sends: [
      { ...job, id: "in", source: studio.id, destination: here.id, name: "studio.mov" },
      ...(stopped ? [] : [{ ...job, id: "out", destination: studio.id, name: "laptop.mov" }]),
    ] });
    if (path.startsWith("/api/devices/moves/")) return Response.json({ moves: [] });
    return Response.json({}, { status: 404 });
  }));
  useProjectStore.setState({ list: [local], listStatus: "ready", current: null });
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root.render(<MemoryRouter><ProjectsPage /></MemoryRouter>));
});

afterEach(async () => {
  await act(() => root.unmount());
  el.remove();
  useProjectStore.setState(previous, true);
  useTrashUndo.setState({ last: null });
  useLibraryTrash.setState({ moves: new Map() });
  clearDeviceCache();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("replaces sending progress immediately and removes the confirmed project before the next catalog arrives", async () => {
  expect(row("Studio cut")?.textContent).toContain("Sending laptop.mov");
  let confirm!: () => void;
  const peer = clientForDevice(studio.id);
  const remove = vi.spyOn(peer, "deleteProject").mockImplementation(() => new Promise(resolve => {
    confirm = () => { trashed = true; stopped = true; resolve({}); };
  }));
  const restore = vi.spyOn(peer, "restoreProject").mockImplementation(async () => {
    trashed = false;
    return { project: db.projects.find(p => p.id === PRJ)! };
  });
  await tap(el.querySelector('[aria-label="Actions for Studio cut"]'));
  await tap(button("Move to Trash"));
  expect(remove).toHaveBeenCalledExactlyOnceWith(PRJ);
  expect(row("Studio cut")?.querySelector('[role="status"]')?.textContent).toBe("Moving to Trash…");
  expect(row("Studio cut")?.querySelector("progress, button, a")).toBeNull();
  expect(row("Studio cut")?.querySelector("input")?.disabled).toBe(true);
  expect(row("Local cut")?.textContent).toContain("Receiving studio.mov");
  expect(button("Undo")).toBeUndefined();

  let release!: () => void;
  holdCatalog = new Promise(resolve => { release = resolve; });
  // This poll contains the old project and may return after the successful move.
  await act(async () => { window.dispatchEvent(new Event("scarlet:device-change")); });
  expect(row("Studio cut")?.textContent).toContain("Moving to Trash…");
  await act(async () => confirm());
  expect(row("Studio cut")).toBeFalsy();
  expect(row("Local cut")?.textContent).toContain("Receiving studio.mov");
  expect(el.querySelector(".trash-undo-note")?.textContent).toContain("“Studio cut” moved to Trash");
  await act(async () => release());
  expect(row("Studio cut")).toBeFalsy();
  await tap(button("Undo"));
  expect(restore).toHaveBeenCalledExactlyOnceWith(PRJ);
  expect(row("Studio cut")).toBeTruthy();
  expect(row("Studio cut")?.querySelector("progress")).toBeNull();
  expect(row("Local cut")?.textContent).toContain("Receiving studio.mov");
});

it("returns the transfer controls and shows the failure if a selected project cannot be trashed", async () => {
  let refuse!: () => void;
  vi.spyOn(clientForDevice(studio.id), "deleteProject").mockImplementation(() => new Promise((_, reject) => {
    refuse = () => reject(new Error("Studio is offline"));
  }));
  await tap(el.querySelector('[aria-label="Grid view"]'));
  await tap(row("Studio cut")?.querySelector("input"));
  await tap(button("Move to Trash"));
  expect(row("Studio cut")?.textContent).toContain("Moving to Trash…");
  expect(row("Studio cut")?.textContent).not.toContain("Sending");
  await act(async () => refuse());
  expect(row("Studio cut")?.closest(".project-card")?.querySelector('[role="alert"]')?.textContent).toContain("Studio is offline");
  expect(row("Studio cut")?.textContent).toContain("Sending laptop.mov");
  expect(row("Studio cut")?.querySelector("input")?.checked).toBe(true);
  expect(button("Undo")).toBeUndefined();
});
