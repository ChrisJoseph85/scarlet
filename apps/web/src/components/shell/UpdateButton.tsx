import { useEffect, useState } from "react";
import { Dropdown, MenuItem } from "./Dropdown";
import { updateAll } from "./ComputerUpdates";
import { useLocalUpdateCheck } from "../../lib/localUpdateCheck";
import { useLocalComputer } from "../../lib/linkedDevices";
import { ComputerIcon } from "../ui/ComputerIcon";
import { useNavigate } from "react-router-dom";
import { Icon } from "../ui/primitives";
import { useAppUpdate } from "../../lib/appUpdate";
import { canUpdate, useOtherComputersUpdate } from "../../lib/otherComputersUpdate";
import { updateSource } from "../../lib/updateStatus";
import { usePublishedUpdate, useReleaseChecks } from "../../lib/publishedUpdate";

const RING_R = 5.25;
const RING = 2 * Math.PI * RING_R;

export type UpdateTone = "ok" | "warn" | "busy" | "idle";

/** The header, editor menu and Settings sidebar all reflect the same update status. */
export function useUpdateMenu() {
  const local = useAppUpdate();
  const others = useOtherComputersUpdate();
  useReleaseChecks(updateSource() ? null : __SCARLET_RELEASE_CHANNEL__);
  const published = usePublishedUpdate();

  const localReady = local.canInstall;
  const publishedReady = !localReady && !local.updating && !local.restarting && !!published;
  const readyTotal = others.ready.length + Number(localReady || publishedReady);
  const available = readyTotal > 0;
  const error = local.error || others.error || others.computers.find(c => c.error)?.error || undefined;
  const restartingPeers = others.computers.filter(c => c.restarting);
  const peersRestarting = others.asking || restartingPeers.length > 0;
  const preparingPeers = others.computers.filter(
    c => !c.ready && !c.restarting && !c.blocked && !c.unavailable && !c.error && c.preparingPercent != null,
  );
  const progress = local.updating ? local.percent
    : preparingPeers.length === 1 ? preparingPeers[0]!.preparingPercent!
    : undefined;
  const singleReadyVersion = readyTotal !== 1 ? null
    : localReady ? (local.release ? local.ready : null)
    : publishedReady ? published!.version
    : others.ready[0]?.release ? others.ready[0].ready : null;

  let tone: UpdateTone = "idle";
  let label = "";
  let menuValue: string | undefined;
  let ariaLabel = "Scarlet updates";
  let title = "Check for Scarlet updates";
  let showSpinner = false;

  if (local.restarting) {
    tone = "busy";
    label = "Restarting…";
    menuValue = "Restarting…";
    ariaLabel = "Restarting Scarlet";
    title = "Restarting Scarlet to install update…";
    showSpinner = true;
  } else if (error) {
    tone = "warn";
    label = "Update issue";
    menuValue = "Issue";
    ariaLabel = "Scarlet update issue";
    title = error;
  } else if (available) {
    tone = "ok";
    label = "Update Scarlet";
    menuValue = readyTotal > 1 ? `${readyTotal} ready` : singleReadyVersion ? `v${singleReadyVersion}` : "Ready";
    ariaLabel = label;
    if (localReady && others.ready.length === 0) {
      title = local.release ? `Scarlet v${local.ready} is ready to install` : "Scarlet update is ready to install";
    } else if (publishedReady && others.ready.length === 0) {
      title = `Scarlet v${published!.version} is available to download`;
    } else if (!localReady && !publishedReady && others.ready.length === 1) {
      const peer = others.ready[0]!;
      title = peer.release ? `Scarlet v${peer.ready} is ready on ${peer.name}` : `Scarlet update is ready on ${peer.name}`;
    } else if ((localReady || publishedReady) && others.ready.length === 1) {
      title = `Scarlet updates ready on this computer and ${others.ready[0]!.name}`;
    } else {
      title = `Scarlet updates ready on ${readyTotal} computers`;
    }
  } else if (peersRestarting) {
    tone = "busy";
    label = "Updating…";
    menuValue = "Updating…";
    ariaLabel = "Updating Scarlet";
    title = restartingPeers.length === 1 ? `Restarting Scarlet on ${restartingPeers[0]!.name}…` : "Updating Scarlet on your computers…";
    showSpinner = true;
  } else if (local.updating || preparingPeers.length > 0) {
    tone = "busy";
    label = progress != null ? `Updating ${progress}%` : "Updating…";
    menuValue = label;
    ariaLabel = "Updating Scarlet";
    if (local.updating) {
      title = local.release ? `Downloading Scarlet v${local.updating.revision} · ${local.percent}%` : `Preparing Scarlet update · ${local.percent}%`;
    } else if (preparingPeers.length === 1) {
      const peer = preparingPeers[0]!;
      title = `Preparing Scarlet update on ${peer.name} · ${peer.preparingPercent}%`;
    } else {
      title = `Preparing Scarlet updates on ${preparingPeers.length} computers`;
      showSpinner = true;
    }
  }

  // A ready update or a problem on one computer can accompany a download on another.
  if (progress != null && (available || error || peersRestarting || local.restarting)) {
    const where = local.updating ? "here" : `on ${preparingPeers[0]!.name}`;
    title = `${title} · Updating ${where} (${progress}%)`;
  }

  return {
    local, others, publishedReady, preparingPeers,
    visible: tone !== "idle",
    tone,
    label,
    menuValue,
    ariaLabel,
    title,
    error,
    progress,
    showSpinner,
  };
}

