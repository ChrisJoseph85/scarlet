// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes, useParams } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentAvailability, AgentHost } from "@scarlet/shared";
import { api } from "../../lib/client";
import { desktop, type AgentLoginStatus, type HostStatus } from "../../lib/desktop";
import * as usage from "../../lib/usageCheckpoints";
import { SIGN_IN_ORDER } from "./FirstSignIn";
import { buildDb } from "../../lib/mock/fixtures";
import { useHostsStore } from "../../stores/hosts";
import { newProjectDefaults, useProjectStore } from "../../stores/project";
import { useUiStore } from "../../stores/ui";
import { ProjectsPage } from "../ProjectsPage";

const agent = (id: string, extra: Partial<AgentAvailability> = {}) => ({ id, installed: true, loggedIn: false, ...extra }) as AgentAvailability;
const localHost = (agents: AgentAvailability[]) => ({ hostId: "h", agents, running: [], connected: true, name: null, error: null, mcpCommand: null, configured: true }) as unknown as HostStatus;
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const previousProjects = useProjectStore.getState();
const previousHosts = useHostsStore.getState();
const previousUi = useUiStore.getState();

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  localStorage.clear();
  useUiStore.setState({ signInLater: false });
  vi.spyOn(api, "projects").mockResolvedValue({ projects: [] });
  vi.spyOn(api, "trash").mockResolvedValue({ projects: [] });
  vi.spyOn(api, "settings").mockResolvedValue({ settings: buildDb().settings } as never);
  vi.spyOn(desktop, "ffmpegStatus").mockResolvedValue({ installed: true, canInstall: true });
  vi.spyOn(desktop, "onHostStatus").mockResolvedValue(() => {});
  vi.spyOn(desktop, "onAgentLogin").mockResolvedValue(() => {});
  vi.spyOn(desktop, "agentLoginStatus").mockResolvedValue(null);
  vi.spyOn(usage, "recordCheckpoint").mockResolvedValue(undefined);
  useProjectStore.setState({ list: [], listStatus: "ready" });
  useHostsStore.setState({ hosts: [], status: "ready", load: async () => {} });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  useProjectStore.setState(previousProjects, true);
  useHostsStore.setState(previousHosts, true);
  useUiStore.setState(previousUi, true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function Opened() {
  return <p className="opened">{useParams().id}</p>;
}
const show = () => act(async () => root.render(<MemoryRouter><Routes>
  <Route path="/" element={<ProjectsPage />} /><Route path="/p/:id" element={<Opened />} />
</Routes></MemoryRouter>));
const button = (text: string) => [...container.querySelectorAll("button")].find(b => b.textContent?.trim() === text);
const steps = () => vi.mocked(usage.recordCheckpoint).mock.calls.map(([event]) => event);

it.each(["done", "failed", "cancelled"] as const)("tracks only the original sign-in through %s even after leaving the screen", async state => {
  const id = "gemini";
  const save = vi.spyOn(desktop, "saveEditorModel").mockResolvedValue(undefined);
  vi.spyOn(desktop, "hostStatus").mockResolvedValue(localHost([agent(id, { installed: false })]));
  vi.spyOn(desktop, "agentInstall").mockResolvedValue("installed");
  const waiting: AgentLoginStatus = { agent: id, state: "waiting", acceptsCode: true };
  vi.spyOn(desktop, "agentLoginStart").mockResolvedValue(waiting);
  const listeners = new Set<(s: AgentLoginStatus) => void>();
  vi.mocked(desktop.onAgentLogin).mockImplementation(async f => {
    listeners.add(f);
    return () => { listeners.delete(f); };
  });
  await show();
  await act(async () => container.querySelector<HTMLButtonElement>(".first-sign-in-choice button")!.click());
  await act(async () => root.render(null));
  expect(listeners.size).toBe(1);
  await act(async () => {
    for (const listener of listeners) {
      listener({ ...waiting, agent: SIGN_IN_ORDER[1]!, state: "done" });
      listener(waiting);
      listener({ ...waiting, state, message: "private details" });
      listener({ ...waiting, state });
    }
  });
  expect(listeners.size).toBe(0);
  if (state === "done") {
    expect(save).toHaveBeenCalledExactlyOnceWith({ agent: id });
    // The first plan stays selected even after adding others or reloading the engine's default.
    useUiStore.getState().setDefaultAgent("codex");
    useHostsStore.setState({ hosts: [{ ...buildDb().hosts[0]!, online: true, agents: [
      agent("codex", { loggedIn: true, models: ["gpt"] }),
      agent("claude", { loggedIn: true, models: ["opus"] }),
      agent(id, { loggedIn: true, models: ["video"] }),
    ] }] });
    expect(newProjectDefaults()).toEqual({ chatModel: { agent: id, model: "video" } });
  } else {
    expect(save).not.toHaveBeenCalled();
    expect(useUiStore.getState().agentSelected).toBe(false);
  }
  expect(steps()).toEqual(["shown", "sign_in_started", "install_started", "sign_in_waiting",
    state === "done" ? "signed_in" : state === "failed" ? "sign_in_failed" : "cancelled"]
    .map(step => ({ event: "onboarding.progress", step })));
});

it("leaves the editor’s saved choice alone when the first sign-in finishes", async () => {
  const previous = { agent: "claude", model: "opus" } as const;
  useUiStore.setState({ agent: previous, agentSelected: true });
  const save = vi.spyOn(desktop, "saveEditorModel").mockResolvedValue(undefined);
  vi.spyOn(desktop, "hostStatus").mockResolvedValue(localHost([agent("gemini")]));
  vi.spyOn(desktop, "agentLoginStart").mockResolvedValue({ agent: "gemini", state: "waiting", acceptsCode: false });
  await show();
  vi.mocked(desktop.agentLoginStatus).mockResolvedValue({ agent: "gemini", state: "done", acceptsCode: false });
  await act(async () => button("Sign in with Google")!.click());
  expect(steps().at(-1)).toEqual({ event: "onboarding.progress", step: "signed_in" });
  expect(useUiStore.getState().agent).toEqual(previous);
  expect(save).not.toHaveBeenCalled();
});

it("opens on signing in while no model is ready, and lets the editor try a sample project first", async () => {
  vi.spyOn(desktop, "hostStatus").mockResolvedValue(localHost([agent("gemini", { installed: false }), agent("claude"), agent("codex", { installed: false })]));
  await show();
  const screen = container.querySelector(".first-sign-in")!;
  expect(screen.querySelector("h2")?.textContent).toBe("Sign in to start editing");
  expect(container.querySelector("h1")?.textContent).toBe("Scarlet");
  // One button a plan, Claude first, whether or not this computer has the tool yet.
  expect([...screen.querySelectorAll(".first-sign-in-choice > button")].map(b => b.textContent)).toEqual(["Sign in with Claude", "Sign in with ChatGPT", "Sign in with Google"]);
  expect(container.querySelector(".library-first-edit h2")?.textContent).toBe("Sign in to start editing");

  // A sample that can't be made still gets past signing in, to the library, and says why.
  vi.spyOn(api, "createSampleProject").mockRejectedValue(new Error("This copy of Scarlet doesn’t include the sample project."));
  await act(async () => button("Try a sample project")!.click());
  expect(container.querySelector(".first-sign-in")).toBeNull();
  expect(container.querySelector(".library-first-edit h2")?.textContent).toBe("Make your first edit");
  expect(container.textContent).toContain("This copy of Scarlet doesn’t include the sample project.");
  expect(localStorage.getItem("scarlet.signInLater")).toBe("1");

  // The Sign in link on the empty library brings sign-in back.
  await act(async () => button("Sign in")!.click());
  expect(container.querySelector(".first-sign-in")).not.toBeNull();
  expect(localStorage.getItem("scarlet.signInLater")).toBeNull();
  expect(steps()).toEqual(["shown", "sample", "shown"].map(step => ({ event: "onboarding.progress", step })));
});

it("installs what a plan needs and signs in with one press, and says when Node.js is missing", async () => {
  vi.spyOn(desktop, "hostStatus").mockResolvedValue(localHost([agent("claude", { installed: false }), agent("codex", { installed: false })]));
  const install = vi.spyOn(desktop, "agentInstall").mockResolvedValueOnce("installed").mockResolvedValueOnce("needsNode");
  const login = vi.spyOn(desktop, "agentLoginStart").mockResolvedValue({ agent: "claude", state: "waiting" } as never);
  await show();
  await act(async () => button("Sign in with Claude")!.click());
  expect(install).toHaveBeenCalledWith("claude");
  expect(login).toHaveBeenCalledWith("claude");
  expect(container.textContent).toContain("Finish signing in in your browser…");

  await act(async () => button("Sign in with ChatGPT")!.click());
  expect(install).toHaveBeenLastCalledWith("codex");
  expect(login).toHaveBeenCalledTimes(1);
  expect(container.textContent).toContain("Codex needs Node.js.");
  expect(steps().at(-1)).toEqual({ event: "onboarding.progress", step: "needs_node" });
});

function googleLogin(installed = true, acceptsCode = true) {
  let hostReport!: (host: HostStatus) => void;
  vi.mocked(desktop.onHostStatus).mockImplementation(async on => { hostReport = on; return () => {}; });
  vi.spyOn(desktop, "hostStatus").mockResolvedValue(localHost([agent("gemini", { installed })]));
  const listeners = new Set<(s: AgentLoginStatus) => void>();
  vi.mocked(desktop.onAgentLogin).mockImplementation(async on => {
    listeners.add(on);
    return () => { listeners.delete(on); };
  });
  const waiting: AgentLoginStatus = { agent: "gemini", state: "waiting", acceptsCode };
  vi.spyOn(desktop, "agentLoginStart").mockResolvedValue(waiting);
  const submit = vi.spyOn(desktop, "agentLoginCode").mockResolvedValue(undefined);
  const refresh = (extra: Partial<AgentAvailability>) => {
    const agents = [agent("gemini", extra)];
    hostReport(localHost(agents));
    useHostsStore.setState({ hosts: [{ ...buildDb().hosts[0]!, online: true, agents }] });
  };
  const finish = (state: "done" | "failed" | "cancelled") => {
    for (const on of listeners) on({ ...waiting, state, message: state === "failed" ? "Sign-in failed. Try again." : undefined });
  };
  return { refresh, finish, submit };
}

it("keeps Google code entry open through an inconclusive install check and waits for confirmed sign-in", async () => {
  const { refresh, finish, submit } = googleLogin(false);
  // Installation publishes its new host status before the desktop starts the browser sign-in.
  vi.spyOn(desktop, "agentInstall").mockImplementation(async () => {
    refresh({ loggedIn: undefined });
    return "installed";
  });
  await show();
  await act(async () => button("Sign in with Google")!.click());
  expect(container.textContent).not.toContain("✓ Signed in with Google");
  const field = container.querySelector<HTMLInputElement>(".first-sign-in input")!;
  expect(field).not.toBeNull();
  expect(button("Submit")?.disabled).toBe(true);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "fixture-code");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => refresh({ loggedIn: undefined }));
  expect(container.querySelector(".first-sign-in input")).toBe(field);
  await act(async () => refresh({ loggedIn: true, auth: "api_key", models: ["model-a"] }));
  expect(container.querySelector(".first-sign-in input")).toBe(field);
  await act(async () => button("Submit")!.click());
  expect(submit).toHaveBeenCalledWith("gemini", "fixture-code");
  expect(container.textContent).not.toContain("✓ Signed in with Google");
  await act(async () => {
    refresh({ loggedIn: true, auth: "subscription" });
    finish("done");
  });
  expect(container.querySelector(".first-signed-in")?.textContent).toContain("✓ Signed in with Google");
  expect(steps().at(-1)).toMatchObject({ step: "signed_in" });
});

