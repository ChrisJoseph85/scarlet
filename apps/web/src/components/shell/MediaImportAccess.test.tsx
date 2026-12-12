// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MediaImportAccess, MediaImportFolders } from "./MediaImportAccess";
import { connectDesktopEngine } from "../../lib/client";
import { dispatchWsEvent, followThisComputer, startRealtime } from "../../lib/realtime";

vi.mock("../../lib/desktop", async original => ({ ...await original<object>(), isDesktop: () => true }));

const folder = "C:\\Studio\\گفتگو";
const grant = { id: "grant1", projectId: "project1", projectName: "Studio Reel", folder };
const pending = (id = "request1") => ({ ...grant, id, files: ["Take 2.wav"], expiresAt: Date.now() + 45_000 });
const url = "http://127.0.0.1:5999";
const endpoint = url + "/api/media-import-access";
const remote = "11111111-1111-4111-8111-111111111111";
let host: HTMLDivElement, root: Root;
let requests: (ReturnType<typeof pending> & { search?: string[]; preferences?: import("@scarlet/shared").MediaPreferencePrompt })[], grants: typeof grant[];
let writes: { url: string; method: string; body: unknown }[];
let failWrite: boolean;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.history.replaceState(null, "", "/");
  connectDesktopEngine(url, "local-editor");
  requests = [pending()];
  grants = [];
  writes = [];
  failWrite = false;
  vi.stubGlobal("fetch", vi.fn(async (input: string, init: RequestInit) => {
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer local-editor");
    expect(init.redirect).toBe("error");
    if (init.method === "GET") {
      expect(input).toBe(endpoint);
      return Response.json({ pending: requests, grants });
    }
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    writes.push({ url: input, method: init.method!, body });
    if (failWrite) return Response.json({ error: { code: "busy", message: "Please try again." } }, { status: 409 });
    if (init.method === "DELETE") grants = grants.filter(g => !input.endsWith("/" + g.id));
    else {
      requests = requests.filter(r => !input.endsWith("/" + r.id));
      if (body.decision === "folder") grants.push(grant);
    }
    return Response.json({ ok: true });
  }));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

const mount = () => act(async () => root.render(<MediaImportAccess><MediaImportFolders /></MediaImportAccess>));
const dialog = () => host.querySelector("dialog");
const click = (label: string) => act(async () => { [...host.querySelectorAll("button")].find(b => b.textContent === label)!.click(); });
const changed = () => act(async () => { dispatchWsEvent({ type: "media_import_access.updated" }); });

it("shows the exact change, cloud disclosure and scope without any persistent access option", async () => {
  requests = [{ ...pending(), preferences: { changes: [
    { label: "Speech transcription", before: "Whisper (local)", after: "OpenAI Whisper (cloud)" },
    { label: "Image generation", before: "Automatic", after: "Off" },
  ], cloudTranscription: true } }];
  await mount();
  expect(dialog()?.textContent).toContain("all projects on this computer");
  expect(dialog()?.textContent).toContain("Audio will be sent to OpenAI");
  expect(dialog()?.textContent).toContain("Automatic → Off");
  expect(dialog()?.textContent).not.toContain(folder);
  expect(dialog()?.querySelectorAll("button")).toHaveLength(2);
  await click("Apply changes");
  expect(writes).toEqual([{ method: "POST", url: endpoint + "/requests/request1", body: { decision: "once" } }]);
  expect(dialog()).toBeNull();
});

it("shows a local request from any screen and grants only that file once", async () => {
  requests = [];
  await mount();
  expect(dialog()).toBeNull();
  requests = [pending()];
  await changed();
  expect(dialog()?.textContent).toContain("An external agent");
  expect(dialog()?.textContent).toContain("Studio Reel");
  expect(dialog()?.textContent).toContain(folder);
  expect(dialog()?.textContent).toContain("Take 2.wav");
  expect(dialog()?.textContent).toContain("Settings › Media");
  expect(document.activeElement).toBe(dialog());
  expect(writes).toEqual([]);
  await click("Allow once");
  expect(writes).toEqual([{ method: "POST", url: endpoint + "/requests/request1", body: { decision: "once" } }]);
  expect(dialog()).toBeNull();
  expect(host.querySelector("section")).toBeNull();
});

it("limits a chat search to one request and shows the exact folder, terms and information shared", async () => {
  requests = [{ ...pending(), files: [], search: ["B cam", "C cam", ".wav", "take\u202Egpj"] }];
  await mount();
  const prompt = dialog()!;
  expect(prompt.textContent).toContain("Allow this media search?");
  expect(prompt.textContent).toContain("For this request");
  expect(prompt.textContent).toContain("Studio Reel");
  expect(prompt.textContent).toContain("names, sizes and dates");
  expect(prompt.textContent).toContain("Subfolders stay private");
  expect(prompt.textContent).not.toContain("external agent");
  expect(prompt.querySelector("code")?.textContent).toBe(folder);
  expect([...prompt.querySelectorAll("bdi")].map(el => el.textContent)).toEqual(["Studio Reel", "B cam", "C cam", ".wav", "take\\u202egpj"]);
  expect([...prompt.querySelectorAll("button")].map(el => el.textContent)).toEqual(["Deny", "Allow once"]);
  expect(writes).toEqual([]);
  await click("Allow once");
  expect(writes).toEqual([{ method: "POST", url: endpoint + "/requests/request1", body: { decision: "once" } }]);
  expect(dialog()).toBeNull();
  expect(host.querySelector("section")).toBeNull();
});

