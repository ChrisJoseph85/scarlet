/**
 * One-click sign-in for Claude Code, Codex, and Gemini with the user's own subscription
 * (Claude Pro/Max, ChatGPT plan, Google AI). Desktop only: the app runs the CLI's login
 * flow, opens the browser, and refreshes the agent list when it's done.
 * In a plain browser the row explains the terminal command instead.
 */
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { create } from "zustand";
import type { OnboardingStep } from "../../lib/onboarding";
import type { AgentAvailability } from "@scarlet/shared";
import { desktop, isDesktop, type AgentLoginStatus, type HostStatus } from "../../lib/desktop";
import { errorMessage, IS_MOCK } from "../../lib/client";
import { AGENT_LABEL, isConfiguredAgent, useHostsStore } from "../../stores/hosts";
import { InlineError, Spinner } from "../ui/primitives";
import { followDesktop } from "./followDesktop";
import { useUiStore } from "../../stores/ui";
import { useModelPreferences } from "../../stores/modelPicker";

type SignInAgent = "claude" | "codex" | "gemini";

export const SIGN_IN_ORDER: readonly SignInAgent[] = ["claude", "codex", "gemini"];
export const KEY_PROVIDER = { claude: "Anthropic", codex: "OpenAI", gemini: "Google" };

const SIGN_IN: Record<SignInAgent, { button: string; plan: string }> = {
  claude: { button: "Sign in with Claude", plan: "Claude Pro or Max" },
  codex: { button: "Sign in with ChatGPT", plan: "ChatGPT" },
  gemini: { button: "Sign in with Google", plan: "Google AI" },
};

/** What a sign-in button says on hover. */
const signInTitle = (id: SignInAgent) => `Uses your ${SIGN_IN[id].plan} subscription; opens your browser`;

export function canSignIn(id: string): id is SignInAgent {
  return id === "claude" || id === "codex" || id === "gemini";
}

/** What the agent is signed in with, in words. */
export function authLabel(a: AgentAvailability): string {
  if (!a.installed) return "Not installed";
  if (!isConfiguredAgent(a)) return "Not signed in";
  if (a.auth === "subscription") return a.plan ? `${capitalize(a.plan)} subscription` : "Subscription";
  if (a.auth === "api_key") return "API key (pay per use)";
  return "Signed in";
}