it("keeps a failed Google sign-in retryable and clears code entry on cancel", async () => {
  const { refresh, finish } = googleLogin();
  await show();
  await act(async () => button("Sign in with Google")!.click());
  await act(async () => {
    refresh({ loggedIn: false });
    finish("failed");
  });
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("Sign-in failed. Try again.");
  expect(steps().at(-1)).toMatchObject({ step: "sign_in_failed" });
  expect(container.textContent).not.toContain("✓ Signed in with Google");
  await act(async () => button("Sign in with Google")!.click());
  expect(container.querySelector(".first-sign-in input")).not.toBeNull();
  await act(async () => finish("cancelled"));
  expect(container.querySelector(".first-sign-in input")).toBeNull();
  expect(button("Sign in with Google")).toBeDefined();
});

it.each([false, true])("allows automatic Google sign-in without submitting a code (acceptsCode=%s)", async acceptsCode => {
  const { refresh, finish, submit } = googleLogin(true, acceptsCode);
  await show();
  await act(async () => button("Sign in with Google")!.click());
  expect(!!container.querySelector(".first-sign-in input")).toBe(acceptsCode);
  await act(async () => {
    refresh({ loggedIn: true, auth: "subscription" });
    finish("done");
  });
  expect(submit).not.toHaveBeenCalled();
  expect(container.querySelector(".first-signed-in")?.textContent).toContain("✓ Signed in with Google");
});

