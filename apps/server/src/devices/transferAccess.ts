import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { basename, dirname } from "node:path";
import type { Ctx } from "../context.js";
import { forbidden } from "../errors.js";
import type { MediaAccess } from "../routes/mediaImportAccess.js";
import { fileIdentity, fileVersion, localPath } from "../services/requestedMedia.js";
import type { DeviceLinks } from "./links.js";

/** Persist with the job. A pause, retry or engine restart must never turn a path into fresh authority. */
export interface TransferApproval { pairing: string; version: string; grant?: string }

export function transferCheck(ctx: Ctx, peer: string, projectId: string, path: string, approval: TransferApproval) {
  const allowed = ctx.db.prepare(`SELECT 1 FROM device_peers WHERE id=? AND removed=0 AND transfer_key=?
    AND (? IS NULL OR EXISTS (SELECT 1 FROM transfer_grants WHERE id=? AND pairing=transfer_key AND project_id=? AND folder=?))`);
  const folder = dirname(path);
  const grant = approval.grant ?? null;
  return (info?: Stats) => {
    if (!allowed.get(peer, approval.pairing, grant, grant, projectId, folder)) throw forbidden("Transfer access revoked.");
    if (info && (!info.isFile() || info.nlink !== 1 || fileVersion(path, info) !== approval.version)) {
      throw forbidden("The approved file changed. Ask the editor to approve the transfer again.");
    }
  };
}

/** Ask for the real names, never aliases supplied by the caller. Do not probe the disk until approved. */
export async function approveTransfers(links: DeviceLinks, access: MediaAccess, peer: string, projectId: string,
  sources: string[], request: AbortSignal) {
  const { ctx } = links;
  const signal = AbortSignal.any([request, ctx.shutdown]);
  const groups = new Map<string, Set<string>>();
  for (const input of sources) {
    const path = localPath(input);
    const folder = dirname(path);
    if (!groups.has(folder)) groups.set(folder, new Set());
    groups.get(folder)!.add(path);
  }
  const { pairing, destination, projectName } = await links.transferDestination(peer, projectId);
  const approvals = new Map<string, TransferApproval>();
  for (const [folder, paths] of groups) {
    const grant = () => (ctx.db.prepare("SELECT id FROM transfer_grants WHERE pairing=? AND project_id=? AND folder=?")
      .get(pairing, projectId, folder) as { id: string } | undefined)?.id;
    let permission = grant();
    const files = [...paths].map(path => basename(path));
    const decision = permission ? "folder" : await access.ask({ destination, projectName, projectId, folder, files }, signal);
    if (decision === "deny" || signal.aborted) throw forbidden("Transfer not approved.");
    for (const path of paths) {
      signal.throwIfAborted();
      const { info } = await fileIdentity(path);
      const approval = { pairing, version: fileVersion(path, info), grant: permission };
      transferCheck(ctx, peer, projectId, path, approval)(info);
      approvals.set(path, approval);
    }
    if (decision === "folder" && !permission) {
      signal.throwIfAborted();
      ctx.db.prepare(`INSERT OR IGNORE INTO transfer_grants(id, pairing, destination, project_id, project_name, folder)
        VALUES (?, ?, ?, ?, ?, ?)`).run(randomUUID(), pairing, destination, projectId, projectName, folder);
      permission = grant();
      if (!permission) throw forbidden("Transfer access revoked.");
      for (const path of paths) approvals.get(path)!.grant = permission;
      access.changed();
    }
  }
  return approvals;
}
