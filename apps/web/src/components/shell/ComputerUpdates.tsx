import type { ReactNode } from "react";
import type { ComputerUpdate } from "@scarlet/shared";
import type { useAppUpdate } from "../../lib/appUpdate";
import { useLocalComputer } from "../../lib/linkedDevices";
import type { UpdateStatusText, useLocalUpdateCheck } from "../../lib/localUpdateCheck";
import { canUpdate, waitingForUpdate, type useOtherComputersUpdate } from "../../lib/otherComputersUpdate";
import { ComputerIcon, ConnectedDot } from "../ui/ComputerIcon";

export type UpdateTargets = {
  local: ReturnType<typeof useAppUpdate>;
  others: ReturnType<typeof useOtherComputersUpdate>;
};

function readyCount({ local, others }: UpdateTargets) {
  return others.ready.length + Number(local.canInstall);
}

export function updateAll({ local, others }: UpdateTargets) {
  if (!local.canInstall) return others.request();
  return local.install(others.ready.length ? others.request : undefined);
}

function ComputerRow({ device, here, installed, nextVersion, status, warn, working, progress, children }: {
  device: Pick<ComputerUpdate, "name" | "kind" | "unavailable">; here?: boolean; installed: string; nextVersion?: string | null;
  status: UpdateStatusText; warn?: boolean; working?: boolean; progress?: number; children?: ReactNode;
}) {
  const unnamed = here && (device.name === "This device" || device.name === "This computer");
  const ready = typeof status !== "string";
  const targetVersion = (ready ? status.readyVersion : null) ?? nextVersion ?? null;
  const clamped = progress != null ? Math.max(0, Math.min(100, progress)) : undefined;
  const connected = !here && device.unavailable !== "offline" && device.unavailable !== "reconnecting";
  return <div className="computer-update-row">
    <ComputerIcon device={device} size={18} />
    <div className="computer-update-details">
      <strong className="computer-update-name">
        <span className="min-w-0">{unnamed ? "This computer" : device.name}</span>
        {connected && <ConnectedDot />}
      </strong>
      <div className="computer-update-info">
        <span className="whitespace-nowrap">{installed}{targetVersion && <span className="computer-update-next whitespace-nowrap"> → v{targetVersion}</span>}</span>
        {here && !unnamed && <span className="whitespace-nowrap">This computer</span>}
        <span aria-live="polite" className={ready || !status ? "sr-only" : warn ? "computer-update-status is-warn" : undefined}>{ready ? "Update ready" : status}</span>
      </div>
      {clamped != null && <div className="computer-update-progress" role="progressbar" aria-label="Update progress" aria-valuenow={clamped} aria-valuemin={0} aria-valuemax={100}>
        <span style={{ width: `${clamped > 0 ? Math.max(2, clamped) : 0}%` }} />
      </div>}
    </div>
    {working ? <span aria-hidden="true" className="computer-update-spinner" /> : children}
  </div>;
}

const WAITING = "Update found. Not ready yet.";
const preparing = (percent: number) => `Preparing ${percent}%`;

function peerStatus(computer: ComputerUpdate, pending: boolean) {
  const { restarting, blocked, error, ready, unavailable } = computer;
  if (restarting) return "Restarting Scarlet…";
  if (pending) return "Requesting update…";
  if (blocked) return blocked;
  if (error) return error;
  if (unavailable === "offline") return "Offline";
  if (unavailable === "reconnecting") return "Reconnecting…";
  if (unavailable) return computer.version ? "No response" : "";
  if (!ready && computer.preparingPercent != null) return preparing(computer.preparingPercent);
  if (computer.check === "checking") return "Checking for updates…";
  if (ready) return { readyVersion: computer.release ? ready : null };
  switch (computer.check) {
    case "current": return "Scarlet is up to date.";
    case "available": return WAITING;
    case "failed": return "Couldn’t check for updates.";
    case "unsupported": return "Check on that computer.";
    default: return "No update ready";
  }
}

type UpdateControls = UpdateTargets & { check: ReturnType<typeof useLocalUpdateCheck> };

function UpdateActions({ local, others, check }: UpdateControls) {
  const busy = local.restarting || others.asking || others.checking;
  return <div className="computer-update-actions">
    <button type="button" className="btn-quiet"
      aria-label={others.visible ? "Check all computers for updates" : "Check this computer for updates"}
      disabled={check.checking || busy || (!!local.updating && !others.visible)}
      onClick={() => { void check.check(); void others.check(); }}>
      {others.visible ? "Check all" : "Check"}
    </button>
    {readyCount({ local, others }) > 1 && <button type="button" className="btn-primary" disabled={busy}
      onClick={() => void updateAll({ local, others })}>Update all</button>}
  </div>;
}

export function ComputerUpdates({ local, others, check }: UpdateControls) {
  const localDevice = useLocalComputer();
  const count = readyCount({ local, others });
  const busy = local.restarting || others.asking || others.checking;
  const hereStatus = local.restarting ? "Restarting Scarlet…"
    : local.updating ? preparing(local.percent)
    : check.waiting ? WAITING : check.status || "No update ready";
  const herePublished = !local.canInstall && !local.updating && !local.restarting && !check.waiting ? check.published : null;
  const hereWarn = !local.restarting && (!!local.error || check.failed);

  const hereNextVersion = local.updating && local.release ? local.updating.revision : herePublished?.version;
  const hereProgress = local.updating ? local.percent : undefined;

  function update(label: string, run?: () => void) {
    return <button type="button" className={run && count === 1 ? "btn-primary" : "btn-ghost"}
      aria-label={label} disabled={busy || !run} onClick={run}>Update</button>;
  }

  return <section className="computer-updates" aria-label="Scarlet updates">
    <header className="computer-updates-header">
      <h2>Scarlet updates</h2>
      <UpdateActions local={local} others={others} check={check} />
    </header>
    <ComputerRow device={localDevice} here status={hereStatus} warn={hereWarn} working={local.restarting}
      installed={`v${__SCARLET_VERSION__}`} nextVersion={hereNextVersion} progress={hereProgress}>
      {local.canInstall ? update("Update this computer", () => local.install())
        : local.updating || check.waiting ? update("Update this computer")
        : herePublished && <button type="button" className={count === 0 ? "btn-primary" : "btn-ghost"} onClick={check.download}>Download</button>}
    </ComputerRow>
    {others.computers.map(computer => {
      const { id, name, version, release, appVersion, unavailable } = computer;
      const pending = others.pending.includes(id);
      const installed = release ? version : appVersion;
      const peerWarn = !computer.restarting && !pending && (!!computer.error || !!computer.blocked || computer.check === "failed");
      const peerProgress = !computer.ready && !computer.restarting && !pending && !unavailable && !computer.blocked && !computer.error
        && computer.preparingPercent != null ? computer.preparingPercent : undefined;
      return <ComputerRow key={id} device={computer} status={peerStatus(computer, pending)} warn={peerWarn}
        installed={installed ? `${unavailable ? "Last known " : ""}v${installed}` : "Version unavailable"}
        working={computer.restarting || pending} progress={peerProgress}>
        {canUpdate(computer) ? update(`Update ${name}`, () => { local.clearRefusal(); void others.requestOne(computer); })
          : waitingForUpdate(computer) && update(`Update ${name}`)}
      </ComputerRow>;
    })}
    {others.error && <div role="alert" className="computer-updates-error">
      <span>{others.error}</span>
      <button type="button" className="btn-quiet" onClick={others.clearError}>Dismiss</button>
    </div>}
  </section>;
}