it.each([
  ["claude", "Anthropic", "Claude"],
  ["codex", "OpenAI", "ChatGPT"],
  ["gemini", "Google", "Google"],
])("identifies a working %s key and lets the editor switch to a subscription", async (id, provider, plan) => {
  const keyed = agent(id, { loggedIn: true, auth: "api_key", models: ["model-a"] });
  const host = { ...buildDb().hosts[0]!, online: true, agents: [keyed] };
  vi.spyOn(desktop, "hostStatus").mockResolvedValue(localHost([keyed]));
  const waiting: AgentLoginStatus = { agent: id, state: "waiting", acceptsCode: false };
  const signIn = vi.spyOn(desktop, "agentLoginStart").mockResolvedValue(waiting);
  const listeners = new Set<(s: AgentLoginStatus) => void>();
  vi.mocked(desktop.onAgentLogin).mockImplementation(async on => {
    listeners.add(on);
    return () => { listeners.delete(on); };
  });
  const save = vi.spyOn(desktop, "saveEditorModel").mockResolvedValue(undefined);
  useHostsStore.setState({ hosts: [host] });
  await show();
  expect(container.querySelector(".library-first-edit h2")?.textContent).toBe("Make your first edit");
  expect(container.textContent).toContain(provider + " API key (pay per use)");
  expect(container.textContent).not.toContain("✓ Signed in with");
  await act(async () => button("Sign in")!.click());
  expect(container.textContent).toContain(provider + " API key (pay per use)");
  expect(button("Sign in with " + plan)).toBeDefined();
  await act(async () => button("Back to projects")!.click());
  expect(button("New project")).toBeDefined();
  expect(signIn).not.toHaveBeenCalled();

  await act(async () => button("Sign in")!.click());
  await act(async () => button("Sign in with " + plan)!.click());
  expect(signIn).toHaveBeenCalledExactlyOnceWith(id);
  await act(async () => useHostsStore.setState({ hosts: [{ ...host, agents: [{ ...keyed }] }] }));
  expect(container.textContent).toContain("Finish signing in in your browser");
  await act(async () => {
    for (const on of listeners) on({ ...waiting, state: "failed", message: "Please try again." });
  });
  expect(container.textContent).toContain("Please try again.");
  expect(container.textContent).toContain(provider + " API key (pay per use)");
  expect(save).not.toHaveBeenCalled();
  await act(async () => button("Sign in with " + plan)!.click());
  await act(async () => {
    useHostsStore.setState({ hosts: [{ ...host, agents: [{ ...keyed, auth: "subscription" }] }] });
    for (const on of listeners) on({ ...waiting, state: "done" });
  });
  expect(steps().at(-1)).toMatchObject({ step: "signed_in" });
  expect(container.textContent).toContain("✓ Signed in with " + plan);
  expect(container.textContent).not.toContain("pay per use");
});

