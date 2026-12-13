import { deviceCall } from "../../lib/linkedDevices";
import { projectAddress } from "../../lib/deviceScope";
import { seedRemoteProjectHint } from "../../lib/remoteSnapshot";
import { addDeviceFiles, libraryKey, trashLibraryProjects, type LibraryProject } from "./deviceProjects";
import { memo, useEffect, useId, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { NavLink } from "react-router-dom";
import type { DeviceIdentity, FileSend, ProjectMove, ProjectActivity, ProjectSummary } from "@scarlet/shared";
import { api, clientForDevice, errorMessage } from "../../lib/client";
import { absTime, clock, fmtBytes, plural, relTime } from "../../lib/format";
import { useHoverFrames } from "../../lib/hoverFrames";
import { sendPosterUrls } from "../../lib/sendThumbnails";
import { useProjectStore } from "../../stores/project";
import { ProjectPoster } from "../../components/review/QueuedImg";
import { firstVideoPoster, interactiveFrameUrl } from "../../components/review/thumbs";
import { SendProgress } from "../../components/media/SendProgress";
import { Dropzone, UploadList, useImportCount, useUploader } from "../../components/media/UploadDropzone";
import { Dropdown, MenuItem } from "../../components/shell/WorkspaceNavigation";
import { ReconnectButton } from "../../components/shell/ReconnectButton";
import { trashChanged } from "../../components/shell/TrashView";
import { announceTrashed } from "../../components/shell/TrashUndo";
import { ComputerIcon, ConnectedDot } from "../../components/ui/ComputerIcon";
import { Field, Icon, InlineError, Modal } from "../../components/ui/primitives";

/**
 * Under a project's name: how long its video runs, then how many files it has. Its frame is there only when it isn't
 * 16:9, which nearly every project is, and reads as its size: beside a length, "9:16" reads as a second time. Its
 * frame rate is in Project settings.
 */
function projectFacts(p: ProjectSummary): string[] {
  const { width, height } = p.settings;
  return [p.duration ? clock(p.duration) : "", width * 9 === height * 16 ? "" : `${width}×${height}`,
    plural(p.mediaCount, "file")].filter(Boolean);
}

const CACHE_SUBLINE_MIN_BYTES = 1024 * 1024;

/** Resolution tier and frame rate for the Format column, matching ProjectInfoPill's wording. */
function projectFormat(settings: ProjectSummary["settings"]): { label: string; title: string } {
  const { width, height, fps, aspect } = settings;
  const shortSide = Math.min(width, height);
  const isSixteenNine = width * 9 === height * 16;
  const res = aspect === "custom" && !isSixteenNine
    ? `${width}×${height}`
    : shortSide === 4320
      ? "8K"
      : shortSide === 2160
        ? "4K"
        : `${shortSide}p`;
  const rate = `${Number(fps.toFixed(3))} fps`;
  const aspectLabel = aspect === "custom" ? (isSixteenNine ? "16:9" : "custom") : aspect;
  return {
    label: `${res} · ${rate}`,
    title: `${width}×${height} · ${rate} · ${aspectLabel}`,
  };
}

/** Total size on disk (footage plus project caches) and its breakdown for the Size column. */
function projectSizeInfo(p: ProjectSummary): { label: string; cacheLabel?: string; title?: string; empty: boolean } {
  if (!p.sizeBytes) return { label: "—", empty: true };
  const total = p.sizeBytes;
  const cache = Math.min(total, p.cacheBytes ?? 0);
  const media = Math.max(0, total - cache);
  const parts = [
    media > 0 ? `${fmtBytes(media)} media` : "",
    cache > 0 ? `${fmtBytes(cache)} cache` : "",
  ].filter(Boolean);
  return {
    label: fmtBytes(total),
    cacheLabel: cache >= CACHE_SUBLINE_MIN_BYTES ? `${fmtBytes(cache)} cache` : undefined,
    title: parts.length ? parts.join(" · ") : undefined,
    empty: false,
  };
}

function projectDateTitle(updatedAt?: string, createdAt?: string): string {
  const edited = absTime(updatedAt);
  const created = absTime(createdAt);
  if (edited && created && created !== edited) return `Last edited ${edited}\nCreated ${created}`;
  return edited || created;
}

/** First video in the project, for a poster frame. */
function usePoster(projectId: string, mediaCount: number, poster: ProjectSummary["poster"], device?: string): string | undefined {
  const client = device ? clientForDevice(device) : api;
  const [src, setSrc] = useState<string | undefined>();
  useEffect(() => {
    if (poster !== undefined) return;
    if (!mediaCount) { setSrc(undefined); return; }
    let live = true;
    client
      .media(projectId)
      .then(({ media }) => {
        if (live) setSrc(firstVideoPoster(media, client));
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [projectId, mediaCount, poster, client]);
  // The library's pictures are the editor's own view. Behind a pass's frames they held the window's connections,
  // and the library's list waited 11 s for one (2026-11-12).
  return poster === undefined ? src : poster ? interactiveFrameUrl(client.frameUrl(poster.mediaId, poster.time, 480)) : undefined;
}

/**
 * What Scarlet is doing in the project, as the engine counted it, in a few words: "Editing", "Transcribing 42%",
 * "Caching paused". A job under way gives how far it has got once there is a figure, and never says 100%.
 */
function activityLabel(activity: ProjectActivity): string {
  const name = { editing: "Editing", importing: "Importing", transcribing: "Transcribing", caching: "Caching" }[activity.kind];
  if (activity.paused) return `${name} paused`;
  if (activity.kind === "importing") return `Importing ${plural(activity.count ?? 1, "file")}`;
  return activity.fraction === undefined ? name : `${name} ${Math.min(99, Math.floor(activity.fraction * 100))}%`;
}

/** The project's status under its details while Scarlet works on it, led by a ring drawn as the chat's step under way is. */
function ProjectActivityLine({ p }: { p: ProjectSummary }) {
  const activity = p.activity ?? [];
  if (!activity.length) return null;
  const working = activity.some(a => !a.paused);
  return <p className="project-activity" id={`project-activity-${p.id}`}>
    <span className="project-activity-mark" data-state={working ? "working" : "paused"} aria-hidden />
    <span className="project-activity-items">
      {activity.map((a, i) => <span key={a.kind} className={a.kind === "editing" ? "project-activity-item is-editing" : "project-activity-item"}>
        {i > 0 && <i aria-hidden>·</i>}{activityLabel(a)}
      </span>)}
    </span>
  </p>;
}

interface DeviceActions {
  homes?: DeviceIdentity[]; here?: DeviceIdentity; refresh?:()=>void; onMove?:()=>void;
}
function ProjectActions({ project, homes, here, refresh, onMove, onTrash }: DeviceActions & { project: LibraryProject; onTrash: () => void }) {
  const update = useProjectStore(s => s.updateProject);
  const [dialog, setDialog] = useState<"rename" | null>(null);
  const [name, setName] = useState(project.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const moveGroupId = useId();
  // A linked computer can send a project only to the computer asking for it.
  const canMoveTo = (d: DeviceIdentity) => project.device ? d.id === here?.id : d.id !== here?.id;
  const moveTargets = homes?.filter(canMoveTo) ?? [];
  const hasMediaToggle = Boolean(project.mediaPaused || project.activity?.some(a => a.kind !== "editing"));
  const menuWidth = moveTargets.length > 0 || hasMediaToggle ? 240 : 188;

  async function save(patch: Partial<Pick<ProjectSummary, "name" | "archived" | "mediaPaused">>) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      if (project.device) { await clientForDevice(project.device.id).updateProject(project.id,patch); refresh?.(); }
      else await update(patch, project.id);
      setDialog(null);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return <>
    <div className="project-actions">
      <Dropdown label={`Actions for ${project.name}`} align="right" width={menuWidth}
        button={<span className="btn-icon" title="Project actions"><Icon name="more" size={18} /></span>}>
        {close => <>
          <MenuItem className="project-menu-item" onClick={() => { close(); setName(project.name); setError(""); setDialog("rename"); }}>
            <Icon name="pencil" />Rename
          </MenuItem>
          <MenuItem className="project-menu-item" onClick={() => { close(); void save({ archived: !project.archived }); }}>
            <Icon name="archive" />{project.archived ? "Unarchive" : "Archive"}
          </MenuItem>
          {hasMediaToggle && (
            <MenuItem className="project-menu-item" disabled={busy} onClick={() => { close(); void save({ mediaPaused: !project.mediaPaused }); }}>
              <Icon name={project.mediaPaused ? "play" : "pause"} />
              <span className="truncate">{project.mediaPaused ? "Resume media processing" : "Pause media processing"}</span>
            </MenuItem>
          )}
          {moveTargets.length > 0 && <>
            <div role="separator" className="project-menu-sep" />
            <div role="group" aria-labelledby={moveGroupId}>
              <div id={moveGroupId} className="project-menu-heading">Move to</div>
              {moveTargets.map(d => {
                const connected = d.id !== here?.id;
                return (
                  <MenuItem key={d.id} className="project-menu-item project-menu-move" aria-label={`Move to ${d.name}`} title={`Move to ${d.name}`} onClick={() => {
                    close(); setError(""); void deviceCall("/moves", "POST", { projectId: project.id, source: project.device?.id, destination: d.id })
                      .then(() => onMove?.()).catch(e => setError(errorMessage(e)));
                  }}>
                    <ComputerIcon device={d} />
                    <span className="project-menu-move-name">{d.name}</span>
                    {connected && <ConnectedDot />}
                  </MenuItem>
                );
              })}
            </div>
          </>}
          <div role="separator" className="project-menu-sep" />
          <MenuItem className="project-menu-item" danger disabled={busy} onClick={() => { close(); onTrash(); }}>
            <Icon name="trash" />Move to Trash
          </MenuItem>
        </>}
      </Dropdown>
    </div>
    {!dialog && <InlineError>{error}</InlineError>}
    {/* A rename given up on takes its failure with it: left behind, it would show under the project's row. */}
    {dialog === "rename" && <Modal open onClose={() => { if (!busy) { setDialog(null); setError(""); } }} title="Rename project">
      <form onSubmit={e => { e.preventDefault(); if (name.trim()) void save({ name: name.trim() }); }}>
        <Field label="Project name" htmlFor={`rename-${project.id}`}>
          <input autoFocus id={`rename-${project.id}`} className="field" value={name} onChange={e => setName(e.target.value)} />
        </Field>
        <InlineError>{error}</InlineError>
        <div className="flex justify-end gap-2 mt-3">
          <button type="button" className="btn-ghost" disabled={busy} onClick={() => { setDialog(null); setError(""); }}>Cancel</button>
          <button className="btn-primary" disabled={busy || !name.trim()}>Save</button>
        </div>
      </form>
    </Modal>}
  </>;
}

export const ProjectCard = memo(function ProjectCard({ p, lastEdited = relTime(p.updatedAt), notice, selected, selecting, onSelect, homes, here, refresh, move, onMove, sends, trashing, trashError }: DeviceActions & {
  trashing?: boolean; trashError?: string;
  sends?: FileSend[];
  move?: ProjectMove & {source:string};
  p: LibraryProject; lastEdited?: string; notice: string; selected: boolean; selecting: boolean; onSelect: (id: string, range: boolean) => void;
}) {
  const { items, startPaths, dismiss } = useUploader(p.id, p);
  const pending = useImportCount(p.id);
  const unavailable = !!p.offline || !!p.reconnecting;
  const projectPoster = usePoster(p.id, unavailable ? 0 : p.mediaCount, unavailable ? null : p.poster, p.device?.id);
  const sendPosters = useMemo(() => sendPosterUrls(sends, 480), [sends]);
  const [drop,setDrop]=useState("");
  async function moveToTrash() {
    const { trashed, failed } = await trashLibraryProjects([p]);
    if (p.device || failed.size) refresh?.();
    if (trashed.length) {
      announceTrashed(trashed);
      trashChanged();
    }
  }
  async function addRemote(sources:string[]) {
    if (!p.device || unavailable) return;
    try { setDrop("Adding files…"); await addDeviceFiles(p.device.id,p.id,sources); setDrop(""); refresh?.(); }
    catch(e) { setDrop(errorMessage(e)); }
  }
  const moving=move?.state==="copying"||move?.state==="finishing";
  const [failedPosters, setFailedPosters] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => { setFailedPosters(prev => prev.size ? new Set() : prev); }, [p.id, p.device?.id]);
  const hasProjectPoster = !!projectPoster && !failedPosters.has(projectPoster);
  const poster = hasProjectPoster ? projectPoster : sendPosters.find(url => !failedPosters.has(url));
  const showsPoster = !!poster;
  const { frame, ...flip } = useHoverFrames(p.id, p.poster, hasProjectPoster && !trashing, p.device?.id);
  const [sendPosterPortrait, setSendPosterPortrait] = useState(false);
  useEffect(() => { setSendPosterPortrait(false); }, [poster]);
  const portrait = p.settings.height > p.settings.width || (!hasProjectPoster && sendPosterPortrait);
  const checkbox = useRef<HTMLInputElement>(null);
  const checkboxId = `project-select-${p.device ? libraryKey(p) : p.id}`;
  function onRowClick(e: ReactMouseEvent) {
    if (selecting || e.metaKey || e.ctrlKey || e.shiftKey) {
      e.preventDefault();
      checkbox.current?.focus();
      onSelect(libraryKey(p), e.shiftKey);
      return;
    }
    if (p.device) seedRemoteProjectHint(p.device.id, p.device.name, p);
  }
  const device = here && (p.device ?? here);
  const deviceStatus = p.reconnecting ? " · Reconnecting…" : p.offline ? " · Offline" : "";
  const format = projectFormat(p.settings);
  const sizeInfo = projectSizeInfo(p);
  const contents = <>
    <div className="project-still">
      {showsPoster ? <>
        <ProjectPoster src={poster} decoding="async" alt="" className={portrait ? "portrait" : ""}
          onLoad={e => {
            if (!hasProjectPoster) setSendPosterPortrait(e.currentTarget.naturalHeight > e.currentTarget.naturalWidth);
          }}
          onError={() => {
            if (poster) setFailedPosters(prev => prev.has(poster) ? prev : new Set(prev).add(poster));
          }} />
        {/* While the pointer rests on the card, a few frames of the footage play over the poster. */}
        {frame && <img src={frame} alt="" className={portrait ? "project-flip portrait" : "project-flip"} />}
      </> : (
        <div className="project-placeholder"><Icon name="film" size={34} /></div>
      )}
    </div>
    <div className="project-caption">
      <h2 title={p.name}>{p.name}</h2>
      <p className="project-facts" id={`project-meta-${p.id}`}>
        {projectFacts(p).map((fact, i) => <span key={i} className="project-fact">{i > 0 && <span className="dot-sep" aria-hidden="true">·</span>}{fact}</span>)}
      </p>
      {device && <span className="device-pill" title={device.name + deviceStatus}>
        <ComputerIcon device={device} size={12} />
        <span className="device-pill-name">{device.name}</span>
        {!!p.device && !unavailable && <ConnectedDot />}
        {deviceStatus && <span className="device-pill-status">{deviceStatus}</span>}
      </span>}
      {!trashing && <ProjectActivityLine p={p} />}
    </div>
    {/* The count and the words of the project's workspace: open calls, flagged edits, to-dos, questions and suggestions that wait on the editor.
        While Scarlet is reconnecting to that computer, this says Reconnecting…; once confirmed offline, it says Reconnect instead. */}
    <div className="project-review" id={`project-review-${p.id}`}>
      {trashing ? <span className="project-trashing" role="status"><span className="project-activity-mark" data-state="working" aria-hidden />Moving to Trash…</span>
        : p.reconnecting ? <span className="device-reconnecting" role="status"><i aria-hidden />Reconnecting…</span>
        : p.offline && p.device ? <ReconnectButton device={p.device.id} name={p.device.name} onReconnected={refresh} />
        : p.pendingChanges > 0
        ? <span className="review-badge"><i aria-hidden />{p.pendingChanges} to review</span>
        : <span className="sr-only">Nothing to review</span>}
    </div>
    <div className="project-format" title={format.title}>{format.label}</div>
    <div className={`project-size${sizeInfo.empty ? " is-empty" : ""}`} id={`project-size-${p.id}`} title={sizeInfo.title}>
      <span className="project-size-total">{sizeInfo.label}</span>
      {sizeInfo.cacheLabel && <span className="project-size-cache">{sizeInfo.cacheLabel}</span>}
    </div>
    <time className="project-date" dateTime={p.updatedAt} title={projectDateTitle(p.updatedAt, p.createdAt)}>{lastEdited}</time>
  </>;
  const describedBy = [
    `project-meta-${p.id}`,
    p.activity?.length ? `project-activity-${p.id}` : "",
    !sizeInfo.empty ? `project-size-${p.id}` : "",
    `project-review-${p.id}`,
  ].filter(Boolean).join(" ");
  return (
    <Dropzone onPaths={trashing ? () => {} : p.device ? paths => void addRemote(paths) : startPaths}
      label={trashing ? "Moving to Trash…" : `Add files to ${p.name}`} notice={notice}
      className={`project-card${p.offline ? " device-offline" : p.reconnecting ? " device-reconnecting-card" : ""}${selected ? " is-selected" : ""}`}>
      <div className="project-entry" data-trashing={trashing || undefined} {...flip}>
        <label className="project-selector" title={`Select ${p.name} · Shift-click to select a range`}>
          <input ref={checkbox} id={checkboxId} type="checkbox" aria-label={`Select ${p.name}`} checked={selected} disabled={trashing}
            onChange={e => onSelect(libraryKey(p), (e.nativeEvent as MouseEvent).shiftKey)} />
        </label>
        {unavailable || trashing ? <div className="project-link" aria-disabled="true">{contents}</div> : selecting
          ? <label className="project-link" htmlFor={checkboxId} onClickCapture={onRowClick}>{contents}</label>
          : <NavLink to={projectAddress(p.id,p.device?.id)} reloadDocument={!!p.device} className="project-link" aria-label={`Open ${p.name}`} data-log-label="Open project"
              aria-describedby={describedBy} onClick={onRowClick}>{contents}</NavLink>}
        {!trashing && !!sends?.length && <div className="project-sends">
          {sends.map(send => <SendProgress key={`${send.source ?? ""}/${send.id}`} send={send} />)}
        </div>}
        {!selecting && !unavailable && !moving && !trashing && <ProjectActions project={p} homes={homes} here={here} refresh={refresh} onMove={onMove} onTrash={() => void moveToTrash()} />}
      </div>
      {trashError && <div className="px-3 pb-2"><InlineError>{trashError}</InlineError></div>}
      {!trashing && drop && <small role="status" className="block px-3 pb-2 text-[12px] text-muted [overflow-wrap:anywhere]">{drop}</small>}
      {!trashing && moving && move && (() => {
        const destName = homes?.find(d => d.id === move.destination)?.name ?? "device";
        const step = move.state === "finishing"
          ? "Finishing…"
          : move.phase === "checking"
            ? "Checking existing files…"
            : move.total
              ? Math.floor(100 * move.copied / move.total) + "%"
              : "Preparing…";
        const reused = move.reusedFiles ? `${plural(move.reusedFiles, "file")} already there` : "";
        const moveText = [`Moving to ${destName}`, step, reused].filter(Boolean).join(" · ");
        return <div className="project-move" role="status">
          <span className="project-move-text" title={moveText}>{moveText}</span>
          {move.state === "copying" && <button className="btn-quiet shrink-0" onClick={() => void deviceCall("/moves/" + move.source + "/" + move.id, "DELETE").then(() => onMove?.()).catch(e => setDrop(errorMessage(e)))}>Cancel</button>}
        </div>;
      })()}
      {!trashing && move?.state==="failed" && <InlineError>{move.error}</InlineError>}
      {!trashing && pending > 0 && <small role="status" className="block px-3 pb-2 text-[12px] text-muted">Adding {plural(pending, "file")}…</small>}
      <UploadList items={items} onDismiss={dismiss} />
    </Dropzone>
  );
});