function capitalize(s: string) {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

// The first screen can close (including when opening the sample) before the desktop process
// reports its result. Follow only this login, even if a different account signs in meanwhile.
const watching = new Map<string, () => void>();
function followFirstLogin(agent: SignInAgent, progress: (step: OnboardingStep) => void) {
  progress("sign_in_waiting");
  const stop = followDesktop<AgentLoginStatus>(
    on => desktop.onAgentLogin(s => { if (s.agent === agent) on(s); }),
    () => desktop.agentLoginStatus(agent),
    s => {
      if (s.state === "waiting") return;
      // The catalog may arrive later. Remember the plan, leaving its model up to the live picker.
      if (s.state === "done") {
        const ui = useUiStore.getState();
        if (!ui.agentSelected && !useModelPreferences.getState().defaultProjectModel) ui.setAgent({ agent });
      }
      progress(s.state === "done" ? "signed_in" : s.state === "failed" ? "sign_in_failed" : "cancelled");
      dispose();
    },
  );
  // The desktop process times out after ten minutes. Also release the listener if its last report was lost.
  const timer = setTimeout(dispose, 11 * 60_000);
  function dispose() {
    clearTimeout(timer);
    stop();
    watching.delete(agent);
  }
  watching.set(agent, dispose);
}

/** Track (and drive) the desktop sign-in flow for one agent. */
function useAgentLogin(agent: SignInAgent, progress?: (step: OnboardingStep) => void) {
  const [status, setStatus] = useState<AgentLoginStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const attempt = useRef<Promise<AgentLoginStatus> | null>(null);

  useEffect(() => {
    setError(null);
    if (!isDesktop()) return;
    return followDesktop<AgentLoginStatus>(
      on => desktop.onAgentLogin(s => {
        if (s.agent === agent) on(s);
      }),
      async () => {
        // A quick failure can arrive before the desktop subscription finishes. Only recover
        // a terminal result for a sign-in started here, never one left over from another visit.
        const started = attempt.current;
        if (started) await started;
        const latest = await desktop.agentLoginStatus(agent);
        return latest?.state === "waiting" || (started && attempt.current === started) ? latest : null;
      },
      s => {
        setStatus(s);
        if (s.state !== "waiting") attempt.current = null;
        if (s.state === "done") void useHostsStore.getState().load();
      },
    );
  }, [agent]);

  return {
    status,
    error: error ?? (status?.state === "failed" ? status.message ?? "Sign-in failed" : null),
    waiting: status?.state === "waiting",
    async start() {
      setError(null);
      try {
        const starting: AgentLoginStatus = { agent, state: "waiting", acceptsCode: false };
        setStatus(starting);
        watching.get(agent)?.();
        attempt.current = desktop.agentLoginStart(agent);
        const initial = await attempt.current;
        // The desktop may already have sent a newer URL or a terminal result.
        setStatus(current => current === starting ? initial : current);
        if (progress) followFirstLogin(agent, progress);
      } catch (e) {
        attempt.current = null;
        progress?.("sign_in_failed");
        setStatus(null);
        setError(errorMessage(e));
      }
    },
    async cancel() {
      try {
        // The row is already visible while the desktop is still creating the session.
        const started = attempt.current;
        if (started) {
          await started;
          if (attempt.current !== started) return;
        }
        await desktop.agentLoginCancel(agent);
      } catch (e) {
        // The app couldn't be told to stop, so it reports nothing either. The row goes back to its button and says
        // why, instead of waiting on a sign-in nobody is finishing.
        setStatus(null);
        setError(errorMessage(e));
      }
    },
    async submitCode(code: string) {
      setError(null);
      try {
        await desktop.agentLoginCode(agent, code);
      } catch (e) {
        setError(errorMessage(e));
      }
    },
  };
}

/** Opens the Node.js download page, which Claude Code and Codex need to install. */
function GetNodeButton({ onError }: { onError(message: string): void }) {
  return <button type="button" className="underline" onClick={() => void desktop.openUrl("https://nodejs.org/en/download").catch(e => onError(errorMessage(e)))}>Get Node.js</button>;
}

function InstallAgent({ agent }: { agent: SignInAgent }) {
  const [busy, setBusy] = useState(false);
  const [needsNode, setNeedsNode] = useState(false);
  const [error, setError] = useState("");

  const install = async () => {
    setBusy(true);
    setError("");
    try {
      setNeedsNode(await desktop.agentInstall(agent) === "needsNode");
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-1 text-[12px] min-w-0 max-w-full">
      {needsNode && <p>Install Node.js LTS, then return here to finish.
        {" "}<GetNodeButton onError={setError} />
      </p>}
      <button type="button" className="btn-ghost" disabled={busy} onClick={() => void install()}>
        {busy ? <><Spinner className="size-3" /> Installing…</> : `Install ${AGENT_LABEL[agent]}`}
      </button>
      <InlineError>{error}</InlineError>
    </div>
  );
}

type UpdateCandidate = AgentAvailability & { id: SignInAgent };
type UpdateResult = { done?: string; error?: string };
type UpdateQueue = {
  individual: SignInAgent[];
  pending: SignInAgent[];
  total: number;
  results: Partial<Record<SignInAgent, UpdateResult>>;
};

// Individual updates run independently. Only “Update all” queues its offers in order.
// Keep both across the picker and Settings, even when the editor closes either one.
const useUpdateQueue = create<UpdateQueue>(() => ({ individual: [], pending: [], total: 0, results: {} }));

function hasUpdate(agent: AgentAvailability): agent is UpdateCandidate {
  return agent.installed && !!agent.latestVersion && canSignIn(agent.id);
}

async function updateProviders(agents: UpdateCandidate[]) {
  const { individual, pending } = useUpdateQueue.getState();
  // Reserve the offers synchronously so a double click or another view can't start the same update.
  const offers = agents.filter(a => !individual.includes(a.id) && !pending.includes(a.id));
  if (!offers.length) return;
  const batch = offers.length > 1;
  if (batch) {
    if (pending.length) return;
    useUpdateQueue.setState({ pending: offers.map(a => a.id), total: offers.length });
  } else {
    useUpdateQueue.setState({ individual: [...individual, offers[0]!.id] });
  }
  for (const { id, version } of offers) {
    let result: UpdateResult;
    try {
      const after = await desktop.agentUpdate(id);
      result = { done: after && after !== version ? `Updated to ${after}` : "Already up to date" };
    } catch (e) {
      result = { error: errorMessage(e) };
    }
    useUpdateQueue.setState(({ individual, pending, results }) => ({
      individual: individual.filter(other => other !== id),
      pending: pending.filter(other => other !== id),
      results: { ...results, [id]: result },
    }));
  }
}

export function UpdateAllProviders({ agents }: { agents: AgentAvailability[] }) {
  const { individual, pending, total } = useUpdateQueue();
  const available = agents.filter(hasUpdate).filter(a => !individual.includes(a.id));
  if (pending.length) {
    return <span className="px-3 text-[12px] text-muted" role="status">Updating {total - pending.length + 1} of {total}…</span>;
  }
  if (available.length < 2) return null;
  return (
    <button type="button" className="btn-quiet py-0.5"
      onClick={() => void updateProviders(available)}>Update all</button>
  );
}

/** Show the result on the row that received it, without replaying old messages when Settings reopens. */
export function AgentUpdate({ agent, compact = false }: { agent: AgentAvailability; compact?: boolean }) {
  const { individual, pending, results } = useUpdateQueue();
  const [previous] = useState(results);
  if (!isDesktop() || IS_MOCK || !agent.installed || !canSignIn(agent.id)) return null;
  const id = agent.id;
  const position = pending.indexOf(id);
  if (position > 0) return <span className="text-[12px] text-muted" role="status">Queued</span>;
  const busy = position === 0 || individual.includes(id);
  const result = results[id];
  const { done, error } = !busy && result && result !== previous[id] ? result : {};
  const update = () => {
    if (hasUpdate(agent)) void updateProviders([agent]);
  };

  const title = agent.version && `${AGENT_LABEL[id]} ${agent.version} is installed`;
  if (compact) {
    const control = busy
      ? <span className="flex items-center gap-1.5 text-[12px] text-muted" role="status"><Spinner className="size-3" /> Updating…</span>
      : agent.latestVersion
        ? <button type="button" className="btn-quiet py-0.5" title={title} onClick={update}>Update to {agent.latestVersion}</button>
        : <span className="text-[12px] text-muted" role="status">{done}</span>;
    return <>{control}{error && <div className="col-span-full min-w-0 wrap-anywhere"><InlineError>{error}</InlineError></div>}</>;
  }
  if (busy) return <div className="flex items-center gap-2 text-[12px] text-muted" role="status"><Spinner className="size-3" /> Updating {AGENT_LABEL[id]}…</div>;
  return (
    <div className="space-y-1 text-[12px]">
      {agent.latestVersion ? (
        <div className="flex items-center gap-2">
          <span className="text-muted">Version {agent.latestVersion} is available</span>
          <button type="button" className="btn-quiet py-0.5" title={title} onClick={update}>
            Update
          </button>
        </div>
      ) : done && <div className="text-muted" role="status">{done}</div>}
      <InlineError>{error}</InlineError>
    </div>
  );
}

/** A sign-in under way: the browser has the next step. Claude and Gemini can hand back a code to paste instead. */
function LoginWaiting({ id, login, compact }: { id: SignInAgent; login: ReturnType<typeof useAgentLogin>; compact: boolean }) {
  const [code, setCode] = useState("");
  const [showCode, setShowCode] = useState(id === "gemini");
  return (
    <div className={`space-y-1.5 min-w-0 max-w-full${compact ? " col-span-full" : ""}`}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px]">
        <span className="inline-flex items-center gap-2 min-w-0">
          <Spinner className="size-3" />
          <span className="text-muted">Finish signing in in your browser…</span>
        </span>
        {login.status?.url && !compact && (
          <button className="btn-quiet py-0.5" onClick={() => void desktop.openUrl(login.status!.url!).catch(() => undefined)}>
            Open page again
          </button>
        )}
        <button className="btn-quiet py-0.5" onClick={() => void login.cancel()}>
          Cancel
        </button>
      </div>
      {id === "gemini" && login.status?.acceptsCode && <p className="text-[12px] text-muted">If Google shows a code, paste it here.</p>}
      {(!compact || id === "gemini") && login.status?.acceptsCode && (
        showCode ? (
          <form
            className="flex items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (code.trim()) void login.submitCode(code.trim());
            }}
          >
            <input className="field font-mono flex-1 min-w-0 py-1" aria-label="Authorization code" autoComplete="off" spellCheck={false}
              placeholder={id === "gemini" ? "Authorization code" : "Paste the code from the browser"}
              value={code} onChange={(e) => setCode(e.target.value)} autoFocus />
            <button className="btn-primary py-1" disabled={!code.trim()}>
              Submit
            </button>
          </form>
        ) : (
          <button className="btn-quiet py-0.5 text-[11.5px]" onClick={() => setShowCode(true)}>
            Browser showed a code instead?
          </button>
        )
      )}
      <InlineError>{login.error}</InlineError>
    </div>
  );
}

