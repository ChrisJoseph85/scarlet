import { useEffect, useRef, useState } from "react";
import { usePopupState } from "../../lib/pageVisibility";
import { Link, useMatch } from "react-router-dom";
import { inspectSelectedModels, type RunChoice, type SelectedModelsReport, type Task } from "@scarlet/shared";
import { activeDevice } from "../../lib/client";
import { useActiveComputer } from "../../lib/activeComputer";
import { readSettings } from "../../lib/settingsSaves";
import { showsThisComputer } from "../../lib/computerApi";
import { errorMessage } from "../../lib/requestError";
import { useProjectStore } from "../../stores/project";
import { isDesktop, type AgentPick, type HostStatus } from "../../lib/desktop";
import { AGENT_LABEL, isConfiguredAgent, onlineAgents, useHostsStore } from "../../stores/hosts";
import { modelChoices, selectVisibleModel, useModelPreferences, visibleModelChoices } from "../../stores/modelPicker";
import { ModelSelectorPanel } from "./ModelSelectorPicker";
import { ModelRefreshButton, ModelRefreshFeedback, useModelRefresh } from "./ModelRefresh";
import { compactReasonLabel, describeHelperModels } from "./ModelSelectorParts";
import { ComputerIcon } from "../ui/ComputerIcon";
import { EffortDial, GaugeIcon } from "./ModelControls";
import { describeModelOptions, effortLevel, normalizeSpeedTier, supportedOptions } from "./modelOptions";
import { providerShortName } from "./subscriptionQuota";
import { useUiStore } from "../../stores/ui";
import { AgentSignIn, AgentUpdate, canSignIn, useLocalHost } from "../shell/AgentSignIn";
import { Icon } from "../ui/primitives";
import { MENU_ITEM_CLASS } from "../shell/WorkspaceNavigation";

export const PROJECT_MODEL_UNAVAILABLE = "This project’s model is unavailable. Choose another model.";
export const NO_AGENT_REASON = "Sign in with Claude, ChatGPT or Google to let Scarlet edit";

/** True when `choice` picks a different model, effort, or speed tier than `task` is currently set to run with. */
export function runChoiceDiffers(task: Pick<Task, "agent" | "model" | "effort" | "fast" | "serviceTier">, choice: RunChoice): boolean {
  if (!choice.agent) return false;
  const tier = choice.serviceTier ?? (choice.fast ? "fast" : undefined);
  const taskTier = task.serviceTier ?? (task.fast ? "fast" : undefined);
  return choice.agent !== task.agent || choice.model !== task.model || choice.effort !== task.effort || tier !== taskTier;
}

/**
 * The model choice Resume editing sends: the one picked now when any paused request would run on something else.
 * Resume picks up every paused request in the project, so each is compared, not only the one whose band was pressed.
 */
export function resumeRunChoice(tasks: readonly Pick<Task, "state" | "resumesAfterProjectStop" | "heldAfterFailures" | "startedAt" | "agent" | "model" | "effort" | "fast" | "serviceTier">[],
  choice: RunChoice | null | undefined): RunChoice | undefined {
  return choice && tasks.some(t => t.state === "queued" && (t.heldAfterFailures || t.resumesAfterProjectStop) && !t.startedAt && runChoiceDiffers(t, choice)) ? choice : undefined;
}

/** Which agent, model, effort and speed the next instruction goes to, resolved against what is online. */
export function useAgentAvailability(scope: "app" | "project" = "app") {
  const hosts = useHostsStore((s) => s.hosts);
  const customOpenaiModels = useHostsStore((s) => s.customOpenaiModels);
  const customClaudeModels = useHostsStore((s) => s.customClaudeModels);
  const customGeminiModels = useHostsStore((s) => s.customGeminiModels);
  const appModel = useUiStore((s) => s.agent);
  const projectModel = useProjectStore(s => scope === "project" ? s.current?.project.chatModel : undefined);
  const hidden = useModelPreferences((s) => s.hidden);
  const shown = useModelPreferences((s) => s.shown);
  const favorites = useModelPreferences((s) => s.favorites);
  const tuningByModel = useModelPreferences((s) => s.tuningByModel);
  return agentAvailability({ hosts, customOpenaiModels, customClaudeModels, customGeminiModels }, appModel,
    { hidden, shown, favorites, tuningByModel }, projectModel);
}

