import { requireVideoTools } from "../lib/videoTools";
import { useDeviceList, useFileSends, useProjectMoves } from "../lib/linkedDevices";
import { peerStatus } from "../lib/deviceScope";
import { libraryKey, projectComputers, trashLibraryProjects, type LibraryProject } from "./projects/deviceProjects";
import { setTrashMove, useLibraryTrash } from "../stores/libraryTrash";
import { PreferenceSelect } from "../components/ui/PreferenceSelect";
import { computerChoice } from "../components/ui/ComputerIcon";
import { PageCovered } from "../lib/pageVisibility";
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router-dom";
import type { DeviceIdentity, FileSend, ProjectMove } from "@scarlet/shared";
import { clientForDevice, errorMessage, IS_MOCK } from "../lib/client";
import { isDesktop } from "../lib/desktop";
import { recordOnboarding } from "../lib/onboarding";
import { emptyFolderMessage, expandDroppedPaths } from "../lib/expandMediaPaths";
import { plural, relTime } from "../lib/format";
import { isEditableTarget } from "../lib/hotkeys";
import { useProjectStore } from "../stores/project";
import { hasPendingKeptEdits, whenKeptEditsSent } from "../lib/keptEdits";
import { readChoice, rememberChoice } from "../lib/localChoice";
import { rememberProject } from "../lib/updatePlace";
import { clearVersionPlaces } from "../stores/versionPlaces";
import { Dropzone } from "../components/media/UploadDropzone";
import { useImportTranscription } from "../components/media/TranscriptionAction";
import { WindowActions } from "../components/shell/WorkspaceNavigation";
import { TrashView, trashChanged, useTrash } from "../components/shell/TrashView";
import { announceTrashed, TrashUndoNote } from "../components/shell/TrashUndo";
import { FfmpegSetupBanner, useFfmpegMissing } from "../components/shell/FfmpegSetup";
import { EmptyState, ErrorState, Icon, InlineError, Loading, Spinner } from "../components/ui/primitives";
import { ProjectCard } from "./projects/ProjectCard";
import { NewProjectModal } from "./projects/NewProjectModal";
import { useShallow } from "zustand/react/shallow";
import { FirstSignIn, onboardingAccounts } from "./projects/FirstSignIn";
import { useHostsStore } from "../stores/hosts";
import { useUiStore } from "../stores/ui";

// The header precedes the collection. Only the grid's two controls need a second
// render once their header slots exist. Keep that update out of every project card.
type HeaderSlot = RefObject<HTMLSpanElement | null>;
function GridHeaderItem({ slot, children }: { slot: HeaderSlot; children: ReactNode }) {
  const [host, setHost] = useState<HTMLSpanElement | null>(null);
  useLayoutEffect(() => { setHost(slot.current); }, [slot]);
  return host && createPortal(children, host);
}

