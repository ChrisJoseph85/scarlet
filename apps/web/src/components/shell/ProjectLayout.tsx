import { lazy, Suspense, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { isAsideTask, ScarletApiError, type LinkedDevicesView, type TrashedProject } from "@scarlet/shared";
import { hasInitialTimeline } from "@scarlet/timeline";
import { Link, Outlet, useLocation, useNavigate, useParams } from "react-router-dom";
import { activeDevice, api, errorMessage } from "../../lib/client";
import { deviceName, projectDevice, rememberDevice } from "../../lib/deviceScope";
import { cachedComputer, deviceCall, devicesAvailable, reconnectDevice, useFileSends } from "../../lib/linkedDevices";
import { loadRemoteSnapshot } from "../../lib/remoteSnapshot";
import { restoreLinkedExport } from "../../lib/exportJobs";
import { useHotkeys } from "../../lib/hotkeys";
import { matchesShortcut, matchesShortcutRelease } from "../../stores/shortcuts";
import { PageCovered } from "../../lib/pageVisibility";
import { player } from "../../lib/player";
import { leaveProject, reconnectRealtime } from "../../lib/realtime";
import { clearAttachmentPreviews } from "../../lib/attachmentKinds";
import { onFlushSaves } from "../../lib/pendingSaves";
import { saveVersionPlace } from "../../stores/versionPlaces";
import { rememberPlace, rememberProject } from "../../lib/updatePlace";
import { resumeImports } from "../media/UploadDropzone";
import { usePlayerStore } from "../../stores/player";
import { useProjectStore } from "../../stores/project";
import { useUiStore } from "../../stores/ui";
import { DialogSurface, EmptyState, ErrorState, InlineError, Loading, Modal } from "../ui/primitives";
import { ProjectDeskContext } from "./ProjectDeskContext";
import { LibraryOpen } from "./openFromLibrary";
import { BootSplash, startup } from "./BootSplash";
import { DesktopAgents } from "./DesktopSettings";
import { useAgentAvailability } from "../agent/AgentChip";
import { useHostsStore } from "../../stores/hosts";
import { recordOnboarding } from "../../lib/onboarding";
import { FirstSignInPlans, signedInForOnboarding } from "../../pages/projects/FirstSignIn";
import { ModelSettings } from "./ModelSettings";
import { ProviderSettings } from "./ProviderSettings";
import { ProjectSettingsDrawer } from "./ProjectSettingsDrawer";
import { desktop } from "../../lib/desktop";
import { RemoteReconnectView, type RemoteReconnectStatus } from "./RemoteReconnectView";
import { SendingProjectView } from "./SendingProjectView";

const SkillCreator = lazy(async () => ({ default: (await import("../../pages/SkillEditorPage")).SkillEditorPage }));

/** How often the editor's place in the project is written down. A quit loses at most this much of where they got to. */
const PLACE_EVERY_MS = 2000;

/** A newly discovered API key isn't confirmation of the browser sign-in the editor requested. */
function DraftSignIn({ onReady }: { onReady(): void }) {
  const agent = useAgentAvailability("project").effective?.agent;
  const ready = useHostsStore(s => !!agent && s.hosts.some(h => h.online &&
    h.agents.some(a => a.id === agent && signedInForOnboarding(a))));
  useEffect(() => { if (ready) onReady(); }, [ready, onReady]);
  return <div className="text-center text-[13px] leading-relaxed text-muted">
    <FirstSignInPlans progress={recordOnboarding} />
    <p className="mt-5">Your draft will be here for you to review and send.</p>
  </div>;
}

function TrashedProjectView({ project }: { project: TrashedProject }) {
  const [restoring, setRestoring] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function restore() {
    setRestoring(true);
    setError(null);
    try {
      await api.restoreProject(project.id);
    } catch (err) {
      // Another window may already have restored the project, or it may have expired.
      if (!(err instanceof ScarletApiError && err.status === 404)) {
        setError(errorMessage(err));
        setRestoring(false);
        return;
      }
    }
    const store = useProjectStore.getState();
    void store.loadList();
    if (store.trashedProject?.id === project.id) await store.load(project.id);
  }

  return (
    <EmptyState icon="trash" title="This project is in Trash" body={`Restore “${project.name}” to open it here.`}
      action={<>
        <Link className="btn-quiet" to="/">Projects</Link>
        <button className="btn-primary" disabled={restoring} onClick={restore}>
          {restoring ? "Restoring…" : "Restore project"}
        </button>
        <InlineError>{error}</InlineError>
      </>}
    />
  );
}

/** A 404 from a reachable remote computer means the project itself is gone, not a connection drop. */
function isRemoteConnectivityError(errorStatus: number | null, errorCode: string | null, error: string | null): boolean {
  if ((errorStatus === 404 || errorCode === "not_found") && !/Linked computer/i.test(error ?? "")) return false;
  return true;
}

function useRemoteReconnect(args: {
  deviceId: string;
  projectId: string;
  active: boolean;
  loadStatus: "idle" | "loading" | "ready" | "error";
  errorCode: string | null;
  errorStatus: number | null;
  reload: () => Promise<void>;
}) {
  const { deviceId, projectId, active, loadStatus, errorCode, errorStatus, reload } = args;
  const [status, setStatus] = useState<RemoteReconnectStatus>("connecting");
  const [hostName, setHostName] = useState(() => (deviceId ? deviceName(deviceId) : ""));
  const [lastSeen, setLastSeen] = useState<string | undefined>();
  const [authURL, setAuthURL] = useState<string | undefined>();
  const [detail, setDetail] = useState<string | undefined>();
  const [retrying, setRetrying] = useState(false);
  const [feedback, setFeedback] = useState("");
  const reloadRef = useRef(reload);
  reloadRef.current = reload;

  useEffect(() => {
    setStatus("connecting");
    setHostName(deviceId ? deviceName(deviceId) : "");
    setLastSeen(undefined);
    setAuthURL(undefined);
    setDetail(undefined);
    setFeedback("");
  }, [deviceId, projectId]);

  useEffect(() => {
    if (!feedback) return;
    const timer = window.setTimeout(() => setFeedback(""), 5000);
    return () => window.clearTimeout(timer);
  }, [feedback]);

  const applyView = useCallback((view: LinkedDevicesView): { online: boolean; nextDelayMs?: number } => {
    view.peers.forEach(rememberDevice);
    const peer = view.peers.find(p => p.id === deviceId);
    if (peer?.name) setHostName(peer.name);
    setLastSeen(peer?.lastSeen);
    setAuthURL(view.authURL);
    if (view.state === "off" || view.state === "unavailable") {
      setStatus("off");
      setDetail(undefined);
      return { online: false };
    }
    if (view.state === "signingIn") {
      setStatus("signingIn");
      setDetail(undefined);
      return { online: false, nextDelayMs: 2000 };
    }
    if (view.state === "starting") {
      setStatus("reconnecting");
      setDetail("Starting connection to your other computers…");
      return { online: false, nextDelayMs: 1500 };
    }
    if (!peer) {
      setStatus("removed");
      setDetail(undefined);
      return { online: false };
    }
    if (peer.status === "reconnecting") {
      setStatus("reconnecting");
      setDetail(undefined);
      return { online: false, nextDelayMs: 1500 };
    }
    if (!peer.online) {
      setStatus("offline");
      setDetail(undefined);
      return { online: false, nextDelayMs: 3500 };
    }
    setStatus("reconnecting");
    setDetail(undefined);
    return { online: true, nextDelayMs: 2500 };
  }, [deviceId]);

  // Whenever the initial remote load fails due to connectivity, inspect device link state and keep retrying cleanly.
  useEffect(() => {
    if (!active || !deviceId || loadStatus !== "error") return;
    let live = true;
    let timer: number | undefined;
    let tries = 0;
    let offlinePolls = 0;
    let wasNotOnline = false;

    const fallbackState = () => {
      if (errorCode === "devices_off") { setStatus("off"); return undefined; }
      if (errorStatus === 404) { setStatus("removed"); return undefined; }
      setStatus(errorCode === "device_offline" ? "offline" : "reconnecting");
      return 3500;
    };

    const probe = async () => {
      if (!live) return;
      if (!devicesAvailable) {
        const delay = fallbackState();
        if (live && delay) {
          timer = window.setTimeout(() => {
            if (!live) return;
            reconnectRealtime();
            void reloadRef.current();
          }, delay);
        }
        return;
      }
      try {
        // After a failed dial, the engine holds a computer offline for 30 s unless reconnect clears it.
        // Periodically nudge reconnect while waiting on this screen so a waking computer reconnects promptly.
        const nudge = wasNotOnline && offlinePolls > 0 && offlinePolls % 2 === 0;
        const view = nudge
          ? await reconnectDevice(deviceId).catch(() => deviceCall<LinkedDevicesView>(""))
          : await deviceCall<LinkedDevicesView>("");
        if (!live) return;
        const { online, nextDelayMs } = applyView(view);
        if (online) {
          if (wasNotOnline) {
            reconnectRealtime();
            void reloadRef.current();
            return;
          }
          // Wait briefly on repeated attempts so a transient dial failure doesn't spin in a tight loop.
          const wait = tries === 0 ? 1500 : Math.min(5000, 2000 + tries * 1000);
          tries++;
          timer = window.setTimeout(() => {
            if (!live) return;
            reconnectRealtime();
            void reloadRef.current();
          }, wait);
          return;
        }
        wasNotOnline = true;
        offlinePolls++;
        if (nextDelayMs) {
          timer = window.setTimeout(() => void probe(), nextDelayMs);
        }
      } catch {
        if (!live) return;
        const delay = fallbackState();
        if (delay) timer = window.setTimeout(() => void probe(), delay);
      }
    };

    void probe();
    return () => {
      live = false;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [active, deviceId, loadStatus, errorCode, errorStatus, applyView]);

  const tryNow = useCallback(async () => {
    if (!deviceId || retrying) return;
    setRetrying(true);
    setFeedback("");
    try {
      if (!devicesAvailable) {
        reconnectRealtime();
        await reloadRef.current();
        return;
      }
      const view = await reconnectDevice(deviceId);
      if (view.state === "signingIn" && view.authURL) {
        applyView(view);
        await desktop.openUrl(view.authURL);
        setFeedback("Finish signing in in your browser.");
        return;
      }
      const { online } = applyView(view);
      if (online) {
        reconnectRealtime();
        await reloadRef.current();
      } else {
        setFeedback("Still offline");
      }
    } catch (err) {
      setFeedback(errorMessage(err));
    } finally {
      setRetrying(false);
    }
  }, [deviceId, retrying, applyView]);

  const signIn = useCallback(async () => {
    if (!deviceId || retrying) return;
    setRetrying(true);
    setFeedback("");
    try {
      if (authURL) {
        await desktop.openUrl(authURL);
        setFeedback("Finish signing in in your browser.");
      } else {
        const view = await reconnectDevice(deviceId);
        applyView(view);
        if (view.authURL) {
          await desktop.openUrl(view.authURL);
          setFeedback("Finish signing in in your browser.");
        }
      }
    } catch (err) {
      setFeedback(errorMessage(err));
    } finally {
      setRetrying(false);
    }
  }, [deviceId, retrying, authURL, applyView]);

  return { status, hostName, lastSeen, detail, retrying, feedback, tryNow, signIn };
}

export function ProjectLayout({ tabbed = false }: { tabbed?: boolean }) {
  const { id = "" } = useParams();
  const prepared = useContext(LibraryOpen);
  const covered = useContext(PageCovered);
  const cache = useContext(ProjectDeskContext)?.cache;
  const load = useProjectStore((s) => s.load);
  const status = useProjectStore((s) => s.status);
  const error = useProjectStore((s) => s.error);
  const errorStatus = useProjectStore((s) => s.errorStatus);
  const errorCode = useProjectStore((s) => s.errorCode);
  const currentId = useProjectStore(s => s.current?.id);
  const opened = !!id && currentId === id;
  // Only hold an editor that was actually on screen in this desk. A cold open, error or unrelated route
  // must never bring back a previous project's content.
  const shown = useRef<string>(undefined);
  const switching = tabbed && !!currentId && currentId === shown.current && !opened && status !== "error";
  const editorId = switching ? currentId : id;
  useLayoutEffect(() => {
    if (!switching) shown.current = opened ? id : undefined;
  }, [switching, opened, id]);
  const editor = useRef<HTMLDivElement>(null);
  // Inert stops clicks and focus. Window-level editing shortcuts must also leave the outgoing project alone.
  useLayoutEffect(() => {
    if (!tabbed || covered) return;
    const guard = (event: KeyboardEvent) => {
      if (!editor.current?.hasAttribute("inert")) return;
      if (editor.current.closest(".project-desk-body[data-grid]") && matchesShortcut(event, "playPause")) return;
      if (event.target instanceof Element && event.target.closest('.project-tabs, .project-grid-stage, [role="menu"]')
        && !event.metaKey && !event.ctrlKey && !event.altKey
        && ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "Delete", "Escape", "Enter", " "].includes(event.key)) return;
      event.stopImmediatePropagation();
    };
    window.addEventListener("keydown", guard, true);
    return () => window.removeEventListener("keydown", guard, true);
  }, [tabbed, covered]);
  const projectLoad = useProjectStore(s => s.current?.id === id ? s.current?.loadRevision : undefined);
  const reviewStatus = useProjectStore(s => s.current?.reviewStatus);
  const reviewError = useProjectStore(s => s.current?.reviewError);
  const trashedProject = useProjectStore((s) => s.trashedProject);
  const navigate = useNavigate();
  const location = useLocation();
  const remoteDevice = activeDevice || projectDevice(location.pathname, location.search);
  const remoteSnapshot = useMemo(
    () => (remoteDevice && id && !opened ? loadRemoteSnapshot(remoteDevice, id) : null),
    [remoteDevice, id, opened],
  );
  const remoteConnectivity = !!remoteDevice && !switching && !opened && trashedProject?.id !== id
    && (status !== "error" || isRemoteConnectivityError(errorStatus, errorCode, error));
  const remoteReconnect = useRemoteReconnect({
    deviceId: remoteDevice,
    projectId: id,
    active: remoteConnectivity,
    loadStatus: status,
    errorCode,
    errorStatus,
    reload: () => load(id),
  });
  // Footage this computer is still sending to the project on the other one. A project with no requests or edits yet has
  // nothing to work on until it arrives, so the window shows the sending instead. Transcription tasks started for
  // already-arrived files are background preparation, not editor requests, so multi-file sends stay on the sending view.
  const sends = useFileSends(!!remoteDevice).filter(s => s.projectId === id && s.destination === remoteDevice);
  const fresh = useProjectStore(s => s.current?.id === id
    && hasInitialTimeline(s.current.project)
    && !s.current.tasks.some(t => t.kind !== "transcribe" && !isAsideTask(t))
    && !s.current.changes.length);
  const projectName = useProjectStore(s => s.current?.id === id ? s.current.project.name : "");
  const media = useProjectStore(s => s.current?.id === id ? s.current.media : undefined);
  const query = new URLSearchParams(location.search);
  const creatingSkill = query.has("createSkill");
  const backToEdit = () => {
    const next = new URLSearchParams(location.search);
    next.delete("createSkill");
    void navigate({ pathname: location.pathname, search: next.toString(), hash: location.hash }, { replace: true });
  };
  const setup = useUiStore((s) => s.agentSetupOpen);
  const setupTitle = setup === "models" ? "Choose models" : setup === "send" ? "Sign in to send"
    : setup === "subscription" ? "Sign in with a subscription" : "Sign in";
  const wsStatus = useUiStore((s) => s.wsStatus);
  const closeSetup = () => {
    const ui = useUiStore.getState();
    ui.setAgentSetupOpen(false);
    if (ui.agentDraft.trim()) ui.focusComposer();
  };
  const showingSending = opened && sends.length > 0 && fresh;
  useEffect(() => { if (setup || creatingSkill || showingSending) player.pause(); }, [setup, creatingSkill, showingSending]);

  // If an already-opened remote project loses its live socket (e.g. peer slept/restarted), gently nudge reconnectDevice
  // so Scarlet clears any 30 s offline cooldown and re-establishes the live socket automatically.
  useEffect(() => {
    if (!opened || !remoteDevice || !devicesAvailable || wsStatus !== "closed") return;
    let live = true;
    const nudge = async () => {
      try {
        const view = await reconnectDevice(remoteDevice);
        if (!live) return;
        if (view.peers.some(p => p.id === remoteDevice && p.online)) {
          reconnectRealtime();
        }
      } catch { /* retry on next tick */ }
    };
    const timer = window.setInterval(() => void nudge(), 15_000);
    return () => { live = false; window.clearInterval(timer); };
  }, [opened, remoteDevice, wsStatus]);

  // Restore a visited tab before the first paint of its selected tab button.
  useLayoutEffect(() => {
    if (id && !prepared?.claim(id)) void (switching ? load(id, 0, { workspace: cache?.forProject(id).workspace }) : load(id));
    return () => {
      leaveProject(id);
      clearAttachmentPreviews(id);
    };
  }, [id, load]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const release = () => useUiStore.getState().setVoiceHold(false);
    window.addEventListener("blur", release);
    return () => {
      window.removeEventListener("blur", release);
      release();
    };
  }, [id]);

  // Scarlet reopens the project that was on screen when it closed. The library forgets it once it is shown: this
  // view also unmounts while the engine restarts or the app quits, which must not forget the project.
  useEffect(() => {
    if (!opened || !id || covered) return;
    rememberProject(id);
    rememberPlace();
  }, [opened, id, projectLoad, covered]);
  useEffect(() => {
    if (!opened || !id) return;
    restoreLinkedExport(id);
    void resumeImports(id, useProjectStore.getState().current?.media ?? []);
  }, [opened, id, projectLoad]);

  // Where the editor is in it is kept as they go, and as the window goes away: Scarlet can close without a word.
  useEffect(() => {
    if (!opened || !id || covered) return;
    const stop = onFlushSaves(() => { rememberPlace(); saveVersionPlace(); });
    const every = window.setInterval(rememberPlace, PLACE_EVERY_MS);
    const leaving = () => { if (document.visibilityState === "hidden") rememberPlace(); };
    window.addEventListener("pagehide", rememberPlace);
    document.addEventListener("visibilitychange", leaving);
    return () => {
      stop();
      window.clearInterval(every);
      window.removeEventListener("pagehide", rememberPlace);
      document.removeEventListener("visibilitychange", leaving);
    };
  }, [opened, id, covered]);

  // A playhead, pinned transcript span and draft belong to one project.
  useLayoutEffect(() => () => {
    saveVersionPlace();
    usePlayerStore.setState({ time: 0, duration: 0, playing: false, rate: 1 });
    useUiStore.getState().openDraft(null);
    // Project settings left open by a shortcut to another page would be open again on the way back, or on the next project.
    useUiStore.setState({ agentSetupOpen: false, projectSettingsOpen: false, composerFocus: 0 });
  }, [editorId]);

  // Hold V (customizable): push-to-talk. Whoever owns the voice (composer or the item in focus) listens.
  useHotkeys(
    (e) => {
      const ui = useUiStore.getState();
      if (matchesShortcut(e, "voiceHold")) {
        if (!e.repeat) ui.setVoiceHold(true);
        e.preventDefault();
      }
    },
    (e) => {
      if (matchesShortcutRelease(e, "voiceHold")) useUiStore.getState().setVoiceHold(false);
    },
  );

  // A note's link shows the edit history, so it waits for it.
  const needsHistory = query.has("note");
  const failed = trashedProject?.id === id || (status === "error" && !opened);
  const waiting = failed ? null : !opened ? "Opening project…" : needsHistory && reviewStatus === "loading" ? "Loading edit history…" : null;
  // Fallback screens (opening a project, Trash, errors) still need the macOS top drag strip so the window moves and
  // back links stay clear of the traffic lights.
  const withDragStrip = (content: ReactNode) => (
    <div className="flex-1 min-h-0 flex flex-col">
      <div className="window-drag-strip" data-tauri-drag-region="deep" aria-hidden />
      <div className="flex-1 min-h-0 overflow-y-auto">{content}</div>
    </div>
  );
  // A project hosted on another computer shows the last remembered state greyed out with Reconnecting and a way back
  // to Projects instead of hanging on the generic startup splash or dropping straight into a blank error page.
  if (remoteConnectivity) {
    startup.done = true;
    return (
      <RemoteReconnectView
        deviceId={remoteDevice}
        deviceName={remoteReconnect.hostName}
        projectId={id}
        status={remoteReconnect.status}
        snapshot={remoteSnapshot}
        lastSeen={remoteReconnect.lastSeen}
        detail={remoteReconnect.detail}
        retrying={remoteReconnect.retrying}
        feedback={remoteReconnect.feedback}
        onTryNow={() => void remoteReconnect.tryNow()}
        onSignIn={() => void remoteReconnect.signIn()}
        onGoToProjects={() => rememberProject(null)}
      />
    );
  }
  // Scarlet reopening its last project is still starting, so the startup screen stays up until the project can show
  // or says why it can't. A project opened after that waits under a line of its own.
  if (waiting && !switching) return startup.done ? withDragStrip(<Loading label={waiting} />) : <BootSplash />;
  startup.done = true;
  if (trashedProject?.id === id) return withDragStrip(<TrashedProjectView key={id} project={trashedProject} />);
  // A project on another computer that couldn't be reached offers Reconnect: it tries that computer now, then opens it.
  const reopen = () => {
    if (!remoteDevice) { void load(id); return; }
    void reconnectDevice(remoteDevice).catch(() => undefined).then(() => { reconnectRealtime(); return load(id); });
  };
  if (!opened && !switching) return withDragStrip(<div><Link to="/" className="btn-quiet m-4">← Projects</Link><ErrorState title="Couldn’t open the project" body={error ?? undefined}
    onRetry={reopen} retryLabel={remoteDevice ? "Reconnect" : "Retry"} /></div>);
  if (showingSending) {
    return <SendingProjectView projectName={projectName} computer={cachedComputer(remoteDevice).name || remoteReconnect.hostName}
      sends={sends} media={media ?? []} />;
  }
  if (!switching && needsHistory && reviewStatus) return withDragStrip(<ErrorState title="Couldn’t load edit history" body={reviewError} onRetry={() => void load(id)} />);

  return (
    <div ref={editor} className="flex-1 min-h-0 flex flex-col" inert={switching} aria-busy={switching || undefined}>
      <Outlet key={editorId} />
      {/* Keep the project mounted so the draft, its target and any queued request being reworded stay in place. */}
      {creatingSkill && <Suspense fallback={null}>
        <DialogSurface aria-label="Create a skill" onDismiss={backToEdit}
          className="studio-dialog fixed inset-0 m-auto flex h-[80dvh] max-h-full w-[min(820px,95%)] flex-col overflow-hidden card text-fg shadow-2xl backdrop:bg-black/60">
          <SkillCreator onReturnToEdit={backToEdit} />
        </DialogSurface>
      </Suspense>}
      <ProjectSettingsDrawer onDeleted={() => navigate("/")} />
      <Modal
        open={!remoteDevice && !!setup}
        onClose={closeSetup}
        title={setupTitle}
        width={560}
        footer={<button className="btn-primary" onClick={closeSetup}>Back to project</button>}
      >
        {setup === "send" || setup === "subscription" ? <DraftSignIn onReady={closeSetup} /> : setup === "models" ? (
          <div className="space-y-4">
            <ModelSettings onSignIn={() => useUiStore.getState().setAgentSetupOpen(true)} />
            <ProviderSettings />
          </div>
        ) : (
          <DesktopAgents onConnected={closeSetup} />
        )}
      </Modal>
    </div>
  );
}
