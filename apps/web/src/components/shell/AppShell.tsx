import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPath, useLocation, useMatch, useNavigate, useOutlet } from "react-router-dom";
import { activeDevice, IS_MOCK } from "../../lib/client";
import { readSettings } from "../../lib/settingsSaves";
import { sameComputer, showsThisComputer } from "../../lib/computerApi";
import { appLog } from "../../lib/appLog";
import { desktop } from "../../lib/desktop";
import { player } from "../../lib/player";
import { PageCovered } from "../../lib/pageVisibility";
import { useHotkeys } from "../../lib/hotkeys";
import { followThisComputer, reconnectRealtime, startRealtime } from "../../lib/realtime";
import { useAuthStore } from "../../stores/auth";
import { showThisComputer } from "../../stores/computerScope";
import { useHostsStore } from "../../stores/hosts";
import { useLearnStore } from "../../stores/learn";
import { useLutsStore } from "../../stores/luts";
import { PROJECT_TRASHED, tabKey } from "../../stores/projectTabs";
import { useRangePicker } from "../../stores/rangePicker";
import { useProjectStore } from "../../stores/project";
import { useSkillsStore } from "../../stores/skills";
import { useStyleGuidesStore } from "../../stores/styleGuides";
import { readPromptSuggestions, useUiStore } from "../../stores/ui";
import { useYouTubeStore } from "../../stores/youtube";
import { resumeAllImports } from "../media/importQueue";
import { scheduleStorageScan } from "../../lib/storage";
import { VideoToolsForImport } from "./FfmpegSetup";
import { MediaImportAccess } from "./MediaImportAccess";
import { ExportStarNotice } from "./ExportStarNotice";
import { ShortcutsModal } from "./ShortcutsModal";
import { StartupRecovery } from "./StartupRecovery";
import { BootSplash, startup } from "./BootSplash";
import { RemoteReconnectView } from "./RemoteReconnectView";
import { deviceName, projectDevice } from "../../lib/deviceScope";
import { loadRemoteSnapshot } from "../../lib/remoteSnapshot";
import { captureProjectPlace, rememberProject } from "../../lib/updatePlace";

const ExportInterruptions = lazy(() => import("./ExportInterruptions"));

/** How long the startup screen may stay before we admit something is wrong and offer logs. */
const SLOW_START_MS = 45_000;
// What the session check says while Scarlet is only on its way up, with nothing wrong to report (stores/auth.ts).
const STILL_STARTING = /Waiting for the local engine/;
// Survives remounts: once the engine has answered, later outages show the reconnect screen, not the startup screen.
let connectedOnce = false;

/**
 * Where the editor was in a project when the engine went away under the window. The page is taken off screen while
 * the engine is gone, and its playhead and its open cut go with it, so it is asked for its place first, as it is before
 * Settings opens. This listens from before any page is on screen, so it is told ahead of the page being taken down.
 */
let leftAt: string | null = null;
useAuthStore.subscribe((state, before) => {
  if (before.status === "ready" && state.status !== "ready") leftAt = captureProjectPlace(window.location) ?? leftAt;
});

/**
 * A visit to Settings or Projects covers the current editor. Keep its outlet in
 * one stable slot, never a collection of old projects. The library loader clears
 * current before opening a different project and hands that load to ProjectLayout.
 */
