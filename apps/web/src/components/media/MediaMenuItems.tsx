import { useMemo } from "react";
import { cachedShare, type FileSend } from "@scarlet/shared";
import { pct, plural } from "../../lib/format";
import { blurOnPointerClick } from "../../lib/hotkeys";
import { cachedComputer } from "../../lib/linkedDevices";
import { isRunningTranscriptionTask, mediaProblems, mediaWarningLabel, transcriptionHold, transcriptionProgressLabel } from "../../lib/transcriptionProgress";
import { useProjectStore } from "../../stores/project";
import { useExportStatus } from "../review/ExportMenuItem";
import { MenuItem } from "../shell/WorkspaceNavigation";
import { Icon, type IconName } from "../ui/primitives";
import { ProgressLine } from "../ui/ProgressLine";
import { resourceWarningLabel } from "./ResourceWarning";
import { cachePercent, useSourceCaches, useSourceCachesValue } from "./sourceCaches";
import { sendStatus } from "./SendProgress";
import { useProjectTransfers } from "./useProjectTransfers";
import { useMediaProcessing } from "./useMediaProcessing";

/**
 * What's wrong with the project's media, in a few words, or nothing. A file Scarlet couldn't read or a transcription
 * that stopped is explained only in Media, so the Media button is marked until it's dealt with.
 * A transcription the pause stopped isn't one: it starts again on resume. A file that failed to import never became
 * the project's, so only Media's list of imports says why: `importFailed` marks it the same way.
 */
export function useMediaWarning(importFailed = false): string | undefined {
  const media = useProjectStore(s => s.current?.media);
  const tasks = useProjectStore(s => s.current?.tasks);
  const paused = useProjectStore(s => !!s.current?.project.mediaPaused);
  const resources = useProjectStore(s => resourceWarningLabel(s.current?.resources));
  return useMemo(() => mediaWarningLabel(mediaProblems(tasks ?? [], media ?? [], paused)) ?? (importFailed ? "Some files need attention" : resources),
    [tasks, media, paused, importFailed, resources]);
}

/** Media shows only the initial playback copies of newly added videos, weighted by duration. */
export function useVideoCaching() {
  const media = useProjectStore(s => s.current?.media) ?? [];
  const paused = useProjectStore(s => !!s.current?.project.mediaPaused);
  const { caches } = useSourceCaches();
  const listed = media.filter(m => m.kind === "video" && caches.get(m.id)?.initial)
    .map(m => ({ seconds: m.duration ?? 0, cache: caches.get(m.id)! }));
  const active = !paused && listed.some(v => v.cache.state === "caching");
  const measured = listed.some(({ cache }) => cache.state === "ready" || (cache.state === "caching" && cache.progress != null));
  const progress = active && measured ? cachedShare(listed) : undefined;
  const percent = progress != null ? cachePercent({ progress }) : undefined;
  return {
    paused, active, progress, percent,
    label: !active ? undefined : percent ? `Caching ${percent}` : "Caching",
  };
}

/** The empty chat can reassure the editor during any video cache, including a later rebuild. */
export function useVideoCachingActive(): boolean {
  const media = useProjectStore(s => s.current?.media);
  const paused = useProjectStore(s => !!s.current?.project.mediaPaused);
  const caching = useSourceCachesValue(caches => (media ?? []).some(m => m.kind === "video" && caches.get(m.id)?.state === "caching"));
  return !paused && caching;
}

export function useTranscriptionStatus(): { active: boolean; queued: boolean; hold?: string; progress?: number; percent?: string } {
  const tasks = useProjectStore(s => s.current?.tasks);
  const media = useProjectStore(s => s.current?.media);
  return useMemo(() => {
    const running = (tasks ?? []).filter(isRunningTranscriptionTask);
    if (!running.length) return { active: false, queued: false };
    const held = running.find(t => t.progress?.blockedBy);
    if (held && running.every(t => t.progress?.blockedBy || t.progress?.stage === "queued" || t.state === "queued")) {
      return { active: true, queued: false, hold: transcriptionHold(held.progress) };
    }
    if (running.every(t => t.progress?.stage === "queued")) return { active: true, queued: true };
    if (!running.some(t => t.progress && t.progress.stage !== "queued")) return { active: true, queued: false };
    const durations = new Map((media ?? []).map(m => [m.id, m.duration || 1]));
    let total = 0;
    let done = 0;
    for (const task of running) {
      const weight = (task.context.mediaId && durations.get(task.context.mediaId)) || 1;
      total += weight;
      const fraction = task.progress && task.progress.stage !== "queued" ? task.progress.fraction : 0;
      done += weight * fraction;
    }
    const progress = total > 0 ? Math.min(1, done / total) : undefined;
    const percent = progress != null ? transcriptionProgressLabel({ stage: "transcribing", fraction: progress }) : undefined;
    return { active: true, queued: false, progress, percent };
  }, [tasks, media]);
}

interface MediaActivity {
  icon: IconName;
  label: string;
  percent?: string;
  progress?: number;
  held?: boolean;
}