/**
 * The sign-in control for one agent. `compact` renders just the button, its
 * progress and why a sign-in failed, for menus; the full row adds the fallback
 * link and code box. A menu's row is a grid of the agent's name and this
 * control: the reason is a row of that grid by itself, under both.
 */
export function AgentSignIn({ agent, compact = false }: { agent: AgentAvailability; compact?: boolean }) {
  const id = agent.id as SignInAgent;
  const login = useAgentLogin(id);

  if (!agent.installed) {
    return compact || !isDesktop() || IS_MOCK ? null : <InstallAgent agent={id} />;
  }

  const start = () => void login.start();

  if (login.waiting) return <LoginWaiting id={id} login={login} compact={compact} />;

  const signedIn = isConfiguredAgent(agent) && agent.auth !== "api_key";
  if (signedIn) {
    if (compact) return null;
    return (
      <div className="min-w-0 max-w-full">
        <button type="button" className="btn-quiet py-0.5" title="Open your browser to switch accounts or sign in again" onClick={start}>
          Switch account
        </button>
        <InlineError>{login.error}</InlineError>
      </div>
    );
  }

  const onApiKey = isConfiguredAgent(agent) && agent.auth === "api_key";
  const button = (
    <button className={onApiKey ? "btn-quiet py-0.5" : "btn-primary py-1"} title={signInTitle(id)} onClick={start}>
      {onApiKey && id !== "codex" ? "Use my subscription instead" : SIGN_IN[id].button}
    </button>
  );
  // In a menu the reason has the row's whole width and wraps anywhere. Beside the button it took the width from the
  // agent's name, and what a CLI printed last holds the sign-in address, which has no place to break.
  if (compact) return <>{button}{login.error && <div className="col-span-full min-w-0 wrap-anywhere"><InlineError>{login.error}</InlineError></div>}</>;
  return (
    <div className="space-y-1 min-w-0 max-w-full">
      {button}
      <InlineError>{login.error}</InlineError>
    </div>
  );
}