it("lists plans and pay-per-use keys separately without hiding subscription sign-in", async () => {
  const agents = [
    agent("claude", { loggedIn: true, auth: "subscription" }),
    agent("codex", { loggedIn: true, auth: "api_key", models: ["model-a"] }),
    agent("gemini", { loggedIn: true, auth: "api_key", models: ["model-b"] }),
  ];
  vi.spyOn(desktop, "hostStatus").mockResolvedValue(localHost(agents));
  useHostsStore.setState({ hosts: [{ ...buildDb().hosts[0]!, online: true, agents }] });
  await show();
  expect(container.querySelector(".first-signed-in")?.textContent).toBe("✓ Signed in with Claude · Add another");
  expect(container.textContent).toContain("OpenAI and Google API keys (pay per use)");
  await act(async () => button("Add another")!.click());
  expect(container.querySelectorAll(".first-sign-in-done")).toHaveLength(1);
  expect(button("Sign in with ChatGPT")).toBeDefined();
  expect(button("Sign in with Google")).toBeDefined();
  expect(container.textContent).toContain("OpenAI and Google API keys (pay per use)");
});

it("keeps sign-in available when an API key has no usable model", async () => {
  const keyed = agent("gemini", { loggedIn: true, auth: "api_key", models: [] });
  vi.spyOn(desktop, "hostStatus").mockResolvedValue(localHost([keyed]));
  useHostsStore.setState({ hosts: [{ ...buildDb().hosts[0]!, online: true, agents: [keyed] }] });
  await show();
  expect(button("Sign in with Google")).toBeDefined();
  expect(container.textContent).not.toContain("✓ Signed in with Google");
});