/** Read the pick when an action runs. A control that doesn't display it can skip model-list subscriptions. */
export function currentRunChoice() {
  return agentAvailability(useHostsStore.getState(), useUiStore.getState().agent, useModelPreferences.getState(),
    useProjectStore.getState().current?.project.chatModel).effective;
}

function agentAvailability(
  { hosts, customOpenaiModels, customClaudeModels, customGeminiModels }: Pick<ReturnType<typeof useHostsStore.getState>,
    "hosts" | "customOpenaiModels" | "customClaudeModels" | "customGeminiModels">,
  appModel: AgentPick,
  { hidden, shown, favorites, tuningByModel }: Pick<ReturnType<typeof useModelPreferences.getState>,
    "hidden" | "shown" | "favorites" | "tuningByModel">,
  projectModel?: AgentPick,
) {
  const pick = projectModel ?? appModel;
  const agents = onlineAgents(hosts, customOpenaiModels, customClaudeModels, customGeminiModels);
  const available = modelChoices(agents);
  const choices = visibleModelChoices(available, pick, { hidden, shown, favorites });
  // A project pinned to a local model must never silently send its next edit to a cloud provider.
  const selected = !projectModel ? selectVisibleModel(choices, pick, agents, favorites)
    : pick.model === undefined ? selectVisibleModel(choices.filter(m => m.agent === pick.agent), pick, agents)
    : choices.find(m => m.agent === pick.agent && m.model === pick.model);
  const same = pick.agent === selected?.agent && pick.model === selected?.model;
  const remembered = selected ? tuningByModel[selected.key] : undefined;
  const rawEffort = same ? pick.effort : remembered?.effort;
  const rawTier = selected
    ? normalizeSpeedTier(selected.agent, selected.profiles, same ? pick.serviceTier : remembered?.serviceTier)
    : undefined;
  const effective = selected ? {
    agent: selected.agent,
    model: selected.model,
    ...supportedOptions(selected.profiles, rawEffort, rawTier),
  } : null;
  const hasConfiguredHost = hosts.some(h => h.agents.some(isConfiguredAgent));
  // Every model a signed-in agent offers is listed, so one that offers none is one whose list couldn't be read.
  const missing = !!projectModel && !selected;
  const unavailableReason = missing ? PROJECT_MODEL_UNAVAILABLE
    : available.length ? "Show a model in Settings to start an edit"
    : agents.length ? "Couldn’t read the model list. Refresh models to try again."
    : hasConfiguredHost ? "The model is offline" : NO_AGENT_REASON;
  const needsSignIn = !missing && !agents.length && !hasConfiguredHost;
  return { pick, missing, agents, choices, selected, effective, none: !effective, unavailableReason, hasCatalog: available.length > 0, hasConfiguredHost, needsSignIn };
}

/** A grid, so that why a sign-in failed, which AgentSignIn draws after its button, is a row under the name and the button. */
function SignInRows({ agents }: { agents: HostStatus["agents"] }) {
  return agents.map((a) => (
    <div key={a.id} className="px-3 py-2 grid grid-cols-[1fr_auto] items-center gap-x-2 gap-y-1 border-t border-line/60">
      <span className="text-[13px] text-muted whitespace-nowrap">{AGENT_LABEL[a.id]}</span>
      <AgentSignIn agent={a} compact />
    </div>
  ));
}

