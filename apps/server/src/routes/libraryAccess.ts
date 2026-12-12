import type { Context } from "hono";
import { bearerToken, type AppEnv } from "../auth.js";
import { fromLinkedComputer } from "../devices/origin.js";
import { forbidden } from "../errors.js";
import { requestAttempt } from "../services/taskAttempt.js";

/** Desktop media URLs use query tokens. Linked viewers browse by ID, never by local path.
 * Headless sessions count as standalone too, regardless of which token or headers they send. */
export function canBrowseVideoFolders(c: Context<AppEnv>): boolean {
  return !c.var.standalone && !requestAttempt(c.req.raw);
}

export function canUseLibraryPaths(c: Context<AppEnv>): boolean {
  // A token in a preview URL is never permission to name a file on disk.
  return canBrowseVideoFolders(c) && !fromLinkedComputer() && bearerToken(c.req.header("authorization")) !== null;
}

/** Check before even looking up a file. Uploads and references to existing assets need no path access. */
export function requireLibraryPathAccess(c: Context<AppEnv>) {
  if (!c.var.editor || c.var.standalone) throw forbidden("Choose local files in Scarlet or upload the file instead.");
}
