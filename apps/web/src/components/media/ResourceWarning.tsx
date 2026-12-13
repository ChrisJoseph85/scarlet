import type { ResourcePressure } from "@scarlet/shared";
import { activeDevice } from "../../lib/client";
import { fmtBytes } from "../../lib/format";
import { cachedComputer } from "../../lib/linkedDevices";
import { isRunningTranscriptionTask } from "../../lib/transcriptionProgress";
import { useProjectStore } from "../../stores/project";
import { Icon } from "../ui/primitives";

export function resourceWarningLabel(resources?: ResourcePressure) {
  if (resources?.disk) return resources.memory ? "Low disk space and memory" : "Low disk space";
  if (resources?.memory) return "Low memory";
}

/** Show the host of the open project. Storage settings on the viewing computer can point at a different drive. */
export function ResourceWarning() {
  const resources = useProjectStore(s => s.current?.resources);
  const waiting = useProjectStore(s => !!s.current?.resources && !s.current.project.mediaPaused && s.current.tasks.some(task =>
    isRunningTranscriptionTask(task) && !!task.progress?.blockedBy));
  const label = resourceWarningLabel(resources);
  if (!label || !resources) return null;
  const { disk, memory } = resources;
  const computer = activeDevice ? cachedComputer(activeDevice).name : "this computer";
  const critical = disk?.level === "critical" || memory === "critical";
  const steps: string[] = [];
  if (disk) {
    // Round up so following the advice frees enough space to cross the engine's actual threshold.
    const step = 256 * 1024 ** 2;
    const needed = Math.ceil((disk.criticalBytes - disk.freeBytes) / step) * step;
    steps.push(needed > 0 ? `Free up at least ${fmtBytes(needed)} on the library drive.` : "Free up space on the library drive to avoid delays.");
  }
  if (memory) steps.push("Close unused apps to free up memory.");
  if (critical) steps.push(waiting ? "Transcription will resume automatically." : "Waiting jobs resume automatically.");
  return <div className="simple-banner resource-warning" role={critical ? "alert" : "status"}>
    <Icon name="warning" size={14} />
    <span><strong>{label} on {computer}</strong>{disk && ` · ${fmtBytes(disk.freeBytes)} free`}
      <span className="block text-muted">{steps.join(" ")}</span>
    </span>
  </div>;
}
