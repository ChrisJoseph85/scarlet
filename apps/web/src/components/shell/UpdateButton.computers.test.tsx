// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ComputerUpdate } from "@scarlet/shared";
import { desktop, type UpdateStatus } from "../../lib/desktop";
import { enableUpdateStatus } from "../../lib/updateStatus";
import { UpdateButton, UpdateShortcut, useUpdateMenu } from "./UpdateButton";
import { UpdateSettings } from "./UpdateSettings";

const requests: { ids: string[]; offers: unknown[] }[] = [];
let disconnect = false;
const checked = vi.fn();
let listed: ComputerUpdate[] = [];
let localDevice: { name: string; kind?: "laptop" | "desktop" | "mac-studio" } = { name: "MacBook Pro", kind: "laptop" };
let updatesLocalDevice: { id: string; name: string; kind?: "laptop" | "desktop" | "mac-studio" } | undefined;
const rememberedLocal = vi.fn((d: { name: string; kind?: "laptop" | "desktop" | "mac-studio" }) => { localDevice = d; });
vi.mock("../../lib/linkedDevices", () => ({
  devicesAvailable: true,
  cachedComputer: () => localDevice,
  useLocalComputer: () => localDevice,
  rememberLocalComputer: (d?: { name: string; kind?: "laptop" | "desktop" | "mac-studio" }) => { if (d) rememberedLocal(d); },
  deviceCall: async (path: string, method?: string, body?: typeof requests[number]) => {
    if (path === "/updates/check") {
      expect(method).toBe("POST");
      checked();
    }
    if (path === "/updates/restart") {
      expect(method).toBe("POST");
      requests.push(body!);
      if (disconnect) return { computers: [], failures: [{ name: "Mac Studio", error: "Connection lost." }] };
      listed = listed.map(c => body!.ids.includes(c.id) ? { ...c, restarting: true } : c);
    }
    return { ...(updatesLocalDevice && { device: updatesLocalDevice }), computers: listed };
  },
}));

const studio: ComputerUpdate = { id: "11111111-1111-4111-8111-111111111111", name: "Mac Studio", kind: "mac-studio", version: "1.4.0", ready: "1.5.0", release: true };
const mini: ComputerUpdate = { id: "22222222-2222-4222-8222-222222222222", name: "Mac mini", kind: "mac-mini", version: "1.3.0", ready: "1.4.9", release: true };
const blocked = { ...mini, blocked: "Restart Scarlet on that computer to update it." };
const offer = ({ id, ready, release }: ComputerUpdate) => ({ id, ready, release });
let root: Root, container: HTMLDivElement;
const status = vi.fn<() => Promise<UpdateStatus>>();
const page = () => container.querySelector<HTMLElement>(".computer-updates")!;
const trigger = () => container.querySelector<HTMLButtonElement>('button.update-trigger')!;
const press = (button: HTMLButtonElement) => act(async () => { button.click(); await vi.advanceTimersByTimeAsync(0); });
const named = (name: string) => page().querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!;
const group = () => page().querySelector<HTMLButtonElement>(".computer-update-actions .btn-primary")!;
const menuAll = () => [...document.querySelectorAll<HTMLButtonElement>('[role="menu"] button')]
  .find(button => button.textContent === "Update all")!;
