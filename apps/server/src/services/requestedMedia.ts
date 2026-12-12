import { createHash, randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { access, opendir, realpath, stat } from "node:fs/promises";
import { extname, isAbsolute, join, normalize, parse, relative, sep } from "node:path";
import { requestText, type Task } from "@scarlet/shared";
import type { Ctx } from "../context.js";
import { badRequest, forbidden, HttpError } from "../errors.js";
import { VIDEO_EXTENSIONS } from "./folderMedia.js";
import { resolveHomeDir } from "./videoFolders.js";
import { isInsideDir, samePathKey } from "./videoFolderScan.js";

const otherMedia = new Set([
  ".wav", ".wave", ".mp3", ".aac", ".m4a", ".aif", ".aiff", ".flac", ".ogg", ".opus", ".wma", ".caf",
  ".jpg", ".jpeg", ".png", ".heic", ".heif", ".gif", ".tif", ".tiff", ".webp", ".avif", ".bmp",
]);
const supported = (ext: string) => VIDEO_EXTENSIONS.has(ext) || otherMedia.has(ext);
const unsafeText = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/u;
const windows = process.platform === "win32";

export function localPath(input: string) {
  // In particular, a UNC or device name can make checking a path contact another computer.
  if (!isAbsolute(input) || input.split(windows ? /[\\/]/ : sep).includes("..") || unsafeText.test(input) ||
      input.startsWith("//") || (windows && (!/^[a-z]:[\\/]/i.test(input) || input.slice(2).includes(":")))) {
    throw badRequest("invalid_path", "Give a full local path without parent references.");
  }
  return normalize(input);
}

export function isLocalMediaName(name: string) {
  return !unsafeText.test(name) && supported(extname(name).toLowerCase());
}

export function localMediaPath(input: string) {
  const path = localPath(input);
  if (!supported(extname(path).toLowerCase())) throw badRequest("invalid_media", "Choose an audio, video or image file.");
  return path;
}

// The same file can be stored as a private library copy. Use the importer's persistent retry key
// so a repeat call or a simultaneous request in another engine gets the same media item.
export async function fileIdentity(path: string) {
  const canonical = await realpath(path).catch(() => undefined);
  if (!canonical) throw badRequest("path_not_found", "Scarlet could not open the requested file. Check its location and permissions.");
  if (relative(path, canonical) !== "") throw forbidden("Choose the original file directly. Links and redirected folders cannot grant access.");
  const info = await stat(canonical).catch(() => undefined);
  if (!info?.isFile()) throw badRequest("invalid_media", "Choose a regular media file.");
  return { importId: fileVersion(canonical, info), info };
}

export function fileVersion(canonical: string, info: Stats) {
  return fileImportId(JSON.stringify([canonical, info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs]));
}

export function fileImportId(identity: string) {
  const key = createHash("sha256").update(identity).digest("hex");
  return `${key.slice(0, 8)}-${key.slice(8, 12)}-4${key.slice(13, 16)}-a${key.slice(17, 20)}-${key.slice(20, 32)}`;
}

// WAV and WAVE are two spellings of the same audio format, including a spoken “wave file”.
const waveFormat = /^\.?wav(?:e)?(?: files?)?$/i;
const homeFolders = ["Downloads", "Desktop", "Movies", "Videos", "Documents", "Pictures", "Music"];
const words = (s: string) => s.normalize("NFC").toLowerCase().split(/[^\p{L}\p{N}\p{M}]+/u).filter(Boolean);

const escapeLiteral = (text: string) => text.replace(/[.*+?^$()|[\]\\]/g, "\\$&");

// A named file isn't permission to search for its extension, and a folder in a path isn't
// permission to search its parent. Allow sentence punctuation after the name.
function mentioned(messages: string[], pattern: string, insensitive = true) {
  const name = new RegExp(String.raw`(?<![\p{L}\p{N}\p{M}_./\\-])` + pattern +
    String.raw`(?![\p{L}\p{N}\p{M}_/\\-]|\.[\p{L}\p{N}.])`, insensitive ? "iu" : "u");
  return messages.some(message => name.test(message));
}

// Never infer scope from the earlier chat, a skill, a model's question, or an attached document.
// This is a ceiling on what can be requested. The local editor still approves the exact search.
export function requestedSearch(ctx: Ctx, task: Task, folder: string, terms: string[]) {
  const messages = [requestText(task), ...ctx.repos.taskEvents.list(task.id, "questionsAndAnswers")
    .filter(e => e.type === "answer").map(e => e.text)];
  const home = resolveHomeDir(ctx);
  const alias = homeFolders.find(name => name.toLowerCase() === folder.toLowerCase());
  const target = alias ? join(home, alias) : /^~[\\/]/.test(folder) ? join(home, folder.slice(2)) : folder;
  if (folder.split(/[\\/]/).some(part => part.startsWith(".")) || unsafeText.test(folder)) {
    throw badRequest("invalid_folder", "Choose a visible folder without parent references.");
  }
  if (!isAbsolute(target)) throw badRequest("invalid_folder", "Confirm the intended folder by name with task_question, or ask for its full local path.");
  const path = localPath(target);
  if (path === parse(path).root || !relative(home, path) || isInsideDir(samePathKey(ctx.paths.root), samePathKey(path))) {
    throw forbidden("Choose a specific folder outside Scarlet’s library.");
  }
  const namedFolder = mentioned(messages, escapeLiteral(folder), !!alias || windows);
  for (const term of terms) {
    const tokens = words(term);
    if (!tokens.length || unsafeText.test(term) || /[\\/*?]/.test(term)) {
      throw forbidden("Use literal filename words or extensions, without paths or wildcards.");
    }
    const filename = supported(extname(term).toLowerCase());
    const fullPath = folder.replace(/[\\/]?$/, sep) + term;
    if (filename && mentioned(messages, escapeLiteral(fullPath), windows)) continue;
    if (!namedFolder) throw forbidden("Confirm the intended folder with task_question. Offer the folder name as a choice, then use the name the editor gave.");
    let pattern = tokens.join("[ _-]+");
    if (waveFormat.test(term)) pattern = "\\.?wave?";
    else if (filename) pattern = escapeLiteral(term);
    else if (tokens.length === 1 && supported("." + tokens[0])) pattern = "\\.?" + tokens[0];
    if (!mentioned(messages, pattern)) {
      throw forbidden("Search for filename words or extensions the editor gave in this request. Ask for a filename clue if needed.");
    }
  }
  return { folder: path, terms: [...new Set(terms)] };
}

function matchingTerms(name: string, terms: string[]) {
  const ext = extname(name).toLowerCase();
  const parts = words(name.slice(0, -ext.length));
  return terms.filter(term => {
    if (waveFormat.test(term)) return ext === ".wav" || ext === ".wave";
    const lower = term.toLowerCase();
    const extension = lower.startsWith(".") ? lower : "." + lower;
    if (supported(extension)) return ext === extension;
    if (supported(extname(lower))) return name.toLowerCase().normalize("NFC") === lower.normalize("NFC");
    // Match at word starts so “B cam” finds B-Cam, B_CAM and BCam01, without selecting “webcam”.
    const key = words(term).join("");
    if (key.length === 1) return parts.includes(key);
    return parts.some((_, i) => parts.slice(i).join("").startsWith(key));
  });
}

type Match = { matchId: string; name: string; size: number; modifiedAt: string; terms: string[] };
type Source = { path: string; importId: string };
type Approval = {
  projectId: string; taskId: string; request: string; expires: number;
  files: Map<string, Source>;
  result: { matches: Match[]; limited: boolean; unreadable: number };
};

// An approval covers only the files seen in that search. Keep those identities on this engine,
// through an answer on the same request, without passing paths to the model or persisting grants.
export function requestedMedia(ctx: Ctx) {
  let approvals: Approval[] = [];
  function approved(task: Task, matchId?: string) {
    const search = approvals.findLast(a => a.expires > Date.now() && a.taskId === task.id &&
      a.projectId === task.projectId && a.request === requestText(task) && (!matchId || a.files.has(matchId)));
    if (!search) throw forbidden("No current matches for this request. Use media_find with the folder and filename clues the editor gave.");
    return search;
  }

  function lookup(task: Task, id: string) {
    return approved(task, id).files.get(id)!;
  }

  function forget(task: Task) {
    approvals = approvals.filter(a => a.taskId !== task.id);
  }

  async function find(task: Task, search: { folder: string; terms: string[] }, signal: AbortSignal, check: () => void) {
    const { folder, terms } = search;
    check();
    const canonical = await realpath(folder).catch(() => undefined);
    if (!canonical) throw badRequest("folder_unavailable", "Scarlet couldn’t open that folder. Check its location and permissions on this computer.");
    if (relative(folder, canonical) !== "" || isInsideDir(samePathKey(await realpath(ctx.paths.root)), samePathKey(canonical))) {
      throw forbidden("Choose the original folder outside Scarlet’s library. Redirected folders cannot grant access.");
    }
    check();
    const matches: Match[] = [];
    const found = new Map<string, Source>();
    let limited = false, unreadable = 0, entries = 0;
    try {
      for await (const entry of await opendir(canonical)) {
        if (signal.aborted) check();
        if (++entries > 20_000) { limited = true; break; }
        const name = entry.name;
        if (!entry.isFile() || name.startsWith(".") || unsafeText.test(name) || !supported(extname(name).toLowerCase())) continue;
        const hits = matchingTerms(name, terms);
        if (!hits.length) continue;
        if (matches.length >= 50) { limited = true; break; }
        const path = join(canonical, name);
        try {
          const { importId, info } = await fileIdentity(localMediaPath(path));
          if (info.nlink !== 1) continue;
          await access(path, constants.R_OK);
          const matchId = randomUUID();
          matches.push({ matchId, name, size: info.size, modifiedAt: info.mtime.toISOString(), terms: hits });
          found.set(matchId, { path, importId });
        } catch { unreadable++; }
      }
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw badRequest("folder_unavailable", "Scarlet couldn’t read that folder. Check its permissions on this computer.");
    }
    check();
    matches.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    const result = { matches, limited, unreadable };
    // Keep whole snapshots so a fresh session after a question never sees a partial list.
    approvals = approvals.filter(a => a.expires > Date.now()).slice(-19);
    approvals.push({ projectId: task.projectId, taskId: task.id, request: requestText(task),
      files: found, expires: Date.now() + 60 * 60_000, result });
    return result;
  }
  return { find, lookup, forget, previous: (task: Task) => approved(task).result };
}