/** Group the work affected by one sign-in problem so the picker only names that account once. */
function linkedWarnings(report: SelectedModelsReport) {
  const issues = [
    ...report.explicitHelperIssues,
    ...report.activeHelperIssues.filter(issue => !issue.explicit),
  ];
  const lines = report.signedOutProviders.map(provider => {
    const roles = issues.filter(issue => issue.agent === provider.id).map(issue => issue.roleLabel);
    const status = provider.status === "invalid_key" ? "Invalid key" : "Signed out";
    return [provider.label, status, roles.join(", ")].filter(Boolean).join(" · ");
  });
  for (const issue of issues) {
    if (!report.signedOutProviders.some(provider => provider.id === issue.agent)) lines.push(issue.message);
  }
  return lines;
}

/** True when an online host just registered and hasn't published its first assistant scan yet. */
function hasDiscoveringHost(hosts: readonly { online: boolean; agents: readonly unknown[] }[]) {
  return hosts.some((h) => h.online && h.agents.length === 0);
}

/**
 * Scarlet is still finding its models: the list of hosts hasn't arrived, a host just registered and is scanning its
 * assistants, or this computer's host hasn't reached the engine yet. That passes by itself, so nothing is marked for it.
 */
function stillConnecting(hostsReady: boolean, localHost: HostStatus | null, discoveringHost = false, remote = false) {
  if (!hostsReady || discoveringHost) return true;
  if (remote) return false;
  return (isDesktop() && !localHost?.agents.length) || (!!localHost && !localHost.connected && !localHost.error);
}

/** Nothing is signed in and nothing is on its way: the editor has a model to set up. An empty or offline catalog doesn't establish that. */
function setupNeeded(hostsReady: boolean, localHost: HostStatus | null, hasConfiguredHost: boolean, discoveringHost = false, remote = false) {
  if (discoveringHost) return false;
  if (remote) return hostsReady && !hasConfiguredHost;
  const checkingLocalAgents = isDesktop() && !localHost?.agents.length;
  return hostsReady && !checkingLocalAgents && !hasConfiguredHost && !localHost?.agents.some(isConfiguredAgent);
}

/** What the message box says to a message sent while the model button reads "Connecting…". */
export const CONNECTING_REASON = "Still connecting. Try again in a moment.";

/** True while the model button reads "Connecting…": no model is online yet and Scarlet is still finding them. */
export function useModelsConnecting({ agents, hasConfiguredHost }: Pick<ReturnType<typeof useAgentAvailability>, "agents" | "hasConfiguredHost">, localHost: HostStatus | null) {
  const hosts = useHostsStore((s) => s.hosts);
  const hostsReady = useHostsStore(s => s.status === "ready");
  const remote = Boolean(activeDevice) && !showsThisComputer();
  const discoveringHost = hasDiscoveringHost(hosts);
  return !agents.length && !setupNeeded(hostsReady, localHost, hasConfiguredHost, discoveringHost, remote)
    && stillConnecting(hostsReady, localHost, discoveringHost, remote);
}

/**
 * The selected model and effort, with model settings and local sign-in in the menu.
 * `variant="header"` draws it as a quiet header button that marks itself when no model is ready.
 * `variant="menu"` draws it as a row of a menu: "Model", then the one in use, opening the selector beside the row.
 */