function transferActivity(send: FileSend) {
  const computer = cachedComputer(send.source ?? send.destination).name;
  const { phase, barValue, statusParts } = sendStatus(send, computer);
  const verb = send.source ? "Receiving" : "Sending";
  const label = send.state === "paused" ? "Paused"
    : send.state === "waiting" || phase === "stalled" ? "Waiting"
    : phase === "checking" ? "Checking"
    : phase === "connecting" ? "Connecting"
    : phase === "finishing" ? "Saving"
    : phase === "downloading" ? "Downloading" : verb;
  const progress = send.total > 0 && barValue != null ? Math.min(barValue, .99) : undefined;
  const file = send.files > 1 ? `file ${send.file} of ${send.files}` : send.name;
  const detail = [`${verb} ${file} ${send.source ? "from" : "to"} ${computer}`, ...statusParts].join(" · ");
  const icon: IconName = send.state === "paused" ? "pause" : send.state === "waiting" || phase === "stalled" ? "clock"
    : send.source ? "down" : "upload";
  return { label, icon, progress, percent: progress == null ? undefined : pct(progress), detail,
    held: send.state !== "sending" || phase === "stalled" };
}

/** Shared summary for the header's Media button: active work, progress, and anything needing the editor. */
export function useMediaSummary(importing: number, importFailed = false) {
  const { sends } = useProjectTransfers();
  const send = sends.find(s => s.state === "sending") ?? sends.find(s => s.state !== "failed");
  const transfer = send && transferActivity(send);
  const job = useExportStatus();
  const warning = useMediaWarning(importFailed) ?? (sends.some(s => s.state === "failed") ? "Transfer failed" : undefined);
  const caching = useVideoCaching();
  const transcribing = useTranscriptionStatus();
  const adding = importing > 0 ? `Adding ${plural(importing, "file")}` : undefined;
  const showTranscription = !caching.paused && transcribing.active;
  const transcription = showTranscription ? transcribing.hold ?? "Transcription in progress" : undefined;
  const transcriptionValue = !showTranscription ? undefined
    : transcribing.hold ? transcribing.hold
    : transcribing.queued ? "Queued"
    : transcribing.percent ? `Transcribing ${transcribing.percent}` : "Transcribing";
  const activities: MediaActivity[] = [];
  if (transfer) activities.push(transfer);
  if (job.running) activities.push({ label: "Exporting", icon: "export", progress: job.progress,
    percent: job.progress == null ? undefined : pct(job.progress) });
  if (caching.active) activities.push({ label: "Caching", icon: "stack", percent: caching.percent, progress: caching.progress });
  if (!transfer && adding && !caching.paused) activities.push({ label: adding, icon: "plus" });
  const details = [warning, transfer?.detail, job.running ? job.description : undefined];
  const description = [
    ...details,
    caching.paused ? "Media processing is paused" : undefined,
    !caching.paused ? adding : undefined,
    caching.label,
    transcription,
  ].filter(Boolean).join(". ") || undefined;
  const hoverParts = [
    ...details,
    caching.paused ? "Paused" : undefined,
    !caching.paused ? adding : undefined,
    caching.label,
    transcriptionValue,
  ].filter(Boolean) as string[];
  const title = hoverParts.length ? `Media · ${hoverParts.join(". ")}` : "Media";
  return { warning, description, title, activities: activities.slice(0, 2) };
}

/**
 * Media stays one button as work starts and finishes. Progress ticks stay local to the header.
 */
export function MediaButton({ importing, importFailed, onOpen }: {
  importing: number;
  importFailed?: boolean;
  onOpen(): void;
}) {
  const { warning, description, title, activities } = useMediaSummary(importing, importFailed);
  return <button type="button" data-media-toggle="" className={`btn-icon simple-media${activities.length ? " is-busy" : ""}${warning ? " needs-you" : ""}`}
    aria-label="Media" aria-haspopup="dialog" aria-description={description} title={title} onClick={e => { blurOnPointerClick(e); onOpen(); }}>
    <Icon name="film" size={14} />
    {activities.length > 0 && <span className="media-activities" aria-hidden="true">
      {activities.map(({ label, icon, percent, progress, held }) => <span className="media-activity" key={label}>
        <Icon name={icon} size={12} />
        <span className="media-activity-label">{label}</span>
        {percent && <span className="media-activity-percent">{percent}</span>}
        {!held && <ProgressLine progress={progress} />}
      </span>)}
    </span>}
  </button>;
}

/**
 * Keep the same action in the workspace's More menu while there is work to pause, or while it is paused. The row says
 * what it pauses: the chat's own Pause holds editing, and this one sits at the top of ⋯.
 */
export function CachingMenuItem({ close }: { close(): void }) {
  const processing = useMediaProcessing();

  if (!processing.available) return null;
  return <MenuItem disabled={processing.busy} onClick={async () => {
    if (await processing.toggle()) close();
  }}>
    <Icon name={processing.icon} />{processing.error || processing.description}
  </MenuItem>;
}