const refresh = () => act(async () => {
  window.dispatchEvent(new Event("scarlet:device-change"));
  await vi.advanceTimersByTimeAsync(5000);
});
async function open() {
  // Observe what the header reports alongside the controls on the Updates page.
  await act(async () => root.render(<MemoryRouter><UpdateButton /><UpdateSettings /></MemoryRouter>));
  await refresh();
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  requests.length = 0;
  checked.mockClear();
  rememberedLocal.mockClear();
  disconnect = false;
  listed = [studio];
  localDevice = { name: "MacBook Pro", kind: "laptop" };
  updatesLocalDevice = undefined;
  status.mockResolvedValue({ ready: null, building: null, source: "release" });
  vi.spyOn(desktop, "updateStatus").mockImplementation(status);
  vi.spyOn(desktop, "updateChangelog").mockResolvedValue("");
  vi.spyOn(desktop, "restartForUpdate").mockRejectedValue("Restart cancelled.");
  enableUpdateStatus("release");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("checks here and on linked computers, keeping Check all busy until each responds", async () => {
  listed = [{ ...studio, ready: undefined }];
  const check = vi.spyOn(desktop, "checkForRelease").mockResolvedValue(null);
  await open();
  const button = named("Check all computers for updates");
  expect(page().getAttribute("aria-label")).toBe("Scarlet updates");
  expect(container.querySelector(".computer-update-row button")).toBeNull();
  expect(button.textContent).toBe("Check all");
  expect(checked).not.toHaveBeenCalled();
  expect(check).not.toHaveBeenCalled();
  listed = [{ ...studio, ready: undefined, check: "checking" }, { ...mini, ready: undefined, unavailable: "offline" }];
  await press(button);
  expect(checked).toHaveBeenCalledTimes(1);
  expect(button.disabled).toBe(true);
  expect(container.textContent).toContain("Checking for updates…");
  expect(container.textContent).toContain("Offline");
  listed = [studio];
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  expect(button.disabled).toBe(false);
  expect(checked).toHaveBeenCalledTimes(1);
  expect(check).toHaveBeenCalledTimes(1);
  expect(container.textContent).toContain("Scarlet is up to date.");
  expect(named("Update Mac Studio")).not.toBeNull();
  expect(requests).toEqual([]);
  expect(desktop.restartForUpdate).not.toHaveBeenCalled();
});

it("refreshes stale linked computer status on entry without checking or installing", async () => {
  // Settings continues to watch for updates while switching sections.
  function Settings() {
    const updates = useUpdateMenu();
    const { hash } = useLocation();
    return hash === "#updates" ? <UpdateSettings /> : <UpdateShortcut updates={updates} />;
  }
  const check = vi.spyOn(desktop, "checkForRelease").mockResolvedValue(null);
  await act(async () => root.render(<MemoryRouter initialEntries={["/settings"]}><Settings /></MemoryRouter>));
  expect(trigger().textContent).toBe("Update Scarlet");
  await press(trigger());
  listed = [{ ...studio, ready: undefined, unavailable: "offline" }];
  await act(async () => document.querySelector<HTMLAnchorElement>('[role="menu"] a[href="/settings#updates"]')!.click());
  expect(page().textContent).toContain("Offline");
  expect(named("Update Mac Studio")).toBeNull();
  expect(check).not.toHaveBeenCalled();
  expect(checked).not.toHaveBeenCalled();
  expect(requests).toEqual([]);
  expect(desktop.restartForUpdate).not.toHaveBeenCalled();
});

it("opens without installing, distinguishes this Mac, and updates only the Studio", async () => {
  await open();
  expect(trigger().textContent).toBe("Update Scarlet");
  expect(trigger().classList.contains("is-ready")).toBe(true);
  expect(trigger().getAttribute("aria-description")).toBe("Scarlet v1.5.0 is ready on Mac Studio");
  expect(requests).toEqual([]);
  expect(desktop.restartForUpdate).not.toHaveBeenCalled();
  const info = () => [...page().querySelectorAll(".computer-update-info")].map(row => [...row.children].map(el => el.textContent));
  expect(info()).toEqual([[`v${__SCARLET_VERSION__}`, "This computer", "No update ready"], ["v1.4.0 → v1.5.0", "Update ready"]]);
  expect(page().querySelector(".computer-update-info .sr-only")?.textContent).toBe("Update ready");
  expect(named("Update this computer")).toBeNull();
  expect(group()).toBeNull();
  await press(named("Update Mac Studio"));
  expect(requests).toEqual([{ ids: [studio.id], offers: [offer(studio)] }]);
  expect(desktop.restartForUpdate).not.toHaveBeenCalled();
  expect(page().textContent).toContain("Restarting Scarlet…");
  expect(named("Update Mac Studio")).toBeNull();
  expect(trigger().textContent).toBe("Updating…");
  expect(trigger().getAttribute("aria-description")).toBe("Restarting Scarlet on Mac Studio…");
  expect(info()[1]).toEqual(["v1.4.0", "Restarting Scarlet…"]);
  listed = [{ ...studio, version: "1.5.0", ready: undefined }];
  await refresh();
  expect(info()[1]).toEqual(["v1.5.0", "No update ready"]);
  expect(trigger()).toBeNull();
  expect(named("Update Mac Studio")).toBeNull();
  listed = [];
  await refresh();
  expect(page().querySelectorAll(".computer-update-row")).toHaveLength(1);
  expect(named("Check this computer for updates")).not.toBeNull();
});

it("keeps ready rows to the version and action, but shows a restart refusal", async () => {
  enableUpdateStatus("local");
  status.mockResolvedValue({ ready: "abcdef12345", building: null, source: "local" });
  listed = [{ ...studio, release: false, appVersion: "1.4.0", version: "1234567", ready: "abcdef12345" }];
  await open();
  expect(trigger().textContent).toBe("Update Scarlet");
  expect(trigger().getAttribute("aria-label")).toBe("Update Scarlet");
  expect(trigger().getAttribute("aria-description")).toBe("Scarlet updates ready on this computer and Mac Studio");
  const info = [...page().querySelectorAll(".computer-update-info")];
  expect(info.map(row => row.querySelector(".sr-only[aria-live]")?.textContent)).toEqual(["Update ready", "Update ready"]);
  expect(page().textContent).not.toMatch(/abcdef1|1234567/);
  expect(group().textContent).toBe("Update all");
  await press(named("Update this computer"));
  expect(info[0]!.querySelector("[aria-live]:not(.sr-only)")?.textContent).toBe("Restart cancelled.");
  expect(trigger().classList.contains("is-warn")).toBe(true);
  expect(trigger().textContent).toBe("Update issue");
});

it("shows idle, offline and unknown versions and only offers live updates", async () => {
  listed = [
    studio,
    { ...mini, ready: undefined, unavailable: "offline" },
    { id: "older", name: "Older Mac", release: false, unavailable: "unreported" },
    { id: "dev", name: "Desktop", version: "123456789", appVersion: "1.2.0", release: false },
  ];
  await open();
  expect(container.textContent).toContain("Last known v1.3.0Offline");
  expect([...container.querySelectorAll(".computer-update-row")].map(row => !!row.querySelector(".computer-connected")))
    .toEqual([false, true, false, true, true]);
  expect(container.querySelector(".computer-update-row .computer-icon .computer-connected")).toBeNull();
  expect([...container.querySelectorAll(".computer-update-row")].map(row => !!row.querySelector(".computer-update-name .computer-connected")))
    .toEqual([false, true, false, true, true]);
  expect(container.textContent).toContain("Older MacVersion unavailable");
  expect(container.textContent).toContain("Desktopv1.2.0No update ready");
  expect(named("Update Mac mini")).toBeNull();
  expect(named("Update Desktop")).toBeNull();
  expect(group()).toBeNull();
  await press(named("Update Mac Studio"));
  expect(requests).toEqual([{ ids: [studio.id], offers: [offer(studio)] }]);
});

it("shows each check result without showing build codes or treating an available update as ready", async () => {
  enableUpdateStatus("local");
  status.mockResolvedValue({ ready: null, building: null, source: "local" });
  vi.spyOn(desktop, "latestUpdateRevision").mockResolvedValue("abcdef1234567");
  listed = [
    { ...studio, ready: undefined, check: "current" },
    { ...mini, ready: undefined, check: "failed" },
    { id: "dev", name: "Desktop", version: "123456789", appVersion: "1.2.0", release: false, check: "available" },
    { id: "old", name: "Older Mac", version: "abc1234", release: false, check: "unsupported" },
    { id: "ready", name: "Another Mac", version: "abc1234", appVersion: "1.3.0", release: false, ready: "abcdef1" },
  ];
  await open();
  await press(named("Check all computers for updates"));
  expect(container.textContent).toContain("Mac Studiov1.4.0Scarlet is up to date.");
  expect(container.textContent).toContain("Mac miniv1.3.0Couldn’t check for updates.");
  expect(container.textContent).toContain("Desktopv1.2.0Update found. Not ready yet.");
  expect(container.textContent).toContain("Older MacVersion unavailableCheck on that computer.");
  expect(container.textContent).toContain("Another Macv1.3.0Update ready");
  expect(container.textContent).not.toMatch(/build|1234567|abc1234|abcdef1/i);
  expect(named("Update Desktop").disabled).toBe(true);
  expect(named("Update Another Mac")).not.toBeNull();
});

it("shows Update as soon as a check finds a version and enables it only after verification", async () => {
  listed = [{ ...studio, ready: undefined, check: "available" }];
  vi.spyOn(desktop, "checkForRelease").mockResolvedValue("1.5.0");
  await open();
  await press(named("Check all computers for updates"));
  for (const name of ["Update this computer", "Update Mac Studio"]) {
    expect(named(name).disabled).toBe(true);
    await press(named(name));
  }
  expect(group()).toBeNull();
  expect(requests).toEqual([]);
  expect(desktop.restartForUpdate).not.toHaveBeenCalled();
  listed = [studio];
  status.mockResolvedValue({ ready: "1.5.0", building: null, source: "release" });
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(named("Update this computer").disabled).toBe(false);
  expect(named("Update Mac Studio").disabled).toBe(false);
  expect(group().textContent).toBe("Update all");
  expect(checked).toHaveBeenCalledTimes(1);
  expect(requests).toEqual([]);
  expect(desktop.restartForUpdate).not.toHaveBeenCalled();
  await press(named("Update Mac Studio"));
  expect(requests).toEqual([{ ids: [studio.id], offers: [offer(studio)] }]);
});

it("follows live preparation on a linked computer even without a manual check", async () => {
  listed = [{ ...studio, ready: undefined, preparingPercent: 0 }];
  await open();
  expect(trigger().textContent).toBe("Update Scarlet 0%");
  expect(trigger().getAttribute("aria-description")).toBe("Preparing Scarlet update on Mac Studio · 0%");
  expect(page().textContent).toContain("Preparing 0%");
  expect(page().querySelector<HTMLElement>('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe("0");
  expect(named("Update Mac Studio").disabled).toBe(true);
  for (const preparingPercent of [42, 99]) {
    listed = [{ ...studio, ready: undefined, preparingPercent, check: "available" }];
    await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
    expect(trigger().textContent).toBe(`Update Scarlet ${preparingPercent}%`);
    expect(page().textContent).toContain(`Preparing ${preparingPercent}%`);
    expect(page().querySelector<HTMLElement>('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe(String(preparingPercent));
    expect(named("Update Mac Studio").disabled).toBe(true);
  }
  listed = [studio];
  await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
  expect(trigger().textContent).toBe("Update Scarlet");
  expect(trigger().classList.contains("is-ready")).toBe(true);
  expect(page().textContent).not.toContain("Preparing");
  expect(page().querySelector('[role="progressbar"]')).toBeNull();
  expect(named("Update Mac Studio").disabled).toBe(false);
  expect(checked).not.toHaveBeenCalled();
  expect(requests).toEqual([]);
});

it("updates just this computer or one linked computer, leaving the others alone", async () => {
  listed = [studio, mini];
  status.mockResolvedValue({ ready: "1.5.0", building: null });
  await open();
  expect([...container.querySelectorAll("button")].filter(b => b.textContent?.startsWith("Check"))).toEqual([named("Check all computers for updates")]);
  await press(named("Update this computer"));
  expect(desktop.restartForUpdate).toHaveBeenCalledWith("1.5.0");
  expect(requests).toEqual([]);
  await press(named("Update Mac mini"));
  expect(requests).toEqual([{ ids: [mini.id], offers: [offer(mini)] }]);
  expect(desktop.restartForUpdate).toHaveBeenCalledTimes(1);
  expect(named("Update Mac Studio").disabled).toBe(false);
});

it("keeps a newer local download visible and updates all ready linked computers without restarting here", async () => {
  listed = [studio, mini];
  status.mockResolvedValue({ ready: "1.4.0", building: { revision: "1.5.0", done: 0.42, step: 0, stepStarted: 0, stepSeconds: 0 } });
  await open();
  expect(page().textContent).toContain("Preparing 42%");
  expect(named("Check all computers for updates").disabled).toBe(false);
  expect(named("Update this computer").disabled).toBe(true);
  expect(group().textContent).toBe("Update all");
  await press(group());
  expect(requests).toEqual([{ ids: [studio.id, mini.id], offers: [offer(studio), offer(mini)] }]);
  expect(desktop.restartForUpdate).not.toHaveBeenCalled();
});

it("explains a blocked computer and leaves it out of the group", async () => {
  listed = [studio, blocked];
  status.mockResolvedValue({ ready: "1.5.0", building: null });
  await open();
  expect(page().textContent).toContain(blocked.blocked);
  expect(named("Update Mac mini")).toBeNull();
  expect(group().textContent).toBe("Update all");
  await press(group());
  expect(requests).toEqual([{ ids: [studio.id], offers: [offer(studio)] }]);
});

it("records local laptop identity from /updates and keeps the laptop icon even when unnamed", async () => {
  localDevice = { name: "This device" };
  updatesLocalDevice = { id: "00000000-0000-4000-8000-000000000000", name: "This computer", kind: "laptop" };
  await open();
  expect(rememberedLocal).toHaveBeenCalledWith(updatesLocalDevice);
  const firstRow = page().querySelector(".computer-update-row")!;
  expect(firstRow.querySelector(".computer-icon")?.getAttribute("title")).toBe("Laptop");
  expect(firstRow.querySelector(".computer-update-name")?.textContent).toBe("This computer");
  expect([...firstRow.querySelectorAll(".computer-update-info > span")].map(s => s.textContent))
    .toEqual([`v${__SCARLET_VERSION__}`, "No update ready"]);
});

it("offers Update all with one ready computer and skips blocked computers", async () => {
  listed = [studio, blocked];
  await open();
  await press(trigger());
  expect(menuAll().getAttribute("role")).toBe("menuitem");
  await press(menuAll());
  expect(requests).toEqual([{ ids: [studio.id], offers: [offer(studio)] }]);
  expect(desktop.restartForUpdate).not.toHaveBeenCalled();
});

it("updates only this computer from Update all when no linked computer is ready", async () => {
  listed = [];
  status.mockResolvedValue({ ready: "1.5.0", building: null, source: "release" });
  await open();
  await press(trigger());
  await press(menuAll());
  expect(requests).toEqual([]);
  expect(desktop.restartForUpdate).toHaveBeenCalledWith("1.5.0");
});

it("requests all ready computers from the menu before restarting here", async () => {
  listed = [studio, mini];
  status.mockResolvedValue({ ready: "1.5.0", building: null, source: "release" });
  await open();
  await press(trigger());
  await press(menuAll());
  expect(requests).toEqual([{ ids: [studio.id, mini.id], offers: [offer(studio), offer(mini)] }]);
  expect(desktop.restartForUpdate).toHaveBeenCalledWith("1.5.0");
});

it("updates only the linked computer selected in the header menu", async () => {
  listed = [studio, mini];
  await open();
  await press(trigger());
  const actions = [...document.querySelectorAll<HTMLButtonElement>('[role="menu"] button[aria-label]')];
  expect(actions.map(button => button.getAttribute("aria-label"))).toEqual(["Update Mac Studio", "Update Mac mini"]);
  expect(actions.map(button => button.previousElementSibling?.lastElementChild?.textContent)).toEqual(["v1.5.0", "v1.4.9"]);
  expect(actions.map(button => button.parentElement?.querySelector(".computer-icon")?.getAttribute("title"))).toEqual(["Mac Studio", "Mac mini"]);
  expect(requests).toEqual([]);
  expect(actions.map(button => button.textContent)).toEqual(["Update", "Update"]);
  await act(async () => actions[1]!.parentElement!.querySelector<HTMLElement>(".truncate")!.click());
  expect(requests).toEqual([]);
  await press(actions[1]!);
  expect(requests).toEqual([{ ids: [mini.id], offers: [offer(mini)] }]);
  expect(desktop.restartForUpdate).not.toHaveBeenCalled();
});

it("names the ring’s progress when another computer is ready", async () => {
  listed = [studio, { ...mini, ready: undefined, preparingPercent: 36 }];
  function Workspace() { return <UpdateShortcut updates={useUpdateMenu()} workspace />; }
  await act(async () => root.render(<MemoryRouter><Workspace /></MemoryRouter>));
  await refresh();
  expect(trigger().querySelector(".update-button-ring")).not.toBeNull();
  expect(trigger().title).toBe("Scarlet v1.5.0 is ready on Mac Studio · Updating on Mac mini (36%)");
  expect(trigger().getAttribute("aria-description")).toBe(trigger().title);
});

it("keeps the menu open as each computer finishes its own download", async () => {
  const building = { revision: "1.5.0", done: 0.42, step: 0, stepStarted: 0, stepSeconds: 0 };
  status.mockResolvedValue({ ready: null, building, source: "release" });
  listed = [{ ...studio, ready: undefined, preparingPercent: 76 }, { ...mini, ready: undefined, unavailable: "offline", preparingPercent: 20 }];
  await open();
  await press(trigger());
  const menu = document.querySelector('[role="menu"]')!;
  const progress = () => [...menu.querySelectorAll('[role="progressbar"]')].map(bar =>
    [bar.getAttribute("aria-label"), bar.getAttribute("aria-valuenow")]);
  expect(progress()).toEqual([["This computer", "42"], ["Mac Studio", "76"]]);
  expect(menu.querySelector("button")).toBeNull();
  listed = [studio];
  await refresh();
  expect(progress()).toEqual([["This computer", "42"]]);
  expect(menu.querySelector("button")?.getAttribute("aria-label")).toBe("Update Mac Studio");
  expect(menuAll().disabled).toBe(false);
  expect(trigger().textContent).toBe("Update Scarlet 42%");
  status.mockResolvedValue({ ready: "1.5.0", building: null, source: "release" });
  await refresh();
  expect(document.querySelector('[role="menu"]')).toBe(menu);
  expect(progress()).toEqual([]);
  expect([...menu.querySelectorAll("button")].map(button => button.textContent)).toEqual(["Update", "Update", "Update all"]);
  expect(trigger().textContent).toBe("Update Scarlet");
  expect(requests).toEqual([]);
  expect(desktop.restartForUpdate).not.toHaveBeenCalled();
});

// Last because an accepted local restart lasts until Scarlet closes.
it("checks unsaved work first and restarts here only after all selected computers accept", async () => {
  listed = [studio, mini];
  status.mockResolvedValue({ ready: "1.5.0", building: null });
  vi.mocked(desktop.restartForUpdate).mockResolvedValue();
  await open();
  expect(trigger().textContent).toBe("Update Scarlet");
  expect(trigger().getAttribute("aria-label")).toBe("Update Scarlet");
  expect(trigger().getAttribute("aria-description")).toBe("Scarlet updates ready on 3 computers");
  expect(group().textContent).toBe("Update all");
  expect(page().textContent).not.toContain("Scarlet will restart");
  const dirty = (event: Event) => event.preventDefault();
  window.addEventListener("beforeunload", dirty);
  try {
    await press(group());
    expect(requests).toEqual([]);
    expect(desktop.restartForUpdate).not.toHaveBeenCalled();
  } finally { window.removeEventListener("beforeunload", dirty); }
  disconnect = true;
  await press(group());
  expect(desktop.restartForUpdate).not.toHaveBeenCalled();
  expect(page().querySelector("[role=alert]")!.textContent).toContain("Mac Studio: Connection lost.");
  disconnect = false;
  await refresh();
  await press(group());
  expect(requests.at(-1)).toEqual({ ids: [studio.id, mini.id], offers: [offer(studio), offer(mini)] });
  expect(desktop.restartForUpdate).toHaveBeenCalledWith("1.5.0");
});