function ProjectCollection({ projects, view, archived, notice, selectionSlot, selectAllSlot, homes, here, moves, sends, refresh, reloadMoves }: {
  projects: LibraryProject[]; sends: FileSend[]; homes: DeviceIdentity[]; here?: DeviceIdentity; moves: (ProjectMove & {source:string})[]; refresh:()=>void; reloadMoves:()=>void; view: "list" | "grid"; archived: boolean; notice: string;
  selectionSlot: HeaderSlot; selectAllSlot: HeaderSlot;
}) {
  const update = useProjectStore(s => s.updateProject);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const anchor = useRef<string | null>(null);
  const [batchSize, setBatchSize] = useState(0);
  const busy = batchSize > 0;
  const [error, setError] = useState("");
  const trashMoves = useLibraryTrash(s => s.moves);
  // Keep the current batch checked. A new selection skips any move started from a project's menu.
  const selectable = useMemo(() => !busy && trashMoves.size
    ? projects.filter(p => trashMoves.get(libraryKey(p)) !== "moving") : projects, [projects, trashMoves, busy]);
  const targets = useMemo(() => projects.filter(p => selected.has(libraryKey(p))), [projects, selected]);
  const count = targets.length;

  useEffect(() => {
    if (selected.size !== count) setSelected(new Set(targets.map(libraryKey)));
    if (!count) anchor.current = null;
  }, [count, projects.length, selected, targets]);

  // Shift selection follows the order on screen. Keep the handler stable when a
  // library refresh moves one project so the other cards can skip that redraw.
  const visibleProjects = useRef(selectable);
  useLayoutEffect(() => { visibleProjects.current = selectable; }, [selectable]);
  const select = useCallback((id: string, range: boolean) => {
    if (busy) return;
    const projects = visibleProjects.current;
    const from = range ? projects.findIndex(p => libraryKey(p) === anchor.current) : -1;
    if (from < 0) anchor.current = id;
    setError("");
    setSelected(previous => {
      const next = new Set(previous);
      if (from >= 0) {
        const to = projects.findIndex(p => libraryKey(p) === id);
        for (const p of projects.slice(Math.min(from, to), Math.max(from, to) + 1)) next.add(libraryKey(p));
      } else if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, [busy]);

  // Most cards have no transfer. Keep their props stable while other cards update.
  const sendsByProject = useMemo(() => {
    const groups = new Map<string, FileSend[]>();
    for (const send of sends) {
      const key = (send.source ? "local" : send.destination) + "/" + send.projectId;
      const group = groups.get(key);
      if (group) group.push(send);
      else groups.set(key, [send]);
    }
    return groups;
  }, [sends]);

  function selectVisible(all: boolean) {
    anchor.current = null;
    setError("");
    setSelected(new Set(all ? selectable.map(libraryKey) : []));
  }

  const covered = useContext(PageCovered);
  useEffect(() => {
    if (covered) return;
    function onKey(e: KeyboardEvent) {
      if (busy || e.defaultPrevented || e.altKey || e.shiftKey ||
        document.querySelector('dialog[open], [role="dialog"], [role="menu"], [data-shortcut-overlay]')) return;
      if (isEditableTarget(e.target) && !(e.target instanceof HTMLInputElement && e.target.type === "checkbox")) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "a") {
        e.preventDefault();
        selectVisible(true);
      } else if (e.key === "Escape" && count) {
        e.preventDefault();
        selectVisible(false);
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selectable, busy, count, covered]);

  async function apply(action: "archive" | "trash") {
    if (busy || !count) return;
    setBatchSize(count);
    setError("");
    if (action === "trash") {
      const { trashed, failed } = await trashLibraryProjects(targets);
      setSelected(failed);
      announceTrashed(trashed);
      trashChanged();
    } else {
      const failed = new Set<string>();
      const errors: string[] = [];
      for (const project of targets) {
        try {
          if (project.device) {
            await clientForDevice(project.device.id).updateProject(project.id, { archived: !archived });
          } else await update({ archived: !archived }, project.id);
        } catch (e) {
          failed.add(libraryKey(project));
          errors.push(`${project.name}: ${errorMessage(e)}`);
        }
      }
      setSelected(failed);
      setError(errors.join(" · "));
    }
    setBatchSize(0);
    refresh();
  }

  // The box that selects every project shown. The list has it in its heading row, in line with each row's own box. The
  // grid has no heading row, so there it sits beside the layout switch. No row is kept for it.
  const selectAll = (className: string) => <label className={className} title="Select all visible projects">
    <input type="checkbox" aria-label="Select all visible projects" disabled={busy || !selectable.length} checked={count > 0 && count === selectable.length}
      ref={box => { if (box) box.indeterminate = count > 0 && count < selectable.length; }} onChange={e => selectVisible(e.target.checked)} />
  </label>;
  // How many are selected and what can be done with them, there only while something is. It sits on the row that
  // holds that box, over the row's words: the list's headings, or the page's title in the grid. It takes no room of
  // its own, so no project moves from under the pointer when it comes in. In the grid it is outside the fieldset, so
  // its buttons are turned off here while a batch runs.
  const selection = count > 0 && <div className="library-selection-bar">
    <span aria-hidden>{count} selected</span>
    <button type="button" className="btn-ghost" disabled={busy} onClick={() => void apply("archive")}>{archived ? "Unarchive" : "Archive"}</button>
    <button type="button" className="btn-ghost" disabled={busy} onClick={() => void apply("trash")}><Icon name="trash" size={14} /> Move to Trash</button>
    <button type="button" className="btn-quiet" disabled={busy} onClick={() => selectVisible(false)}>Clear selection</button>
    {busy && <Spinner />}
  </div>;
  return <>
    {view === "grid" && selection && <GridHeaderItem slot={selectionSlot}>{selection}</GridHeaderItem>}
    {view === "grid" && <GridHeaderItem slot={selectAllSlot}>{selectAll("library-select-all")}</GridHeaderItem>}
    <fieldset disabled={busy} className="min-w-0" aria-label="Project library">
      <span className="sr-only" role="status">{count ? `${count} selected` : ""}</span>
      <InlineError>{error}</InlineError>
      <div className={`project-collection ${view}`}>
        {/* The column of what needs the editor has no heading: a row that has something there says so in its own words. */}
        {view === "list" && <div className="project-columns">
          {selectAll("project-selector")}
          <span aria-hidden>Project</span>
          <span aria-hidden />
          <span className="project-col-format" aria-hidden>Format</span>
          <span className="project-col-size" aria-hidden>Size</span>
          <span aria-hidden>Last edited</span>
          {selection}
        </div>}
        {projects.map(p => {
          const key = libraryKey(p);
          const trash = trashMoves.get(key);
          return <ProjectCard key={key} p={p} here={here} homes={homes} refresh={refresh}
            move={moves.find(m => m.projectId === p.id && m.source === (p.device?.id ?? here?.id))}
            onMove={reloadMoves} sends={sendsByProject.get(key)}
            notice={notice} selected={selected.has(key)} selecting={count > 0 || busy} trashing={trash === "moving"}
            trashError={typeof trash === "object" ? trash.error : undefined}
            onSelect={select} lastEdited={relTime(p.updatedAt)} />;
        })}
      </div>
    </fieldset>
  </>;
}

export function ProjectsPage() {
  // Back at the library: a quit from here reopens the library, not the last project.
  useEffect(() => {
    rememberProject(null);
    clearVersionPlaces();
  }, []);
  const localList = useProjectStore(s => s.list);
  const {view:devices,peers,refresh:refreshDevices} = useDeviceList(true);
  const [filter, setFilterState] = useState(() => readChoice("scarlet.projectDeviceFilter") ?? "all");
  const setFilter = (next: string) => {
    setFilterState(next);
    rememberChoice("scarlet.projectDeviceFilter", next === "all" ? null : next);
  };
  // Only show multi-device controls and labels when at least one other device is set up.
  const { peerDevices, homes, here, connecting } = useMemo(() => projectComputers(devices), [devices]);
  const hasMultipleDevices = peerDevices.length > 0;
  const activeFilter = hasMultipleDevices && (filter === "local" || peerDevices.some(d => d.id === filter)) ? filter : "all";
  const catalog = useMemo<LibraryProject[]>(()=>{
    if (!hasMultipleDevices || !peers.length) return localList;
    const statusOf = (d: (typeof peers)[number]) => {
      const peer = peerDevices.find(p => p.id === d.id);
      if (peer?.status) return peer.status;
      if (!d.status && !d.online && devices?.state === "starting" && !devices.error) return "reconnecting";
      return peerStatus(d);
    };
    return [...localList,...peers.filter(d=>d.id!==devices?.device.id).flatMap(d=>{
      const status = statusOf(d);
      const device: DeviceIdentity = { id: d.id, name: d.name, kind: d.kind };
      return d.projects.map(p=>({...p,device,offline:status==="offline",reconnecting:status==="reconnecting"}));
    })].sort((a,b)=>(b.updatedAt ?? b.createdAt ?? "").localeCompare(a.updatedAt ?? a.createdAt ?? ""));
  },[localList,peers,hasMultipleDevices,peerDevices,devices?.device.id,devices?.state,devices?.error]);
  const trashMoves = useLibraryTrash(s => s.moves);
  const list = useMemo(() => trashMoves.size ? catalog.filter(p => trashMoves.get(libraryKey(p)) !== "moved") : catalog, [catalog, trashMoves]);
  useEffect(() => {
    if (!trashMoves.size) return;
    const listed = new Set(catalog.map(libraryKey));
    for (const [key, state] of trashMoves) {
      if (state !== "moving" && !listed.has(key)) setTrashMove(key);
    }
  }, [catalog, trashMoves]);
  const refresh=useCallback(()=>{void useProjectStore.getState().loadList();refreshDevices();},[refreshDevices]);
  // Every computer that answers has its own Trash, holding the projects that lived on it.
  const trashComputers = useMemo<DeviceIdentity[]>(() => hasMultipleDevices
    ? peerDevices.filter(p => peerStatus(p) === "online").map(({ id, name, kind }) => ({ id, name, kind })) : [],
  [hasMultipleDevices, peerDevices]);
  const {moves,reload:reloadMoves}=useProjectMoves(homes.map(d=>d.id),refresh);
  const sends = useFileSends(hasMultipleDevices, refresh);
  const status = useProjectStore((s) => s.listStatus);
  const error = useProjectStore((s) => s.listError);
  const loadList = useProjectStore((s) => s.loadList);
  useEffect(() => {
    let live = true;
    const refresh = () => { if (!document.hidden) void loadList(); };
    // The first load doesn't wait for the window to show: a library opened behind another window is there when looked at.
    void loadList();
    // If the editor just clicked Keep/Unkeep before returning here, refresh once that write lands on the engine.
    if (hasPendingKeptEdits()) void whenKeptEditsSent().then(() => { if (live) void loadList(); });
    // The library can stay open while a background edit finishes.
    const timer = window.setInterval(refresh, 10_000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      live = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [loadList]);
  // "Last edited" is worded from now. An unchanged refresh draws nothing, so the page redraws each minute.
  const [, setMinute] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => setMinute(n => n + 1), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  const [tab, setTab] = useState<"active" | "archived" | "trash">("active");
  const archived = tab === "archived";
  const trash = useTrash({ others: trashComputers, libraryCount: list.length, active: tab === "trash" });
  const projects = useMemo(() => list.filter(p => Boolean(p.archived) === archived && (activeFilter === "all" || (p.device?.id ?? "local") === activeFilter)), [list, archived, activeFilter]);
  const [view, setView] = useState<"list" | "grid">(() => {
    try { return localStorage.getItem("scarlet.projectView") === "grid" ? "grid" : "list"; }
    catch { return "list"; }
  });
  const chooseView = (next: typeof view) => {
    setView(next);
    try { localStorage.setItem("scarlet.projectView", next); } catch { /* Storage is optional. */ }
  };
  const [createDialog, setCreateDialog] = useState<{ sources: string[]; error?: string } | null>(null);
  const [dropError, setDropError] = useState("");
  const { notice, local } = useImportTranscription();
  // Where the grid puts what the list has in its heading row: the box that selects every project beside the layout
  // switch, and what is selected over the title.
  const selectAllSlot = useRef<HTMLSpanElement>(null);
  const selectionSlot = useRef<HTMLSpanElement>(null);

  const begin = (sources: string[]) => {
    setDropError("");
    setCreateDialog({ sources });
  };
  const beginPaths = async (paths: string[]) => {
    setDropError("");
    try {
      const { files, emptyFolders } = await expandDroppedPaths(paths);
      const noticeError = emptyFolderMessage(emptyFolders);
      if (files.length) setCreateDialog({ sources: files, ...(noticeError && { error: noticeError }) });
      else if (noticeError) setDropError(noticeError);
    } catch (e) {
      setDropError(errorMessage(e));
    }
  };

  const empty = !list.length && tab === "active" && status === "ready";
  const hasArchived = tab === "archived" || list.some(p => p.archived);
  const hasTrash = tab === "trash" || trash.items.length > 0;
  // Nothing can be edited without a model, so while none is ready the first screen is signing in to one.
  const hostsStatus = useHostsStore(s => s.status);
  const { plans, keys, canAddPlan, hasModel } = useHostsStore(useShallow(s => onboardingAccounts(s.hosts)));
  const signInLater = useUiStore(s => s.signInLater);
  const setSignInLater = useUiStore(s => s.setSignInLater);
  // Opened from the empty library before any plan is signed in ("first"), or to add another plan once one is ("add").
  const [signInAsked, setSignInAsked] = useState<"first" | "add" | null>(null);
  const canSignInHere = isDesktop() && !IS_MOCK;
  const needsSignIn = canSignInHere && !plans;
  const hostsKnown = hostsStatus === "ready" || hostsStatus === "error";
  const adding = canSignInHere && signInAsked === "add";
  const signIn = hostsKnown && (adding || (needsSignIn && (signInAsked === "first" || (empty && !signInLater && !hasModel))));
  const firstSignIn = signIn && empty && !adding;
  const wasShown = useRef(false);
  useEffect(() => {
    if (firstSignIn && !wasShown.current) recordOnboarding("shown");
    wasShown.current = firstSignIn;
  }, [firstSignIn]);
  const switchingFromKey = firstSignIn && hasModel && !!keys;
  const askSignIn = (mode: "first" | "add") => {
    setCreateDialog(null);
    setSignInLater(false);
    setSignInAsked(mode);
  };
  const lookAround = () => {
    if (!adding) setSignInLater(true);
    setSignInAsked(null);
  };

  const navigate = useNavigate();
  const createSampleProject = useProjectStore(s => s.createSampleProject);
  const [creatingSample, setCreatingSample] = useState(false);
  const [sampleError, setSampleError] = useState("");
  // The sample clip is made with FFmpeg: until it is installed, the banner above asks for it and the button waits.
  const ffmpegMissing = useFfmpegMissing();
  const openSampleProject = async (fromSignIn = false) => {
    if (creatingSample) return;
    setCreatingSample(true);
    setSampleError("");
    try {
      // The button can be pressed before the first desktop check has answered.
      if (!await requireVideoTools(true)) return;
      const project = await createSampleProject();
      navigate(`/p/${project.id}`);
      // Opened instead of signing in: back at the library, the sample is there and signing in can wait.
      if (fromSignIn) setSignInLater(true);
    } catch (e) {
      setSampleError(errorMessage(e));
      // From signing in, the empty library still offers a project of the editor's own, and says why the sample didn't open.
      if (fromSignIn) lookAround();
    } finally {
      setCreatingSample(false);
    }
  };
  // Signing in offers the sample in place of looking around, once FFmpeg is there to play it.
  const firstLook = !adding && empty && !ffmpegMissing;
  const showTrashButton = !signIn && (!empty || hasTrash);

  const newProject = <button type="button" className="btn-primary" onClick={() => begin([])}>
    <Icon name="plus" size={15} /> New project
  </button>;
  const sampleProject = <button type="button" className="btn-ghost" disabled={creatingSample} onClick={() => void openSampleProject()}>
    {creatingSample ? <><Spinner /> Creating sample…</> : "Try a sample project"}
  </button>;

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      <Dropzone onPaths={paths => { void beginPaths(paths); }} label="Create a project from these files" notice={notice} className="flex-1 min-h-0 flex flex-col">
        {/* On macOS the window moves by its top edge here too, however far the page under it has scrolled. */}
        <div className="window-drag-strip" data-tauri-drag-region="deep" aria-hidden />
        <div className="flex-1 min-h-0 overflow-y-auto">
          <main className={empty || signIn ? "library-page library-welcome" : "library-page"}>
            <header className="library-heading" data-tauri-drag-region="deep">
              {/* In the Trash the title says where the editor is, and "Projects" before it is the way back. */}
              <h1>{signIn ? "Scarlet" : tab === "trash" ? <span className="library-crumbs">
                <button type="button" className="library-crumb" onClick={() => setTab("active")}>Projects</button>
                <span className="library-crumb-sep" aria-hidden="true"><Icon name="chevron" size={14} /></span>
                Trash
              </span> : "Projects"}</h1>
              <span ref={selectionSlot} className="contents" />
              <div className="flex-1" />
              {!signIn && hasArchived && tab !== "trash" && <div className="view-switch library-filter" role="group" aria-label="Project status">
                <button type="button" aria-pressed={tab === "active"} onClick={() => setTab("active")}>Active</button>
                <button type="button" aria-pressed={tab === "archived"} onClick={() => setTab("archived")}>Archived</button>
              </div>}
              <span ref={selectAllSlot} className="contents" />
              {list.length > 0 && tab !== "trash" && <div className="view-switch" role="group" aria-label="Project layout">
                <button aria-label="List view" aria-pressed={view === "list"} title="List view" onClick={() => chooseView("list")}><Icon name="diff" size={15} /></button>
                <button aria-label="Grid view" aria-pressed={view === "grid"} title="Grid view" onClick={() => chooseView("grid")}><Icon name="library" size={14} /></button>
              </div>}
              {/* Always in the same place, so nothing in the heading moves when a project goes to the Trash. Dim while it's empty. */}
              {showTrashButton && <button type="button" className={`library-trash-button${trash.items.length ? "" : " is-empty"}`}
                aria-pressed={tab === "trash"} aria-label={trash.items.length ? `Trash (${trash.items.length})` : "Trash"}
                title={trash.items.length ? `Trash · ${plural(trash.items.length, "project")}` : "Trash is empty"}
                onClick={() => setTab(tab === "trash" ? "active" : "trash")}>
                <Icon name="trash" size={15} />
                {trash.items.length > 0 && <span className="library-trash-badge" aria-hidden="true">{trash.items.length > 99 ? "99+" : trash.items.length}</span>}
              </button>}
              {!signIn && !empty && newProject}
              <WindowActions />
            </header>
            {devices && hasMultipleDevices && !signIn && (list.length > 0 || (tab === "trash" && trash.items.length > 0)) && <div className="device-filter">
              <PreferenceSelect compact label="Show projects from" value={activeFilter} onChange={setFilter}
                options={[
                  { value: "all", label: "All devices" },
                  { ...computerChoice("local", devices.device, { label: "This device" }), divider: true },
                  ...peerDevices.map(d => computerChoice(d.id, d, { connected: peerStatus(d) === "online" })),
                ]} />
            </div>}
            <FfmpegSetupBanner onboarding={empty && !adding} />
            <InlineError>{dropError}</InlineError>
            {signIn ? (
              <FirstSignIn adding={adding} switchingFromKey={switchingFromKey} progress={firstSignIn ? step => {
                // A key discovered during installation must not dismiss an active browser sign-in.
                if (step === "sign_in_started") setSignInAsked("first");
                recordOnboarding(step);
              } : undefined} later={() => {
                if (switchingFromKey) return setSignInAsked(null);
                if (firstSignIn) recordOnboarding(firstLook ? "sample" : "look_around");
                if (firstLook) void openSampleProject(true);
                else lookAround();
              }} laterBusy={creatingSample}
                laterLabel={adding ? "Done" : switchingFromKey ? "Back to projects" : firstLook ? "Try a sample project" : empty ? "Look around first" : "Back to projects"} />
            ) : tab === "trash" ? (
              <TrashView
                items={trash.items}
                here={hasMultipleDevices ? devices?.device : undefined}
                localSizes={trash.localSizes}
                measuring={trash.measuring}
                filterDevice={activeFilter}
                onShowAllDevices={() => setFilter("all")}
                onChange={refresh}
                onEmpty={() => setTab("active")}
                refresh={trash.refresh}
              />
            ) : ((status === "loading" || status === "idle") && !list.length) || (empty && needsSignIn && !hostsKnown && !signInLater) ? (
              // Wait for the library, and for whether a model is ready, before offering a first project.
              <Loading />
            ) : status === "error" && !list.length ? (
              <ErrorState body={error ?? undefined} onRetry={() => void loadList(true)} />
            ) : activeFilter !== "all" && !projects.length ? (
              <EmptyState title="No projects on this device" action={<button className="btn-ghost" onClick={()=>setFilter("all")}>Show all devices</button>} />
            ) : archived && !projects.length ? (
              <EmptyState title="No archived projects" action={<button className="btn-ghost" onClick={() => setTab("active")}>View active projects</button>} />
            ) : list.length > 0 && !projects.length ? (
              <EmptyState title="No active projects" action={<button className="btn-ghost" onClick={() => setTab("archived")}>View archived projects</button>} />
            ) : empty ? (
              <section className="library-first-edit" aria-labelledby="first-edit-title">
                <h2 id="first-edit-title">Make your first edit</h2>
                <p>Drop your footage here, or start a new project.</p>
                {plans && <p className="first-signed-in">✓ Signed in with {plans}
                  {canSignInHere && canAddPlan && <> · <button type="button" className="first-edit-link" onClick={() => askSignIn("add")}>Add another</button></>}</p>}
                {keys && <p className="first-signed-in">{keys}
                  {needsSignIn && <> · <button type="button" className="first-edit-link" onClick={() => askSignIn("first")}>Sign in</button> to use a subscription</>}</p>}
                {needsSignIn && !keys && !hasModel && <p className="first-signed-in"><button type="button" className="first-edit-link" onClick={() => askSignIn("first")}>Sign in</button> to edit with Claude, ChatGPT or Google</p>}
                <div className="first-edit-actions">{newProject}{!ffmpegMissing && sampleProject}</div>
                {sampleError && <InlineError>{sampleError}</InlineError>}
              </section>
            ) : (
              <ProjectCollection homes={homes} here={hasMultipleDevices ? devices?.device : undefined} moves={moves} sends={sends} reloadMoves={reloadMoves} refresh={refresh} key={String(archived)+activeFilter} projects={projects} view={view} archived={archived} notice={notice}
                selectionSlot={selectionSlot} selectAllSlot={selectAllSlot} />
            )}
          </main>
        </div>
      </Dropzone>
      <TrashUndoNote onRestored={refresh} />

      {createDialog && (
        <NewProjectModal homes={homes} here={here} connecting={connecting} initialFiles={createDialog.sources} initialError={createDialog.error} empty={empty} notice={notice} local={local} onClose={() => setCreateDialog(null)} />
      )}
    </div>
  );
}