it("declines a chat search on Escape and keeps the next external request separate", async () => {
  requests = [{ ...pending("search"), files: [], search: [".wav"] }, pending()];
  await mount();
  await act(async () => { dialog()!.dispatchEvent(new Event("cancel", { cancelable: true })); });
  expect(writes).toEqual([{ method: "POST", url: endpoint + "/requests/search", body: { decision: "deny" } }]);
  expect(dialog()?.textContent).toContain("Allow folder for this project");
  expect(dialog()?.textContent).toContain("Take 2.wav");
});

it("keeps the remembered folder distinct from this file and revokes it without an open project", async () => {
  await mount();
  await click("Allow folder for this project");
  expect(writes[0]?.body).toEqual({ decision: "folder" });
  expect(dialog()).toBeNull();
  expect(host.querySelector("section")?.textContent).toContain(folder);
  expect(host.querySelector("section")?.textContent).toContain("Studio Reel");
  failWrite = true;
  await click("Revoke access");
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Please try again.");
  expect(host.textContent).toContain(folder);
  failWrite = false;
  await click("Revoke access");
  expect(writes.at(-1)).toEqual({ method: "DELETE", url: endpoint + "/grants/grant1", body: undefined });
  expect(host.querySelector("section")).toBeNull();
});

it("never carries a decision or a failure forward to the next prompt, and Esc declines", async () => {
  requests.push({ ...pending("request2"), files: ["Next.wav"] });
  await mount();
  failWrite = true;
  await click("Allow once");
  expect(dialog()?.textContent).toContain("Please try again.");
  failWrite = false;
  await click("Deny");
  expect(dialog()?.textContent).toContain("Next.wav");
  expect(dialog()?.textContent).not.toContain("Please try again.");
  await act(async () => { dialog()!.dispatchEvent(new Event("cancel", { cancelable: true })); });
  expect(writes.slice(1)).toEqual(["request1", "request2"].map(id => ({
    method: "POST", url: endpoint + "/requests/" + id, body: { decision: "deny" },
  })));
  expect(dialog()).toBeNull();
});

it("retires expired and canceled requests even when the server's last answer was late", async () => {
  vi.useFakeTimers();
  requests = [pending()];
  await mount();
  expect(dialog()).not.toBeNull();
  await act(async () => { await vi.advanceTimersByTimeAsync(45_001); });
  expect(dialog()).toBeNull();
  requests = [pending("canceled")];
  await changed();
  expect(dialog()).not.toBeNull();
  let finish!: (response: Response) => void;
  vi.mocked(fetch).mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }));
  await changed();
  requests = [];
  await changed();
  expect(dialog()).toBeNull();
  await act(async () => { finish(Response.json({ pending: [pending("canceled")], grants: [] })); });
  expect(dialog()).toBeNull();
  expect(writes).toEqual([]);
});

it("escapes embedded direction controls without hiding natural right-to-left folder names", async () => {
  requests = [{ ...pending(), files: ["take\u202Egpj.wav"] }];
  await mount();
  expect(dialog()?.textContent).toContain("take\\u202egpj.wav");
  expect(dialog()?.textContent).toContain(folder);
});

it("ignores a linked project's permission signal and only uses this computer's authenticated connection", async () => {
  window.history.replaceState(null, "", "/p/linked?device=" + remote);
  connectDesktopEngine(url, "local-editor");
  const sockets: { onmessage?(e: { data: string }): void }[] = [];
  vi.stubGlobal("WebSocket", class {
    onmessage?: (e: { data: string }) => void;
    constructor() { sockets.push(this); }
    close() {}
  });
  const stop = startRealtime(), leave = followThisComputer();
  try {
    requests = [];
    await mount();
    requests = [pending()];
    const signal = { data: JSON.stringify({ type: "media_import_access.updated" }) };
    await act(async () => { sockets[0]!.onmessage!(signal); });
    expect(dialog()).toBeNull();
    await act(async () => { sockets[1]!.onmessage!(signal); });
    expect(dialog()).not.toBeNull();
    await click("Allow once");
    expect(writes[0]?.url).toBe(endpoint + "/requests/request1");
  } finally { leave(); stop(); }
});

it("names both files when an external tool wants to change a link", async () => {
  requests = [Object.assign(pending(), { relink: "Original.wav" })];
  await mount();
  expect(dialog()?.textContent).toContain("Allow this relink?");
  expect(dialog()?.textContent).toContain("Original.wav");
  expect(dialog()?.textContent).toContain("Take 2.wav");
  await click("Deny");
  expect(dialog()).toBeNull();
});

it("names the destination computer on both the transfer prompt and its saved permission", async () => {
  const transfer = { ...pending(), destination: "Mac Studio" };
  requests = [transfer];
  await mount();
  expect(dialog()?.textContent).toContain("Allow this transfer?");
  expect(dialog()?.textContent).toContain("Mac Studio");
  expect(dialog()?.textContent).toContain("Studio Reel");
  expect(dialog()?.textContent).toContain("Take 2.wav");
  await click("Allow once");
  expect(writes[0]?.body).toEqual({ decision: "once" });
  grants = [transfer];
  await changed();
  expect(host.querySelector("section")?.textContent).toContain("Mac Studio");
  await click("Revoke access");
  expect(host.querySelector("section")).toBeNull();
});