function UpdateProgressRing({ percent }: { percent: number }) {
  const clamped = Math.max(0, Math.min(100, percent));
  // Keep 0% clean without a stray round-cap dot; once progress moves, keep a crisp visible arc.
  const shown = clamped > 0 ? Math.max(3, clamped) : 0;
  return <svg className="update-button-ring" viewBox="0 0 14 14" aria-hidden="true">
    <circle className="update-button-ring-track" cx="7" cy="7" r={RING_R} />
    <circle
      className="update-button-ring-arc"
      cx="7"
      cy="7"
      r={RING_R}
      strokeDasharray={RING}
      strokeDashoffset={RING * (1 - shown / 100)}
      style={shown === 0 ? { opacity: 0 } : undefined}
    />
  </svg>;
}

type Updates = ReturnType<typeof useUpdateMenu>;

const updateLink = "-mr-1.5 min-h-7 shrink-0 rounded px-1.5 text-[12px] font-medium text-ok underline-offset-2 enabled:hover:underline focus-visible:underline disabled:text-dim";

function ComputerUpdateItem({ device, name, version, restarting, disabled, onClick }: {
  device: ReturnType<typeof useLocalComputer>;
  name?: string;
  version?: string | null;
  restarting: boolean;
  disabled: boolean;
  onClick: () => void;
}) {
  return <div role="presentation" className="flex items-center gap-2.5 px-2.5 py-2 text-[12.5px] text-fg [&>.computer-icon]:me-0!">
    <ComputerIcon device={device} />
    <div className="min-w-0 flex-1 leading-snug">
      <div className="truncate" title={name}>{name ?? "This computer"}</div>
      {version && <div className="text-[11px] text-muted tabular-nums">v{version}</div>}
    </div>
    <button type="button" role="menuitem" className={updateLink}
      aria-label={`${restarting ? "Restarting Scarlet on" : "Update"} ${name ?? "this computer"}`}
      disabled={disabled} onClick={onClick}>
      {restarting ? "Restarting…" : "Update"}
    </button>
  </div>;
}

function DownloadItem({ device, name, percent }: {
  device: ReturnType<typeof useLocalComputer>;
  name: string;
  percent: number;
}) {
  const value = Math.max(0, Math.min(100, percent));
  return <div role="presentation" className="flex items-center gap-2.5 px-2.5 py-2 text-[12.5px] text-fg [&>.computer-icon]:me-0!">
    <ComputerIcon device={device} />
    <div className="min-w-0 flex-1">
      <div className="flex items-center gap-2">
        <span className="truncate">{name}</span>
        <span className="ml-auto text-muted tabular-nums">{value}%</span>
      </div>
      <div className="computer-update-progress" role="progressbar" aria-label={name}
        aria-valuenow={value} aria-valuemin={0} aria-valuemax={100}>
        <span style={{ width: `${value}%` }} />
      </div>
    </div>
  </div>;
}