export function AgentChip({ direction = "up", threadInput, variant = "chip", modelScope = "app" }: {
  direction?: "up" | "down"; threadInput?: "reply" | "answer"; variant?: "chip" | "menu" | "header" | "icon";
  modelScope?: "app" | "project";
}) {
  const inProject = !!useMatch("/p/:id/*");
  const setSetupOpen = useUiStore((s) => s.setAgentSetupOpen);
  const hosts = useHostsStore((s) => s.hosts);
  const { pick, missing, agents, choices, selected, effective, none, unavailableReason, hasCatalog, hasConfiguredHost } = useAgentAvailability(modelScope);
  const projectId = useProjectStore(s => modelScope === "project" ? s.current?.id : undefined);
  const [saveError, setSaveError] = useState("");
  const lastSave = useRef(0);
  useEffect(() => {
    lastSave.current++;
    setSaveError("");
  }, [projectId]);
  const hostsReady = useHostsStore(s => s.status === "ready");
  const tuningByModel = useModelPreferences((s) => s.tuningByModel);
  const setModelTuning = useModelPreferences((s) => s.setModelTuning);
  const setAppModel = useUiStore((s) => s.setAgent);
  const localHost = useLocalHost();
  const modelRefresh = useModelRefresh();
  const activeComputer = useActiveComputer();
  const modelSettings = useHostsStore((s) => s.modelSettings);
  const [open, setOpen] = usePopupState(false);

  useEffect(() => {
    if (!open) return;
    let active = true;
    void readSettings().then(r => {
      if (active && r?.settings) useHostsStore.getState().applyModelSettings(r.settings);
    }).catch(() => {});
    return () => { active = false; };
  }, [open]);

  const trigger = useRef<HTMLButtonElement>(null);

  const remote = Boolean(activeDevice) && !showsThisComputer();
  const remoteComputerName = remote ? activeComputer.name : undefined;
  const settingsTitle = remote ? "Model settings on this computer" : "Model settings";
  const discoveringHost = hasDiscoveringHost(hosts);
  const localAgents = remote ? [] : (localHost?.agents ?? []);

  // Live provider & selected-model status for whichever computer this workspace targets (local or linked).
  const modelReport = inspectSelectedModels({
    hosts,
    main: effective ?? (missing ? pick : undefined),
    settings: modelSettings,
    computerName: remoteComputerName,
  });
  const linkedIssues = remote && modelReport.hasScannedOnlineHost ? linkedWarnings(modelReport) : [];
  const taskModelIssues = modelReport.explicitHelperIssues.filter((i) => i.role === "task");
  const effectiveUnavailableReason = missing && modelReport.mainIssue
    ? `${modelReport.mainIssue.message} Choose another model.`
    : unavailableReason;
  const helperWarning = (() => {
    const active = modelReport.activeHelperIssues;
    const explicit = modelReport.explicitHelperIssues;
    if (active.length) {
      const explicitActive = active.filter((i) => i.explicit);
      if (explicitActive.length) return explicitActive.map((i) => i.message).join(" ");
      // Combine auto vision + hearing warnings for the same signed-out provider into one crisp sentence.
      if (active.length === 2 && active[0]!.agent && active[0]!.agent === active[1]!.agent) {
        const provider = AGENT_LABEL[active[0]!.agent];
        const where = remoteComputerName ? ` on ${remoteComputerName}` : "";
        return `${provider} is signed out${where} — Vision and Hearing aren’t available.`;
      }
      return active.map((i) => i.message).join(" ");
    }
    if (explicit.length) return explicit.map((i) => i.message).join(" ");
    if (linkedIssues.length) return `${linkedIssues.join(". ")} on ${remoteComputerName}.`;
    return undefined;
  })();

  // Installed on this computer but not signed in yet: offer the one-click sign-in.
  const needsSignIn = localAgents.filter((a) => a.installed && canSignIn(a.id) && a.loggedIn === false && !agents.some((x) => x.id === a.id));

  // Keep the per-provider controls together, out of the way until the editor asks for updates.
  const updates = localAgents.filter((a) => a.installed && a.latestVersion && canSignIn(a.id));
  const updateNote = updates.length
    ? `${updates.length === 1 ? "Update" : "Updates"} available for ${updates.map((a) => AGENT_LABEL[a.id]).join(", ")}`
    : undefined;
  const providerUpdates = open && updateNote ? {
    title: updateNote,
    rows: updates.map(a => (
      <div key={a.id} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1 border-t border-line/60 px-3.5 py-2" data-agent-update={a.id}>
        <span className="truncate text-[12.5px] text-muted">{AGENT_LABEL[a.id]}</span>
        <AgentUpdate agent={a} compact />
      </div>
    )),
  } : undefined;
  const helperNotice = open && !remote && modelReport.activeHelperIssues.length
    ? describeHelperModels(effective, agents, modelSettings ?? {}, { hosts }) : undefined;

  const needsSetup = setupNeeded(hostsReady, localHost, hasConfiguredHost, discoveringHost, remote);
  const inMenu = variant === "menu";
  const inHeader = variant === "header";
  const iconOnly = variant === "icon";
  const emptyCatalog = agents.length > 0 && !hasCatalog && !missing;
  // Linked projects always open the picker. Setup and sign-in here only affect this computer.
  const localShortcut = !remote && !open && !iconOnly;
  if (localShortcut && !agents.length && !needsSetup) {
    // The menu row and header button stay and say why no request can run. Still connecting needs nothing from the editor.
    // A host that was signed in and is offline does: the control carries the amber mark and opens sign-in, which says why.
    const connecting = stillConnecting(hostsReady, localHost, discoveringHost, remote);
    if (inMenu) return <button type="button" role="menuitem" className={`${MENU_ITEM_CLASS} text-fg`} onClick={() => setSetupOpen(true)}>
      <EffortDial level={0} />Model<span className="menu-value">{connecting ? "Connecting…" : "Offline"}</span>{!connecting && <span className="menu-dot" aria-hidden />}</button>;
    if (inHeader) {
      const warning = connecting ? undefined : "No model is ready";
      return <button type="button" className={`btn-quiet simple-model${warning ? " needs-you" : ""}`} aria-haspopup="dialog"
        aria-description={warning} title={warning ?? "Connecting to model"} onClick={() => setSetupOpen(true)}>
        <span className="truncate">{connecting ? "Connecting…" : "Offline"}</span>
        {warning && <span className="menu-dot" role="img" aria-label={warning} />}
      </button>;
    }
    return threadInput ? <button type="button" className="btn-quiet" onClick={() => setSetupOpen("models")}>Models</button> : null;
  }

  if (localShortcut && !missing && none && !emptyCatalog && (inProject || inHeader)) {
    const setUp = agents.length ? "Choose visible models" : "Set up a model";
    return inMenu
      ? <button type="button" role="menuitem" className={`${MENU_ITEM_CLASS} text-fg`} onClick={() => setSetupOpen(agents.length ? "models" : true)}>
        <EffortDial level={0} />{setUp}<span className="menu-dot" aria-hidden /></button>
      : inHeader
        ? <button type="button" className="btn-quiet simple-model needs-you" aria-haspopup="dialog"
          aria-description={unavailableReason} title={unavailableReason} onClick={() => setSetupOpen(agents.length ? "models" : true)}>
          <span className="truncate">{setUp}</span>
          <span className="menu-dot" role="img" aria-label="No model is ready" />
        </button>
      : <button type="button" className="btn-quiet" onClick={() => setSetupOpen(agents.length ? "models" : true)}>{setUp}</button>;
  }
  if (localShortcut && !missing && none && !emptyCatalog && (agents.length || !needsSignIn.length)) {
    return (
      <Link to={agents.length ? "/settings#models" : "/settings#hosts"} className="inline-flex items-center gap-1.5 rounded-full border border-warn/40 px-3 py-1.5 text-[12px] text-warn hover:bg-warn/10" title={unavailableReason}>
        <span className="size-1.5 rounded-full bg-warn" /> {agents.length ? "Choose visible models" : isDesktop() ? "Set up a model" : "No model is ready"}
      </Link>
    );
  }

  const saveProjectModel = (chatModel: AgentPick) => {
    if (!projectId) return;
    const attempt = ++lastSave.current;
    setSaveError("");
    void useProjectStore.getState().updateProject({ chatModel }, projectId).catch(error => {
      if (lastSave.current === attempt) setSaveError(`Couldn’t save this project’s model. ${errorMessage(error)}`);
    });
  };
  const setAgent = projectId ? saveProjectModel : setAppModel;
  // Switching away and back restores this project's tuning without changing the defaults for other projects.
  const tuningKey = (key: string) => projectId ? JSON.stringify([projectId, key]) : key;
  const choose = (next: Partial<typeof pick>) => {
    const base = effective ?? pick;
    const targetAgent = next.agent ?? base.agent;
    const targetModel = "model" in next ? next.model : base.model;
    const switchingModel = targetAgent !== base.agent || targetModel !== base.model;
    const choice = choices.find(m => m.agent === targetAgent && m.model === targetModel);

    if (switchingModel) {
      // Capture the outgoing model's explicit tuning before switching away if not stored yet.
      if (selected && effective && !(tuningKey(selected.key) in tuningByModel) && (effective.effort || effective.serviceTier)) {
        setModelTuning(tuningKey(selected.key), { effort: effective.effort, serviceTier: effective.serviceTier });
      }
      const remembered = choice ? tuningByModel[tuningKey(choice.key)] ?? tuningByModel[choice.key] : undefined;
      const rawEffort = "effort" in next ? next.effort : remembered?.effort;
      const rawTier = choice
        ? normalizeSpeedTier(choice.agent, choice.profiles, "serviceTier" in next ? next.serviceTier : remembered?.serviceTier)
        : next.serviceTier;
      const resolved = supportedOptions(choice?.profiles ?? [], rawEffort, rawTier, Boolean(next.serviceTier));
      setAgent({ agent: targetAgent, model: targetModel, ...resolved });
      return;
    }

    const merged = { ...base, ...next };
    const normalizedTier = choice ? normalizeSpeedTier(choice.agent, choice.profiles, merged.serviceTier) : merged.serviceTier;
    const resolved = supportedOptions(choice?.profiles ?? [], merged.effort, normalizedTier, Boolean(next.serviceTier));
    if (choice) {
      setModelTuning(tuningKey(choice.key), { effort: resolved.effort, serviceTier: resolved.serviceTier });
    }
    setAgent({ ...merged, ...resolved });
  };
  const { efforts, dialEffort, effortSummary, effortTitle, speed, speedSummary, isNonStandardSpeed } = describeModelOptions(selected, effective);
  const connecting = remote && !agents.length && stillConnecting(hostsReady, localHost, discoveringHost, remote);
  const linkedOffline = remote && !agents.length && !connecting && !needsSetup;
  const linkedState = !remote || choices.length ? undefined
    : connecting ? "Connecting…" : linkedOffline ? "Offline" : needsSetup ? "Set up a model"
    : hasCatalog && !missing ? "Choose visible models" : undefined;
  const label = selected?.name ?? linkedState ?? (missing ? "Choose model" : emptyCatalog ? "Refresh models" : "Sign in to start");
  const provider = effective && providerShortName(effective.agent);
  const modelName = provider && !label.toLowerCase().startsWith(provider.toLowerCase()) ? `${provider} · ${label}` : label;
  const details = effective ? `${modelName}. ${effortTitle}${speed ? `, speed: ${speedSummary}` : ""}` : label;
  const modelTip = [modelName, dialEffort && `${effortSummary} effort`, isNonStandardSpeed && speedSummary]
    .filter(Boolean).join(" · ");

  const unavailable = connecting ? CONNECTING_REASON : linkedOffline ? "The model is offline" : effectiveUnavailableReason;
  const warning = saveError || (missing || linkedState ? unavailable : undefined);
  const linkedWarning = remote && !connecting && !linkedOffline && (linkedIssues.length > 0 || needsSetup || missing);
  const showRefresh = !choices.length || linkedWarning;
  const needsAttention = !connecting && (none || helperWarning);
  const headerAttention = warning || helperWarning;
  const triggerTip = !selected ? (iconOnly ? "Choose model" : undefined)
    : iconOnly || inHeader ? (helperWarning ? `${modelTip}\n${helperWarning}` : modelTip)
    : effortTitle;

  return (
    <div className="relative min-w-0 max-w-full" data-log-private>
      <button
        type="button"
        ref={trigger}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={iconOnly ? "Choose model" : linkedState ?? (emptyCatalog ? "Refresh models" : `Model: ${details}. Change model, effort or speed`)}
        aria-description={warning ?? (iconOnly && selected ? details : inHeader && emptyCatalog ? effectiveUnavailableReason : inHeader ? helperWarning : undefined)}
        title={warning ?? (emptyCatalog && !iconOnly ? effectiveUnavailableReason : triggerTip)}
        onClick={() => {
          if (!open) {
            modelRefresh.clear();
            if (emptyCatalog && !iconOnly) void modelRefresh.refresh();
          }
          setOpen(!open);
        }}
        {...(inMenu && { role: "menuitem" })}
        className={inMenu ? `${MENU_ITEM_CLASS} text-fg`
          : iconOnly ? "btn-icon aria-expanded:bg-raised aria-expanded:text-fg"
          : inHeader ? `${selected && !headerAttention ? "btn-icon" : "btn-quiet"} simple-model aria-expanded:bg-raised aria-expanded:text-fg${!connecting && (none || headerAttention) ? " needs-you" : ""}`
          : `inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-full border px-3 py-1.5 text-[12px] hover:text-fg ${none && !connecting ? "border-warn/40 text-warn" : "border-line text-muted hover:border-dim"}`}
      >
        {iconOnly ? <EffortDial level={effortLevel(efforts, dialEffort?.id)} /> : inMenu ? <>
          <EffortDial level={selected ? effortLevel(efforts, dialEffort?.id) : 0} />
          {emptyCatalog ? label : <>Model<span className="menu-value truncate">{label}</span></>}
          {needsAttention && <span className="menu-dot" aria-hidden />}
        </> : inHeader ? <>
          {selected ? (
            dialEffort ? <EffortDial level={effortLevel(efforts, dialEffort.id)} size={16} /> : <GaugeIcon size={16} />
          ) : <>
            <span className="truncate">{label}</span>
            {!connecting && <span className="menu-dot" role="img" aria-label={unavailable} />}
          </>}
          {selected && headerAttention && <span className="menu-dot" role="img" aria-label={headerAttention} />}
        </> : <>
          {none && !connecting && <span className="size-1.5 rounded-full bg-warn" aria-hidden />}
          <span className="truncate">{label}</span>
          {selected ? <EffortDial level={effortLevel(efforts, dialEffort?.id)} /> : <Icon name="down" size={11} />}
        </>}
      </button>
      {open && (
        <ModelSelectorPanel trigger={trigger} setOpen={setOpen} direction={direction} besideMenu={inMenu}
          choices={choices} agents={agents} chosen={selected} resolved={effective ?? {}}
          onPick={m => choose({ agent: m.agent, model: m.model })}
          onTune={({ effort, serviceTier }) => choose({ effort, serviceTier })}
          header={remote && (
            <div
              data-model-computer={remoteComputerName}
              className="flex shrink-0 items-center justify-between gap-2 border-b border-line/60 bg-bg/60 px-3 py-1.5 text-[11.5px] text-muted"
            >
              <span className="flex min-w-0 items-center gap-1.5">
                {activeComputer.device && <ComputerIcon device={activeComputer.device} size={12} />}
                <span className="truncate">On <strong className="font-medium text-fg">{remoteComputerName}</strong></span>
              </span>
            </div>
          )}
          updates={providerUpdates}
          toolbar={
            <Link
              to="/settings#models"
              aria-label="Model settings"
              title={settingsTitle}
              onClick={() => setOpen(false)}
              className="flex size-[26px] items-center justify-center rounded-md text-muted transition-colors hover:bg-raised hover:text-fg"
            >
              <Icon name="settings" size={15} />
            </Link>
          }
        >
          {!choices.length ? (
            !linkedWarning && <p className="px-3 py-3 text-[13px] text-muted">{unavailable}</p>
          ) : (
            <>
              {helperNotice?.warn && (
                <Link
                  to="/settings#models"
                  data-model-helpers
                  data-helper-warn="true"
                  title={helperNotice.title}
                  onClick={() => setOpen(false)}
                  className="flex w-full items-center justify-between gap-2 border-t border-line/60 bg-bg/40 px-3 py-1.5 text-left text-[11.5px] text-warn transition-colors hover:bg-raised/60"
                >
                  <span className="flex min-w-0 items-center gap-1.5">
                    <span className="size-1.5 shrink-0 rounded-full bg-warn" aria-hidden />
                    <span className="truncate">{helperNotice.text}</span>
                  </span>
                  <span className="shrink-0 opacity-70"><Icon name="chevron" size={11} /></span>
                </Link>
              )}

              {!remote && taskModelIssues.map((issue) => (
                <Link
                  key={issue.taskTypeId ?? issue.roleLabel}
                  to="/settings#models"
                  data-task-model-issue={issue.taskTypeId ?? issue.roleLabel}
                  title={issue.message}
                  onClick={() => setOpen(false)}
                  className="flex w-full items-center justify-between gap-2 border-t border-line/60 bg-bg/40 px-3 py-1.5 text-left text-[11.5px] text-warn transition-colors hover:bg-raised/60"
                >
                  <span className="flex min-w-0 items-center gap-1.5">
                    <span className="size-1.5 shrink-0 rounded-full bg-warn" aria-hidden />
                    <span className="truncate">{issue.roleLabel} · {issue.modelLabel} ({compactReasonLabel(issue.reason)})</span>
                  </span>
                  <span className="shrink-0 opacity-70"><Icon name="chevron" size={11} /></span>
                </Link>
              ))}
            </>
          )}
          <SignInRows agents={needsSignIn} />
          {linkedWarning && (
            <div data-linked-warnings role="status" className="max-h-36 shrink-0 overflow-y-auto border-t border-line/60 px-3 py-2 text-[12px] text-warn break-words">
              {linkedIssues.map((line, index) => <p key={index}>{line}</p>)}
              {missing && !modelReport.signedOutProviders.some(provider => provider.id === pick.agent) && (
                <p>{modelReport.mainIssue?.message ?? "This project’s model is unavailable."}</p>
              )}
              <p className="text-muted">
                {missing && choices.length > 0 && "Choose another model. "}
                {modelReport.signedOutProviders.some(provider => provider.status === "signed_out") || (needsSetup && !linkedIssues.length)
                  ? `Sign in on ${remoteComputerName} in Scarlet’s Settings → Models & accounts.`
                  : `Check Settings → Models & accounts in Scarlet on ${remoteComputerName}.`}
              </p>
            </div>
          )}
          {(showRefresh || modelRefresh.result !== null) && (
            <div className="border-t border-line/60 px-3 py-1.5">
              {showRefresh && (
                <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
                  <ModelRefreshButton action={modelRefresh} />
                  {!choices.length && <Link to="/settings#models" title={settingsTitle} className="text-[12px] whitespace-nowrap text-muted hover:text-fg" onClick={() => setOpen(false)}>Model settings</Link>}
                </div>
              )}
              <ModelRefreshFeedback action={modelRefresh} />
            </div>
          )}
          {!remote && missing && <p role="status" className="border-t border-line/60 px-3 py-2 text-[12px] text-warn break-words">
            {modelReport.mainIssue ? `${modelReport.mainIssue.message} Choose another model.` : `${pick.model ?? AGENT_LABEL[pick.agent]} is unavailable. Choose another model.`}
          </p>}
          {saveError && <p role="alert" className="border-t border-line/60 px-3 py-2 text-[12px] text-warn">{saveError}</p>}
        </ModelSelectorPanel>
      )}
    </div>
  );
}
