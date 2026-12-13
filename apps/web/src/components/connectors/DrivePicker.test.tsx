// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DrivePicker } from "./DrivePicker";

const { status, search, picked } = vi.hoisted(() => ({ status: vi.fn(), search: vi.fn(), picked: vi.fn() }));
vi.mock("../../lib/connectors", () => ({ connectors: () => ({ status, search, picked }) }));
vi.mock("./DriveConnection", () => ({
  DriveConnection: ({ onConnected, chooseMore }: { onConnected(value: unknown): void; chooseMore?: boolean }) =>
    <button onClick={() => onConnected({ connected: true, pickedIds: chooseMore ? ["b"] : undefined })}>
      {chooseMore ? "Choose in Google Drive" : "Connect Google Drive"}
    </button>,
}));

const camera = { id: "a", name: "Camera.mp4", size: 3 * 1024 ** 3 };
const screen = { id: "b", name: "Screen.mp4", size: 2 * 1024 ** 3 };
const link = "https://drive.google.com/file/d/clip/view";
const linked = { id: "c", name: "Music.wav", size: 1024, resourceKey: "key" };
const connected = { connected: true, allowLinked: true };
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const button = (text: string) => [...container.querySelectorAll("button")].find(el => el.textContent?.trim() === text)!;
const boxes = () => [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
const typeSearch = async (query: string) => {
  await act(async () => {
    const input = container.querySelector('input[type="search"]')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, query);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  status.mockReset().mockResolvedValue(connected);
  search.mockReset().mockResolvedValue({ files: [camera] });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("keeps selections over pages and searches, ignores late results, and retries the same files after a failed submission", async () => {
  let finish!: (value: unknown) => void;
  search.mockResolvedValueOnce({ files: [camera], nextPageToken: "next" })
    .mockResolvedValueOnce({ files: [camera, screen] })
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce({ files: [linked] });
  const choose = vi.fn().mockRejectedValueOnce(new Error("Disconnected")).mockResolvedValue(undefined);
  const close = vi.fn();
  await act(async () => root.render(<DrivePicker device="studio" deviceName="Mac Studio" onClose={close} onChoose={choose} />));
  expect(container.textContent).toContain("Files download directly to Mac Studio");
  await act(async () => boxes()[0]!.click());
  await act(async () => button("Load more").click());
  expect(search).toHaveBeenNthCalledWith(2, "", "next");
  expect(boxes()).toHaveLength(2);
  expect(boxes()[0]!.checked).toBe(true);
  await act(async () => boxes()[1]!.click());
  expect(container.textContent).toContain("5.00 GB");
  await typeSearch("Music");
  await typeSearch(link);
  expect(search).toHaveBeenLastCalledWith(link, undefined);
  await act(async () => finish({ files: [screen] }));
  expect(container.textContent).toContain("Music.wav");
  expect(container.textContent).not.toContain("Screen.mp4");
  await act(async () => boxes()[0]!.click());
  await act(async () => button("Show selected (3)").click());
  await act(async () => boxes()[1]!.click());
  await act(async () => button("Add 2 files").click());
  expect(close).not.toHaveBeenCalled();
  expect(container.textContent).toContain("Disconnected");
  await act(async () => button("Add 2 files").click());
  expect(choose).toHaveBeenCalledTimes(2);
  expect(choose.mock.calls[0]![0]).toEqual([camera, linked]);
  expect(choose.mock.calls[1]![0]).toBe(choose.mock.calls[0]![0]);
  expect(close).toHaveBeenCalledOnce();
});

it("keeps the selection when video setup is cancelled and accepts a second submission", async () => {
  const choose = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(undefined);
  const close = vi.fn();
  await act(async () => root.render(<DrivePicker onClose={close} onChoose={choose} />));
  await act(async () => boxes()[0]!.click());
  await act(async () => button("Add 1 file").click());
  expect(close).not.toHaveBeenCalled();
  expect(boxes()[0]!.checked).toBe(true);
  await act(async () => button("Add 1 file").click());
  expect(choose.mock.calls[1]![0]).toBe(choose.mock.calls[0]![0]);
  expect(close).toHaveBeenCalledOnce();
});

it("lets the editor connect locally and loads files only after sign-in", async () => {
  status.mockResolvedValueOnce({ connected: false });
  await act(async () => root.render(<DrivePicker onClose={vi.fn()} onChoose={vi.fn()} />));
  expect(search).not.toHaveBeenCalled();
  await act(async () => button("Connect Google Drive").click());
  expect(boxes()).toHaveLength(1);
});

it("requires permission from the project computer instead of connecting a local account for a remote project", async () => {
  status.mockResolvedValueOnce({ connected: true, allowLinked: false });
  await act(async () => root.render(<DrivePicker device="studio" deviceName="Studio" onClose={vi.fn()} onChoose={vi.fn()} />));
  expect(container.textContent).toContain("On Studio");
  expect(container.textContent).toContain("Allow imports from linked computers");
  expect(button("Connect Google Drive")).toBeUndefined();
  expect(search).not.toHaveBeenCalled();
  await act(async () => button("Check again").click());
  expect(boxes()).toHaveLength(1);
});

it("preselects files returned by Google alongside earlier choices and waits for Add", async () => {
  const choose = vi.fn();
  const close = vi.fn();
  picked.mockReset().mockResolvedValue({ files: [screen] });
  await act(async () => root.render(<DrivePicker initial={[camera]} onClose={close} onChoose={choose} />));
  await act(async () => button("Choose in Google Drive").click());
  expect(picked).toHaveBeenCalledWith(["b"]);
  expect(boxes().map(b => b.checked)).toEqual([true, true]);
  expect(container.textContent).toContain("Screen.mp4");
  expect(choose).not.toHaveBeenCalled();
  await act(async () => button("Add 2 files").click());
  expect(choose).toHaveBeenCalledExactlyOnceWith([camera, screen]);
  expect(close).toHaveBeenCalledOnce();
});
