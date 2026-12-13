// @vitest-environment happy-dom
import type { FileSend, LinkedDevicesView } from "@scarlet/shared";
import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildDb, PRJ } from "../../lib/mock/fixtures";

const state = vi.hoisted(() => ({ reply: null as LinkedDevicesView | null, calls: [] as (string | undefined)[] }));
vi.mock("../../lib/linkedDevices", () => ({
  deviceCall: vi.fn(),
  cachedComputer: () => studio,
  changeFileSend: vi.fn(),
  reconnectDevice: vi.fn(async (id?: string) => { state.calls.push(id); return state.reply; }),
}));
const { ProjectCard } = await import("./ProjectCard");

const studio = { id: "22222222-2222-4222-8222-222222222222", name: "Mac Studio" };
const here = { id: "11111111-1111-4111-8111-111111111111", name: "MacBook Pro" };
let el: HTMLDivElement;
let root: Root;
const button = (text: string) => [...el.querySelectorAll("button")].find(b => b.textContent?.trim() === text);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.calls = []; state.reply = null;
  el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
});
afterEach(async () => {
  await act(async () => root.unmount());
  el.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("keeps transfers in the project row with controls separate from opening or selecting it", async () => {
  const project = { ...buildDb().summaries[PRJ]!, poster: null, device: studio };
  const send: FileSend = { id: "s1", projectId: PRJ, destination: studio.id, state: "sending", name: "a.mp4", file: 1, files: 4, sent: 1, total: 100 };
  const onSelect = vi.fn();
  const show = (sends: FileSend[], selecting = false) => act(async () => root.render(<MemoryRouter>
    <ProjectCard p={project} here={here} notice="" selected={false} selecting={selecting} onSelect={onSelect} sends={sends} />
  </MemoryRouter>));

  await show([send]);
  expect(el.querySelector(".project-entry > .project-sends progress")).not.toBeNull();
  expect(button("Pause")!.closest(".project-link")).toBeNull();
  await show([send, { ...send, id: "s2", state: "paused", name: "b.mp4" }], true);
  expect(el.querySelectorAll(".project-entry > .project-sends progress")).toHaveLength(2);
  await act(async () => button("Resume")!.click());
  expect(onSelect).not.toHaveBeenCalled();
  await show([]);
  expect(el.querySelector(".project-sends")).toBeNull();
});

it.each(["local", "remote"] as const)("offers moves involving this computer for a %s project", async source => {
  const mini = { id: "33333333-3333-4333-8333-333333333333", name: "Mac mini" };
  const project = { ...buildDb().summaries[PRJ]!, poster: null, device: source === "remote" ? studio : undefined };
  await act(async () => root.render(<MemoryRouter>
    <ProjectCard p={project} here={here} homes={[here, studio, mini]} notice="" selected={false} selecting={false} onSelect={() => {}} />
  </MemoryRouter>));
  await act(async () => el.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')!.click());
  const menu = el.querySelector('[role="menu"]')!;
  expect(menu.querySelector(".project-menu-heading")?.textContent).toBe("Move to");
  expect(menu.querySelectorAll('[role="separator"]')).toHaveLength(2);
  const moveRows = [...menu.querySelectorAll<HTMLElement>(".project-menu-move")];
  expect(moveRows.map(row => ({
    label: row.getAttribute("aria-label"),
    text: row.querySelector(".project-menu-move-name")?.textContent,
    connected: !!row.querySelector(".computer-connected"),
  }))).toEqual(source === "remote"
    ? [{ label: "Move to MacBook Pro", text: "MacBook Pro", connected: false }]
    : [
      { label: "Move to Mac Studio", text: "Mac Studio", connected: true },
      { label: "Move to Mac mini", text: "Mac mini", connected: true },
    ]);
  const items = [...menu.querySelectorAll('[role="menuitem"]')].map(row => row.textContent?.trim());
  expect(items.at(-1)).toBe("Move to Trash");
});

it("separates Move to Trash and omits the Move to section when no linked computers are available", async () => {
  const project = { ...buildDb().summaries[PRJ]!, poster: null };
  await act(async () => root.render(<MemoryRouter>
    <ProjectCard p={project} here={here} homes={[here]} notice="" selected={false} selecting={false} onSelect={() => {}} />
  </MemoryRouter>));
  await act(async () => el.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')!.click());
  const menu = el.querySelector('[role="menu"]')!;
  expect(menu.querySelector(".project-menu-heading")).toBeNull();
  expect(menu.querySelectorAll('[role="separator"]')).toHaveLength(1);
  expect([...menu.querySelectorAll('[role="menuitem"]')].map(row => row.textContent?.trim()))
    .toEqual(["Rename", "Archive", "Move to Trash"]);
});

it("keeps a project on an offline computer listed, dimmed, with Reconnect instead of disappearing", async () => {
  const project = { ...buildDb().summaries[PRJ]!, poster: null, pendingChanges: 2, device: studio, offline: true };
  const refresh = vi.fn();
  const show = (offline: boolean) => act(async () => root.render(<MemoryRouter>
    <ProjectCard p={{ ...project, offline }} here={here} homes={[here]} refresh={refresh} notice="" selected={false} selecting={false} onSelect={() => {}} />
  </MemoryRouter>));
  await show(true);
  expect(el.textContent).toContain(project.name);
  expect(el.textContent).toContain("Mac Studio · Offline");
  expect(el.querySelector(".device-offline")).not.toBeNull();
  // It can't be opened while its computer is away, and its review count gives way to Reconnect.
  expect(el.querySelector("a.project-link")).toBeNull();
  expect(el.textContent).not.toContain("2 to review");
  const reconnect = button("Reconnect")!;
  expect(reconnect.getAttribute("aria-label")).toBe("Reconnect to Mac Studio");
  state.reply = { state: "on", device: here, peers: [{ ...studio, online: false }] };
  await act(async () => reconnect.click());
  expect(state.calls).toEqual([studio.id]);
  expect(el.textContent).toContain("Still offline");
  expect(refresh).not.toHaveBeenCalled();
  state.reply = { state: "on", device: here, peers: [{ ...studio, online: true }] };
  await act(async () => button("Reconnect")!.click());
  expect(refresh).toHaveBeenCalledOnce();
  // Back online: it opens again, with its review count and no Reconnect.
  await show(false);
  expect(button("Reconnect")).toBeUndefined();
  expect(el.querySelector("a.project-link")).not.toBeNull();
  expect(el.textContent).toContain("2 to review");
});

it("keeps the Offline notice and Reconnect status unclipped for long computer names", async () => {
  const longStudio = { id: studio.id, name: "Matthew’s Office Mac Studio Ultra" };
  const project = { ...buildDb().summaries[PRJ]!, poster: null, pendingChanges: 0, device: longStudio, offline: true };
  await act(async () => root.render(<MemoryRouter>
    <ProjectCard p={project} here={here} homes={[here]} refresh={vi.fn()} notice="" selected={false} selecting={false} onSelect={() => {}} />
  </MemoryRouter>));

  const pill = el.querySelector<HTMLElement>(".device-pill")!;
  expect(pill.title).toBe("Matthew’s Office Mac Studio Ultra · Offline");
  expect(pill.querySelector(".computer-connected")).toBeNull();
  expect(pill.querySelector(".device-pill-name")?.textContent).toBe("Matthew’s Office Mac Studio Ultra");
  expect(pill.querySelector(".device-pill-status")?.textContent).toBe(" · Offline");

  const indexCss = readFileSync(`${import.meta.dirname}/../../index.css`, "utf8");
  const studioCss = readFileSync(`${import.meta.dirname}/../../studio.css`, "utf8");
  expect(indexCss).not.toMatch(/\.device-pill\s*\{[^}]*max-width:\s*145px/);
  expect(indexCss).toMatch(/\.device-pill\s*\{[^}]*max-width:\s*100%/);
  expect(indexCss).toMatch(/\.device-pill-status\s*\{[^}]*flex:\s*none/);
  expect(indexCss).toMatch(/\.project-review\s+\.reconnect\s*\{[^}]*flex-wrap:\s*wrap/);
  expect(indexCss).toMatch(/\.project-review\s+\.reconnect-note\s*\{[^}]*white-space:\s*normal/);
  expect(studioCss).toMatch(/\.project-review\s*\{[^}]*min-width:\s*0/);
  expect(studioCss).toMatch(/\.grid\s+\.project-link\s*\{[^}]*minmax\(0,\s*1fr\)\s+auto/);
});

it("shows Reconnecting… instead of Offline or Reconnect while connecting to another computer", async () => {
  const project = { ...buildDb().summaries[PRJ]!, poster: null, pendingChanges: 2, device: studio, offline: false, reconnecting: true };
  await act(async () => root.render(<MemoryRouter>
    <ProjectCard p={project} here={here} homes={[here]} refresh={() => {}} notice="" selected={false} selecting={false} onSelect={() => {}} />
  </MemoryRouter>));
  expect(el.querySelector(".computer-connected")).toBeNull();
  expect(el.textContent).toContain("Mac Studio · Reconnecting…");
  expect(el.textContent).toContain("Reconnecting…");
  expect(el.textContent).not.toContain("Offline");
  expect(button("Reconnect")).toBeUndefined();
  expect(el.querySelector(".device-reconnecting-card")).not.toBeNull();
  expect(el.querySelector(".device-offline")).toBeNull();
  expect(el.querySelector("a.project-link")).toBeNull();

  // Once connected, it becomes clickable again with its review badge.
  await act(async () => root.render(<MemoryRouter>
    <ProjectCard p={{ ...project, reconnecting: false }} here={here} homes={[here, studio]} refresh={() => {}} notice="" selected={false} selecting={false} onSelect={() => {}} />
  </MemoryRouter>));
  expect(el.textContent).not.toContain("Reconnecting…");
  expect(el.querySelector("a.project-link")).not.toBeNull();
  expect(el.textContent).toContain("2 to review");
});

it("keeps six slow project posters from blocking Stop, and aborts reads when the library closes", async () => {
  const signals: AbortSignal[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation((_, init) => { signals.push(init!.signal!); return new Promise(() => {}); });
  const project = buildDb().summaries[PRJ]!;
  await act(async () => root.render(<MemoryRouter>{Array.from({ length: 6 }, (_, i) =>
    <ProjectCard key={i} p={{ ...project, id: "p" + i, poster: { mediaId: "m" + i, time: 1 } }}
      here={here} notice="" selected={false} selecting={false} onSelect={() => {}} />)}</MemoryRouter>));
  expect(el.querySelectorAll(".project-still img")).toHaveLength(6);
  expect(signals).toHaveLength(2);
  await act(async () => root.render(null));
  expect(signals.every(signal => signal.aborted)).toBe(true);
});

it("shows a local thumbnail while transferring a project with no remote poster yet, falls back across items, and switches once the remote poster arrives", async () => {
  const reads = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("image"));
  const base = { ...buildDb().summaries[PRJ]!, mediaCount: 0, poster: null as { mediaId: string; time: number } | null, device: studio };
  const send: FileSend = {
    id: "send_1", projectId: PRJ, destination: studio.id, state: "sending", name: "voice.wav", file: 1, files: 3, sent: 10, total: 100,
    items: [
      { name: "voice.wav", size: 10, sent: 10, state: "sending" },
      { name: "2026-12-03 10-20-31.mp4", size: 50, sent: 0, state: "queued" },
      { name: "cover.png", size: 40, sent: 0, state: "queued" },
    ],
  };
  const show = (p = base, sends: FileSend[] = [send]) => act(async () => root.render(<MemoryRouter>
    <ProjectCard p={p} here={here} notice="" selected={false} selecting={false} onSelect={() => {}} sends={sends} />
  </MemoryRouter>));

  await show();
  // Skips audio item 0 and picks video item 1 first.
  const img = el.querySelector<HTMLImageElement>(".project-still img")!;
  expect(img).not.toBeNull();
  expect(img.src).toMatch(/^blob:/);
  expect(reads.mock.calls.at(-1)?.[0]).toContain("/api/devices/sends/send_1/items/1/frame");

  // If the first visual item fails to decode, advances to the next candidate (still item 2).
  await act(async () => { img.dispatchEvent(new Event("error")); });
  const nextImg = el.querySelector<HTMLImageElement>(".project-still img")!;
  expect(nextImg.src).toMatch(/^blob:/);
  expect(reads.mock.calls.at(-1)?.[0]).toContain("/api/devices/sends/send_1/items/2/frame");

  // If every candidate fails, falls back cleanly to the film placeholder.
  await act(async () => { nextImg.dispatchEvent(new Event("error")); });
  expect(el.querySelector(".project-still img")).toBeNull();
  expect(el.querySelector(".project-placeholder")).not.toBeNull();

  // Once the remote project gets a real poster, switches seamlessly to the project's poster.
  await show({ ...base, mediaCount: 1, poster: { mediaId: "med_arrived", time: 2 } }, [send]);
  const remoteImg = el.querySelector<HTMLImageElement>(".project-still img")!;
  expect(remoteImg.src).toMatch(/^blob:/);
  expect(reads.mock.calls.at(-1)?.[0]).toContain("/media/med_arrived/frame");
});

it("keeps the placeholder when a transfer contains only audio files or links", async () => {
  const project = { ...buildDb().summaries[PRJ]!, mediaCount: 0, poster: null, device: studio };
  const send: FileSend = {
    id: "send_audio", projectId: PRJ, destination: studio.id, state: "sending", name: "voice.wav", file: 1, files: 2, sent: 10, total: 100,
    items: [
      { name: "voice.wav", size: 50, sent: 10, state: "sending" },
      { name: "https://example.com/clip.mp4", size: 0, sent: 0, state: "queued" },
    ],
  };
  await act(async () => root.render(<MemoryRouter>
    <ProjectCard p={project} here={here} notice="" selected={false} selecting={false} onSelect={() => {}} sends={[send]} />
  </MemoryRouter>));
  expect(el.querySelector(".project-still img")).toBeNull();
  expect(el.querySelector(".project-placeholder")).not.toBeNull();
});

it("shows checking and reused file status while moving a project to another computer", async () => {
  const project = { ...buildDb().summaries[PRJ]!, poster: null };
  await act(async () => root.render(<MemoryRouter>
    <ProjectCard
      p={project} here={here} homes={[here, studio]} notice="" selected={false} selecting={false} onSelect={() => {}}
      move={{ id: "m1", projectId: PRJ, destination: studio.id, source: here.id, state: "copying", phase: "checking", copied: 0, total: 100 }}
    />
  </MemoryRouter>));
  expect(el.querySelector(".project-move-text")!.textContent).toBe("Moving to Mac Studio · Checking existing files…");

  await act(async () => root.render(<MemoryRouter>
    <ProjectCard
      p={project} here={here} homes={[here, studio]} notice="" selected={false} selecting={false} onSelect={() => {}}
      move={{ id: "m1", projectId: PRJ, destination: studio.id, source: here.id, state: "copying", phase: "copying", copied: 80, total: 100, reusedFiles: 2, reusedBytes: 80 }}
    />
  </MemoryRouter>));
  expect(el.querySelector(".project-move-text")!.textContent).toBe("Moving to Mac Studio · 80% · 2 files already there");
});

it("keeps Format and Size cells out of the way during active transfers and aligned in grid view", () => {
  const studioCss = readFileSync(`${import.meta.dirname}/../../studio.css`, "utf8");
  expect(studioCss).toMatch(/\.list\s+\.project-entry:has\(>\s*\.project-sends\)\s+:is\(\.project-format,\s*\.project-size\)\s*\{\s*display:\s*none;\s*\}/);
  expect(studioCss).toMatch(/\.grid\s+\.project-format\s*\{[^}]*grid-row:\s*3/);
  expect(studioCss).toMatch(/\.grid\s+\.project-size\s*\{[^}]*grid-row:\s*3/);
});