it.each([
  { loggedIn: undefined },
  { loggedIn: true, auth: "api_key" as const },
])("doesn't show an unconfirmed Google account as signed in when adding another plan (%o)", async extra => {
  const claude = agent("claude", { loggedIn: true });
  const agents = [claude, agent("gemini", extra)];
  vi.spyOn(desktop, "hostStatus").mockResolvedValue(localHost(agents));
  useHostsStore.setState({ hosts: [{ ...buildDb().hosts[0]!, online: true, agents }] });
  await show();
  expect(container.querySelector(".first-signed-in")?.textContent).toBe("✓ Signed in with Claude · Add another");
  await act(async () => button("Add another")!.click());
  expect(button("Sign in with Google")).toBeDefined();
  expect(container.textContent).not.toContain("✓ Signed in with Google");
});

it("opens on the library once a model is ready, and says who is signed in", async () => {
  vi.spyOn(desktop, "hostStatus").mockResolvedValue(localHost([agent("claude", { loggedIn: true, auth: "subscription" })]));
  useHostsStore.setState({ hosts: [{ id: "h", online: true, agents: [agent("claude", { loggedIn: true, auth: "subscription" })] } as unknown as AgentHost] });
  await show();
  expect(container.querySelector(".first-sign-in")).toBeNull();
  expect(container.querySelector(".library-first-edit h2")?.textContent).toBe("Make your first edit");
  expect(container.querySelector(".first-signed-in")?.textContent).toBe("✓ Signed in with Claude · Add another");
  expect(button("Quick start")).toBeUndefined();
});