/**
 * The first screen's button for one agent: one press installs its command-line tool when this computer lacks it, then
 * signs in, so a new editor doesn't meet an Install step first. Claude Code and Codex install with npm, so a computer
 * without Node.js says how to get it.
 */
export function SignInWith({ agent, progress }: { agent: AgentAvailability; progress?: (step: OnboardingStep) => void }) {
  const id = agent.id as SignInAgent;
  const login = useAgentLogin(id, progress);
  const [installing, setInstalling] = useState(false);
  const [needsNode, setNeedsNode] = useState(false);
  const [error, setError] = useState("");

  const press = async () => {
    setError("");
    setNeedsNode(false);
    progress?.("sign_in_started");
    if (!agent.installed) {
      setInstalling(true);
      progress?.("install_started");
      try {
        if (await desktop.agentInstall(id) === "needsNode") {
          progress?.("needs_node");
          return setNeedsNode(true);
        }
      } catch (e) {
        progress?.("install_failed");
        return setError(errorMessage(e));
      } finally {
        setInstalling(false);
      }
    }
    void login.start();
  };

  if (login.waiting) return <div className="first-sign-in-waiting"><LoginWaiting id={id} login={login} compact={false} /></div>;
  return (
    <div className="first-sign-in-choice">
      <button type="button" className="btn-ghost" disabled={installing} title={signInTitle(id)} onClick={() => void press()}>
        {installing ? <><Spinner className="size-3" /> Installing {AGENT_LABEL[id]}…</> : SIGN_IN[id].button}
      </button>
      {needsNode && <p className="text-[12px] text-muted">{AGENT_LABEL[id]} needs Node.js. Install it, then press {SIGN_IN[id].button} again.
        {" "}<GetNodeButton onError={setError} />
      </p>}
      <InlineError>{error || login.error}</InlineError>
    </div>
  );
}

/** Who a configured agent signs in with, as its button says it: Claude, ChatGPT or Google. */
export function signInProvider(id: string): string | undefined {
  return canSignIn(id) ? SIGN_IN[id].button.replace(/^Sign in with /, "") : undefined;
}

// The model picker, composer and account cards all follow the same native host.
// Share its live report only while listening, so a later visit starts with a fresh read.
let localHost: HostStatus | null = null;
let stopHost: (() => void) | undefined;
let hostUnavailable = false;
const hostListeners = new Set<() => void>();
function subscribeHost(listener: () => void) {
  if (!isDesktop()) return () => {};
  hostListeners.add(listener);
  // A later card can retry a failed registration or initial read without closing the editor.
  if (hostUnavailable) {
    stopHost?.();
    stopHost = undefined;
    hostUnavailable = false;
  }
  stopHost ??= followDesktop<HostStatus>(on => desktop.onHostStatus(on), () => desktop.hostStatus(), status => {
    localHost = status;
    hostUnavailable = false;
    for (const notify of hostListeners) notify();
  }, () => { hostUnavailable = true; });
  return () => {
    hostListeners.delete(listener);
    if (hostListeners.size) return;
    stopHost?.();
    stopHost = undefined;
    localHost = null;
    hostUnavailable = false;
  };
}

/** This desktop app's own agent host, live (null in a browser or until it reports). */
export function useLocalHost(): HostStatus | null {
  return useSyncExternalStore(subscribeHost, () => localHost, () => null);
}