function Page() {
  const location = useLocation();
  const settings = location.pathname.startsWith("/settings");
  const project = useMatch("/p/:id");
  const library = location.pathname === "/";
  const lastLibrary = useRef<ReturnType<typeof useOutlet>>(null);
  const here = settings && !!activeDevice;
  const [, shown] = useState(0);
  const ready = showsThisComputer() === here;
  const editor = useRef<HTMLDivElement>(null);
  const currentId = useProjectStore(s => s.current?.id);
  const last = useRef<{ id: string; address: string; outlet: ReturnType<typeof useOutlet> } | null>(null);
  const covered = settings || (library && !activeDevice && !location.state?.closeProject) || !ready;
  const kept = covered && last.current?.id === currentId ? last.current : null;
  const coveredLibrary = settings && lastLibrary.current;
  // A live return must not seek again. Keep the full bookmark for a real restart.
  const outlet = useOutlet(coveredLibrary ? undefined : kept?.address);
  useLayoutEffect(() => {
    if (!settings && ready) lastLibrary.current = library ? outlet : null;
  }, [settings, ready, library, outlet]);
  useLayoutEffect(() => {
    if (kept) return;
    const id = project?.params.id;
    last.current = id && ready ? { id, address: createPath(location), outlet } : null;
  }, [kept, project, ready, location, outlet]);
  useLayoutEffect(() => {
    if (!kept || !editor.current) return;
    player.pause();
    useRangePicker.getState().cancel();
    for (const media of editor.current.querySelectorAll<HTMLMediaElement>("video, audio")) {
      if (!media.paused) media.pause();
    }
    const onTrash = (event: Event) => {
      if ((event as CustomEvent<string>).detail !== tabKey(kept.id, activeDevice || undefined)) return;
      last.current = null;
      shown(n => n + 1);
    };
    window.addEventListener(PROJECT_TRASHED, onTrash);
    return () => window.removeEventListener(PROJECT_TRASHED, onTrash);
  }, [kept]);
  useLayoutEffect(() => {
    if (ready) return;
    showThisComputer(here);
    shown(n => n + 1);
  }, [ready, here]);
  // Import requests always belong to this computer, even while a linked project is on screen.
  useEffect(() => activeDevice ? followThisComputer() : undefined, []);
  return <>
    {(kept || (project && ready)) && <PageCovered.Provider value={covered}>
      <div ref={editor} inert={covered} className={`flex flex-1 min-h-0 flex-col${covered ? " fixed inset-0 invisible" : ""}`}
        onPlayCapture={covered ? e => { if (e.target instanceof HTMLMediaElement) e.target.pause(); } : undefined}>
        {kept ? kept.outlet : outlet}
      </div>
    </PageCovered.Provider>}
    {(coveredLibrary || (library && ready)) && <PageCovered.Provider value={settings}>
      <div inert={settings} className={settings ? "fixed inset-0 invisible flex flex-col" : "flex flex-1 min-h-0 flex-col"}>
        {coveredLibrary || outlet}
      </div>
    </PageCovered.Provider>}
    {ready && !project && !library && outlet}
  </>;
}