it("adds another plan from the line that says who is signed in, and offers none once all three are", async () => {
  const claude = agent("claude", { loggedIn: true, auth: "subscription" });
  vi.spyOn(desktop, "hostStatus").mockResolvedValue(localHost([claude, agent("codex"), agent("gemini", { installed: false })]));
  useHostsStore.setState({ hosts: [{ id: "h", online: true, agents: [claude, agent("codex")] } as unknown as AgentHost] });
  await show();
  await act(async () => button("Add another")!.click());
  const screen = container.querySelector(".first-sign-in")!;
  expect(screen.querySelector("h2")?.textContent).toBe("Add another plan");
  expect(screen.querySelector(".first-sign-in-done")?.textContent).toBe("✓ Signed in with Claude");
  expect([...screen.querySelectorAll(".first-sign-in-choice > button")].map(b => b.textContent)).toEqual(["Sign in with ChatGPT", "Sign in with Google"]);
  await act(async () => button("Done")!.click());
  expect(container.querySelector(".first-sign-in")).toBeNull();
  expect(localStorage.getItem("scarlet.signInLater")).toBeNull();

  const all = ["claude", "codex", "gemini"].map(id => agent(id, { loggedIn: true, auth: "subscription" }));
  await act(async () => useHostsStore.setState({ hosts: [{ id: "h", online: true, agents: all } as unknown as AgentHost] }));
  expect(container.querySelector(".first-signed-in")?.textContent).toBe("✓ Signed in with Claude, ChatGPT and Google");
  expect(steps()).toEqual([]);
});

it("keeps Add another plan open while it reads the models again", async () => {
  const claude = agent("claude", { loggedIn: true, auth: "subscription" });
  const hosts = [{ id: "h", online: true, agents: [claude, agent("codex")] } as unknown as AgentHost];
  vi.spyOn(desktop, "hostStatus").mockResolvedValue(localHost([claude, agent("codex")]));
  let read!: (value: { hosts: AgentHost[] }) => void;
  const hostsRead = vi.spyOn(api, "hosts").mockReturnValueOnce(new Promise(resolve => { read = resolve; }));
  useHostsStore.setState({ hosts, load: previousHosts.load });
  await show();
  await act(async () => button("Add another")!.click());
  expect(hostsRead).toHaveBeenCalledTimes(1);
  expect(container.querySelector(".first-sign-in h2")?.textContent).toBe("Add another plan");
  await act(async () => read({ hosts }));
  expect(container.querySelector(".first-sign-in h2")?.textContent).toBe("Add another plan");
  expect(hostsRead).toHaveBeenCalledTimes(1);
});

// Last: it leaves FFmpeg reported missing for the rest of the file.
it("opens the sample project from signing in, and offers to look around until FFmpeg is there", async () => {
  vi.spyOn(desktop, "hostStatus").mockResolvedValue(localHost([agent("claude")]));
  const project = { ...buildDb().projects[0]!, id: "prj_sample", name: "Sample: Scott Kelly on bullying" };
  let made!: (value: { project: typeof project }) => void;
  const opened = vi.spyOn(api, "createSampleProject").mockReturnValue(new Promise(resolve => { made = resolve; }));
  await show();
  await act(async () => button("Try a sample project")!.click());
  expect(opened).toHaveBeenCalledTimes(1);
  // While the sample is being made the button says so beside a spinner, as the empty library's does, and can't be pressed twice.
  const making = button("Creating sample…")!;
  expect([making.disabled, making.querySelector('[role="status"]') !== null, button("Try a sample project")]).toEqual([true, true, undefined]);
  await act(async () => made({ project }));
  expect(container.querySelector(".opened")?.textContent).toBe("prj_sample");
  expect(localStorage.getItem("scarlet.signInLater")).toBe("1");

  await act(async () => root.unmount());
  root = createRoot(container);
  localStorage.clear();
  useUiStore.setState({ signInLater: false });
  // FFmpeg plays the sample. Until it is installed, signing in offers to look around instead.
  vi.spyOn(desktop, "ffmpegStatus").mockResolvedValue({ installed: false, canInstall: true });
  await show();
  await vi.waitFor(() => expect(button("Look around first")).toBeTruthy());
  expect(button("Try a sample project")).toBeUndefined();
  expect(steps()).toContainEqual({ event: "onboarding.progress", step: "video_tools_missing" });
  await act(async () => button("Look around first")!.click());
  expect(steps().at(-1)).toEqual({ event: "onboarding.progress", step: "look_around" });
});
