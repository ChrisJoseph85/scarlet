import type { DeviceIdentity, LinkedDevicesView, ProjectSummary } from "@scarlet/shared";
import { ScarletApiError } from "@scarlet/shared/clientTransport";
import { clientForDevice, errorMessage } from "../../lib/client";
import { setTrashMove, useLibraryTrash } from "../../stores/libraryTrash";
import { useProjectStore } from "../../stores/project";
import { closeTrashedTab, tabKey } from "../../stores/projectTabs";
import { peerStatus } from "../../lib/deviceScope";
import { changeFileSend, removeCachedProject } from "../../lib/linkedDevices";
import { emptyFolderMessage, expandDroppedPaths } from "../../lib/expandMediaPaths";

export type LibraryProject = ProjectSummary & { device?: DeviceIdentity; offline?: boolean; reconnecting?: boolean };
export const libraryKey = (p: LibraryProject) => tabKey(p.id, p.device?.id);

export async function trashLibraryProjects(projects: LibraryProject[]) {
  // Reserve the entire selection before waiting for the first computer to answer.
  const moves = new Map(useLibraryTrash.getState().moves);
  const targets = projects.filter(p => {
    const key = libraryKey(p);
    const move = moves.get(key);
    if (move === "moving" || move === "moved") return false;
    moves.set(key, "moving");
    return true;
  });
  if (targets.length) useLibraryTrash.setState({ moves });
  const trashed: Pick<LibraryProject, "id" | "name" | "device">[] = [];
  const failed = new Set<string>();
  for (const p of targets) {
    const key = libraryKey(p);
    try {
      if (p.device) await clientForDevice(p.device.id).deleteProject(p.id);
      else await useProjectStore.getState().deleteProject(p.id);
    } catch (e) {
      // Another window may have moved it first. Only count it as moved if this computer confirms it.
      const missing = e instanceof ScarletApiError && e.status === 404;
      const alreadyTrashed = missing && await clientForDevice(p.device?.id).trash()
        .then(r => r.projects.some(item => item.id === p.id)).catch(() => false);
      if (!alreadyTrashed) {
        setTrashMove(key, { error: `${p.name}: ${missing ? "This project is no longer available." : errorMessage(e)}` });
        failed.add(key);
        continue;
      }
      if (!p.device) void useProjectStore.getState().loadList();
    }
    if (p.device) removeCachedProject(p.device.id, p.id);
    closeTrashedTab(key);
    trashed.push({ id: p.id, name: p.name, device: p.device });
    setTrashMove(key, "moved");
  }
  if (trashed.length) window.dispatchEvent(new Event("scarlet:file-sends"));
  return { trashed, failed };
}

/** The library and sample offer the same destinations, including during startup. */
export function projectComputers(view: LinkedDevicesView | null) {
  const peerDevices = (view?.peers ?? []).filter(d => d.id !== view?.device.id);
  const homes: DeviceIdentity[] = view?.state === "on" && peerDevices.length
    ? [view.device, ...peerDevices.filter(p => peerStatus(p) === "online")] : [];
  const connecting = peerDevices.length > 0 && homes.length <= 1
    && ((view?.state === "starting" && !view.error) || peerDevices.some(p => peerStatus(p) === "reconnecting"));
  return { peerDevices, homes, here: view?.device, connecting };
}

/** Hand files to this computer's engine, which sends them to the other one while the window carries on. */
export async function addDeviceFiles(device:string,project:string,paths:string[]) {
  const { files, emptyFolders }=await expandDroppedPaths(paths);
  if (files.length) await changeFileSend("POST","",{destination:device,projectId:project,sources:files});
  if (!files.length && emptyFolders.length) throw new Error(emptyFolderMessage(emptyFolders));
}