export function AppShell() {
  const status = useAuthStore((s) => s.status);
  const error = useAuthStore((s) => s.error);
  const failed = useAuthStore((s) => s.failed);
  const bootstrap = useAuthStore((s) => s.bootstrap);
  const location = useLocation();
  const navigate = useNavigate();
  // The engine is back: the page opens at the place it was left at, which goes into the address before it is shown.
  const [, shown] = useState(0);
  const returning = status === "ready" && leftAt !== null;
  useLayoutEffect(() => {
    if (!returning) return;
    const place = leftAt!;
    leftAt = null;
    if (place.split("?")[0] === window.location.pathname) navigate(place, { replace: true });
    shown(n => n + 1);
  }, [returning]); // eslint-disable-line react-hooks/exhaustive-deps
  const setShortcutsOpen = useUiStore((s) => s.setShortcutsOpen);
  const [slowStart, setSlowStart] = useState(false);
  const listing = useProjectStore((s) => s.listStatus === "idle" || s.listStatus === "loading");
  const library = location.pathname === "/";
  if (status === "ready") connectedOnce = true;
  // The library can show whole once the project list has its first answer, and until then the startup screen stays
  // here. A project keeps it up itself until it has opened (ProjectLayout). Any other page shows at once.
  if (status === "ready" && !(library && listing) && !location.pathname.startsWith("/p/")) startup.done = true;

  useEffect(() => {
    if (connectedOnce) return;
    const timer = setTimeout(() => setSlowStart(true), SLOW_START_MS);
    return () => clearTimeout(timer);
  }, []);

  useEffect(() => status === "ready" ? scheduleStorageScan() : undefined, [status]);

  useEffect(() => {
    if (IS_MOCK) {
      void bootstrap();
      return;
    }
    let active = true;
    const listener = desktop.onEngineStatus((engine) => {
      if (!active) return;
      if (engine.state === "ready") {
        void bootstrap();
        // An engine that came back on the same address changes nothing bootstrap can see. Live updates still need a fresh socket.
        reconnectRealtime(connectedOnce);
      } else if (engine.error) {
        // The engine crashed or can't start: the window says so until it is back, where each action would fail
        // without a word. A restart Scarlet asked for, to load a dev rebuild, carries no error and is over in a moment.
        void bootstrap();
      }
    });
    // Read the current status after subscribing so a restart cannot be missed.
    void listener.catch(() => undefined).then(() => { if (active) void bootstrap(); });
    return () => {
      active = false;
      void listener.then((off) => off()).catch(() => undefined);
    };
  }, [bootstrap]);

  useEffect(() => {
    if (status !== "offline") return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const retry = async () => {
      await bootstrap();
      if (active) timer = setTimeout(retry, 2000);
    };
    timer = setTimeout(retry, 2000);
    return () => { active = false; clearTimeout(timer); };
  }, [status, bootstrap]);

  useEffect(() => { appLog("app", "auth", { state: status }); }, [status]);

  // The connection starts before any page's effects run, so a project opened in the same moment reads once, after the
  // engine is listening, and not a second time when the connection opens.
  useLayoutEffect(() => {
    if (status !== "ready") return;
    return startRealtime();
  }, [status]);
  useEffect(() => {
    if (status !== "ready") return;
    let active = true;
    const syncLoaded = () => {
      const current = sameComputer();
      const suggestions = readPromptSuggestions();
      void readSettings().then(({ settings, editorRequests, sampleThreadId }) => {
        if (!active || !current()) return;
        const ui = useUiStore.getState();
        ui.setDefaultAgent(settings.defaultAgent);
        ui.setAlphaFeatures(settings.alphaFeatures ?? {});
        ui.setEditorUsage(editorRequests, sampleThreadId);
        suggestions(settings.promptSuggestions);
      }).catch(() => {
        if (active && current()) useUiStore.setState({ alphaFeaturesLoaded: true });
      });
      void useHostsStore.getState().load();
      void useProjectStore.getState().loadList();
      void useStyleGuidesStore.getState().load();
      if (useSkillsStore.getState().status !== "idle") void useSkillsStore.getState().load();
      if (useLearnStore.getState().status !== "idle") void useLearnStore.getState().load();
      if (useLutsStore.getState().status !== "idle") void useLutsStore.getState().load();
      const yt = useYouTubeStore.getState();
      if (yt.loaded) void yt.loadStatus();
      const openProject = useProjectStore.getState().current;
      if (openProject) void yt.loadProjectUploads(openProject.id);
    };
    syncLoaded();
    const onReconnected = () => {
      if (!active) return;
      syncLoaded();
      window.dispatchEvent(new Event("scarlet:device-change"));
      void import("../../lib/exportJobs").then(jobs => jobs.resumeExports()).catch(() => undefined);
      void resumeAllImports().catch(() => undefined);
    };
    window.addEventListener("scarlet:reconnected", onReconnected);
    return () => {
      active = false;
      window.removeEventListener("scarlet:reconnected", onReconnected);
    };
  }, [status]);

  useHotkeys((e) => {
    if (e.key === "?") {
      e.preventDefault();
      // Held down, the key repeats. Only the press itself opens the list, so the list's own ? can't shut and reopen it.
      if (!e.repeat) setShortcutsOpen(!useUiStore.getState().shortcutsOpen);
    }
  });

  // An engine that has given up won't come up by waiting, so the window says why at once rather than after the slow-start wait.
  if (status === "offline" && (connectedOnce || slowStart || failed)) return (
    <StartupRecovery
      title={failed ? "Scarlet couldn’t start" : connectedOnce ? "Reconnecting to Scarlet…" : "Scarlet is taking longer than usual to start…"}
      detail={!error || STILL_STARTING.test(error) ? (connectedOnce ? "Waiting for Scarlet to come back." : "Scarlet is still opening.") : error}
      showLogs
      waiting={!failed}
    />
  );
  // On startup the engine is still booting, so "offline" is expected: the startup screen stays instead of an error.
  // An engine replaced later takes the window for a moment too, and the screen says what that is.
  // When opening a project hosted on another computer, show its greyed-out remembered state and Reconnecting screen
  // right away (with an option to go to Projects) instead of looking stuck on the generic startup splash.
  if (status !== "ready" || returning || (library && !startup.done)) {
    const remoteDevice = projectDevice(location.pathname, location.search);
    const remoteMatch = remoteDevice ? /^\/p\/([^/]+)/.exec(location.pathname) : null;
    if (remoteDevice && remoteMatch?.[1]) {
      const remoteProjectId = decodeURIComponent(remoteMatch[1]);
      return (
        <RemoteReconnectView
          deviceId={remoteDevice}
          deviceName={deviceName(remoteDevice)}
          projectId={remoteProjectId}
          status={startup.done ? "reconnecting" : "connecting"}
          snapshot={loadRemoteSnapshot(remoteDevice, remoteProjectId)}
          onGoToProjects={() => rememberProject(null)}
        />
      );
    }
    return <BootSplash line={startup.done ? "Reconnecting to Scarlet…" : undefined} />;
  }

  return (
    <div className="h-full flex flex-col">
      <div className="flex-1 min-h-0 flex flex-col">
        <MediaImportAccess><Page /></MediaImportAccess>
      </div>
      <Suspense fallback={null}><ExportInterruptions /></Suspense>
      <VideoToolsForImport />
      <ExportStarNotice />
      <ShortcutsModal />
    </div>
  );
}
