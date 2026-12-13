import { useEffect } from "react";
import { agentCapabilities, type AgentAvailability, type AgentHost } from "@scarlet/shared";
import type { OnboardingStep } from "../../lib/onboarding";
import { isConfiguredAgent, useHostsStore } from "../../stores/hosts";
import { canSignIn, KEY_PROVIDER, SIGN_IN_ORDER, SignInWith, signInProvider, useLocalHost } from "../../components/shell/AgentSignIn";
import { InlineError, Loading, Spinner } from "../../components/ui/primitives";

export { SIGN_IN_ORDER };

/** A key can run edits, but it never confirms a subscription sign-in. */
export function signedInForOnboarding(agent: AgentAvailability): boolean {
  return canSignIn(agent.id) && isConfiguredAgent(agent) && agent.loggedIn === true && agent.auth !== "api_key";
}

function nameList(names: string[]): string {
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

function keyLabel(agents: AgentAvailability[]) {
  const names = SIGN_IN_ORDER.filter(id => agents.some(a => a.id === id && isConfiguredAgent(a) && a.auth === "api_key"))
    .map(id => KEY_PROVIDER[id]);
  return names.length ? `${nameList(names)} API ${names.length === 1 ? "key" : "keys"} (pay per use)` : "";
}

/** Keep a working key or local model usable while still offering browser sign-in. */
export function onboardingAccounts(hosts: AgentHost[]) {
  const agents = hosts.filter(h => h.online).flatMap(h => h.agents);
  const plans = SIGN_IN_ORDER.filter(id => agents.some(a => a.id === id && signedInForOnboarding(a)));
  const hasModel = plans.length > 0 || agents.some(a => {
    if (!isConfiguredAgent(a)) return false;
    if (!canSignIn(a.id)) return true;
    return a.auth === "api_key" && a.loggedIn && (a.models?.length || agentCapabilities(a.id).unlistedDefault);
  });
  return {
    plans: nameList(plans.map(id => signInProvider(id)!)),
    canAddPlan: plans.length < SIGN_IN_ORDER.length,
    keys: keyLabel(agents),
    hasModel,
  };
}

type PlanProps = { adding?: boolean; progress?(step: OnboardingStep): void };

/** The same plan choices are available before the first project and alongside an unsent edit. */
export function FirstSignInPlans({ adding = false, progress }: PlanProps) {
  const host = useLocalHost();
  const agents = SIGN_IN_ORDER.flatMap(id => host?.agents.filter(a => a.id === id) ?? []);
  const keys = keyLabel(agents);
  // Read the models now, so the screen gives way at once instead of on the next report.
  const signedIn = agents.some(signedInForOnboarding);
  useEffect(() => { if (signedIn) void useHostsStore.getState().load(); }, [signedIn]);
  return (
    <>
      <p>{adding ? "Scarlet can use more than one, and you pick the model for each edit." : "Scarlet edits with your own Claude, ChatGPT or Google plan."} Signing in opens your browser.</p>
      {keys && <p className="first-signed-in">{keys}</p>}
      {host?.error && <InlineError>{host.error}</InlineError>}
      <div className="first-sign-in-list">
        {!host ? <Loading /> : agents.length ? agents.map(a => signedInForOnboarding(a)
          ? <p key={a.id} className="first-sign-in-done">✓ Signed in with {signInProvider(a.id)}</p>
          : <SignInWith key={a.id} agent={a} progress={progress} />)
          : <p className="text-muted text-[13px]">Looking for Claude Code, Codex and Gemini on this computer…</p>}
      </div>
    </>
  );
}

export function FirstSignIn({ later, laterLabel, laterBusy = false, adding = false, switchingFromKey, progress }: PlanProps & {
  later(): void; laterLabel: string; laterBusy?: boolean; switchingFromKey?: boolean;
}) {
  return (
    <section className="library-first-edit first-sign-in" aria-labelledby="first-sign-in-title">
      <h2 id="first-sign-in-title">{adding ? "Add another plan" : switchingFromKey ? "Sign in with a subscription" : "Sign in to start editing"}</h2>
      <FirstSignInPlans adding={adding} progress={progress} />
      {/* While the sample is being made the button says so, as the empty library's does. */}
      <button type="button" className="first-sign-in-later" disabled={laterBusy} onClick={later}>{laterBusy ? <><Spinner className="size-3 mr-1.5 align-[-1px]" />Creating sample…</> : laterLabel}</button>
    </section>
  );
}