function UpdateOptions({ updates, close }: { updates: Updates; close: () => void }) {
  const { local, others, publishedReady, error } = updates;
  const here = useLocalComputer();
  const check = useLocalUpdateCheck(local);
  const busy = local.restarting || others.asking || others.checking;
  const hasReady = local.canInstall || others.ready.length > 0;
  useEffect(() => { void others.refresh(); return local.clearRefusal; }, [others.refresh, local.clearRefusal]);

  return <>
    {local.updating && <DownloadItem device={here} name="This computer" percent={local.percent} />}
    {(local.canInstall || local.restarting) && <ComputerUpdateItem device={here}
      restarting={local.restarting}
      version={local.release ? local.ready : null} disabled={busy} onClick={() => void local.install()} />}
    {publishedReady && check.published && <MenuItem onClick={check.download}>
      <Icon name="update" />Download <span className="ml-auto text-muted tabular-nums">v{check.published.version}</span>
    </MenuItem>}
    {others.computers.map(peer => updates.preparingPeers.includes(peer)
      ? <DownloadItem key={peer.id} device={peer} name={peer.name} percent={peer.preparingPercent!} />
      : canUpdate(peer) && <ComputerUpdateItem key={peer.id} device={peer}
      name={peer.name} restarting={others.pending.includes(peer.id)}
      version={peer.release ? peer.ready : null} disabled={busy} onClick={() => void others.requestOne(peer)} />)}
    {!error && hasReady &&
      <div className="px-2.5 py-1 text-[11px] text-muted">Scarlet restarts after each update.</div>}
    {(error || check.failed) && <div role="alert" className="px-2.5 py-1 text-xs text-warn break-words">
      {error || (typeof check.status === "string" && check.status)}
    </div>}
    <div role="separator" className="my-1 border-t border-line" />
    <div role="presentation" className="flex items-center gap-2.5 pr-2.5">
      <MenuItem to="/settings#updates" onClick={close}><Icon name="settings" />Update details</MenuItem>
      {hasReady && <button type="button" role="menuitem" className={updateLink} disabled={busy}
        onClick={() => void updateAll(updates)}>Update all</button>}
    </div>
  </>;
}

export function UpdateShortcut({ updates, workspace = false }: {
  updates: ReturnType<typeof useUpdateMenu>;
  workspace?: boolean;
}) {
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const { tone, label, ariaLabel, title, progress, showSpinner } = updates;
  const downloading = !!updates.local.updating || updates.preparingPeers.length > 0;
  const showMenu = downloading || tone === "ok" || (open && (tone === "warn" || updates.local.restarting || updates.others.asking));
  if (!updates.visible || (workspace && !showMenu)) return null;
  const toneClass = tone === "ok" ? "is-ready" : tone === "warn" ? "is-warn" : "is-busy";
  if (showMenu) return <Dropdown floating align="right" width={262} label="Update Scarlet"
    description={title} triggerTitle={workspace ? title : undefined} triggerClass={`update-trigger ${toneClass}`} onOpenChange={setOpen}
    button={<>
      {progress != null ? <UpdateProgressRing percent={progress} />
        : downloading ? <span className="update-trigger-spinner" aria-hidden="true" />
        : <Icon name="update" size={14} />}
      {!workspace && <>
        <span className="update-trigger-text">
          <span className="update-trigger-label">Update Scarlet</span>
          {progress != null && <> <span className="update-trigger-pct">{progress}%</span></>}
        </span>
        <Icon name="down" size={11} />
      </>}
    </>}>
    {close => <UpdateOptions updates={updates} close={close} />}
  </Dropdown>;

  return <button type="button" className={`update-trigger ${toneClass}`} data-tauri-drag-region="false"
    aria-label={ariaLabel} aria-description={title} onClick={() => void navigate("/settings#updates")}>
    {showSpinner ? <span className="update-trigger-spinner" aria-hidden="true" /> : <Icon name="update" size={14} />}
    <span className="update-trigger-text">{label}</span>
  </button>;
}

export function UpdateButton() {
  return <UpdateShortcut updates={useUpdateMenu()} />;
}
