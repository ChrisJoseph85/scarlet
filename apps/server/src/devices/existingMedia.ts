import { randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileInDirectoryAsync, resolveMediaFileAsync, type MediaPathRef } from "@scarlet/render";
import { z } from "zod/v3";
import type { Ctx } from "../context.js";
import { allowedVideoFolderRoots, hasFolderMetaTable, resolveHomeDir, type AllowedVideoFolderRoot } from "../services/videoFolders.js";
import { insidePrivateLibrary, isInsideDir, samePathKey, scanVideoFolder } from "../services/videoFolderScan.js";
import { boundedVideoAccess } from "../services/videoFolderAccess.js";
import type { FileStamp } from "../util.js";
import { matchFileFingerprint, quickFingerprint, sameTransferStamp, verifiedAssetHash, verifiedFolderHash } from "./fileFingerprints.js";

const HashHex = z.string().regex(/^[a-f0-9]{64}$/);
export const FileMatchQuerySchema = z.object({
  size: z.number().int().positive().safe(),
  quickHash: HashHex,
  sha256: HashHex.optional(),
  name: z.string().min(1).max(255).optional(),
});
export type FileMatchQuery = z.infer<typeof FileMatchQuerySchema>;

export type LocalFileMatchResult =
  | {
    status: "matched";
    path: string;
    sha256: string;
    size: number;
    mtimeMs: number;
    ctimeMs: number;
    ownedByProject: boolean;
    inDefaultFolder: boolean;
  }
  | { status: "need_hash" }
  | { status: "missing" };

const MAX_CANDIDATES_PER_QUERY = 32;
const MAX_LINKED_DIRS = 64;
// Allow a full read even on a slow media drive. Node caps timers at a signed 32-bit millisecond count.
const HASH_BYTES_PER_SECOND = 8 * 1024 * 1024;
const MAX_TIMER_MS = 2_147_483_647;

interface Candidate extends FileStamp {
  realPath: string;
  ownedByProject: boolean;
  inDefaultFolder: boolean;
  knownSha256?: string;
}

function sanitizeBasename(name: string | undefined): string | undefined {
  if (!name) return undefined;
  if (name.length > 255 || name === "." || name === ".." || /[\\/\x00-\x1f]/.test(name)) return undefined;
  return name;
}

/** True only when `candidateReal` is strictly inside `<library>/projects/<projectId>/media/...`. */
function isInsideProjectMediaDir(libraryReal: string, candidateReal: string): boolean {
  const rel = relative(libraryReal, candidateReal);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return false;
  const parts = rel.split(sep);
  return parts.length >= 4 && parts[0] === "projects" && parts[2] === "media";
}

function isAllowedCandidatePath(
  libraryReal: string,
  candidateReal: string,
  opts: { inAllowedRoot: boolean; fromMediaRow?: boolean },
): boolean {
  const top = relative(libraryReal, candidateReal).split(sep)[0] ?? "";
  if (top === "elevenlabs.env" || top.startsWith(".elevenlabs-sign-in-")) return false;
  if (opts.inAllowedRoot) return true;
  if (!isInsideDir(libraryReal, candidateReal)) return true;
  if (isInsideProjectMediaDir(libraryReal, candidateReal)) return true;
  // A linked media row explicitly registered in SQLite may point anywhere readable,
  // except Scarlet's own database / token / transfer control files.
  if (opts.fromMediaRow) {
    if (!["scarlet.db", "scarlet.db-wal", "scarlet.db-shm", "access-token", "device-transfers", "tmp"].includes(top)) {
      return true;
    }
  }
  return false;
}

// Even a valid cached digest and stat do not tell us whether macOS will allow opening
// the file. Check an actual read before committing to an import from an external path.
async function matchExternalFile(ctx: Ctx, candidate: Candidate, query: FileMatchQuery, signal?: AbortSignal) {
  if (query.sha256 && candidate.knownSha256 && candidate.knownSha256 !== query.sha256) return;
  const key = JSON.stringify([candidate.realPath, candidate.size, candidate.mtimeMs, candidate.ctimeMs]);
  const sample = await boundedVideoAccess(ctx, "reuse:open:" + key, async active =>
    quickFingerprint(candidate.realPath, active).catch(() => undefined), { signal });
  if (!sample || sample.realPath !== candidate.realPath || sample.quickHash !== query.quickHash ||
      !sameTransferStamp(sample, candidate)) return;
  // A full hash may take minutes for raw footage. Only the initial open has the short deadline.
  const timeoutMs = query.sha256
    ? Math.min(MAX_TIMER_MS, 2_000 + Math.ceil(candidate.size / HASH_BYTES_PER_SECOND) * 1_000)
    : undefined;
  return boundedVideoAccess(ctx, "reuse:hash:" + JSON.stringify([key, query.quickHash, query.sha256, candidate.knownSha256]),
    active => matchFileFingerprint(ctx, candidate, query, active), { signal, timeoutMs });
}

/**
 * Search this computer for local files matching a batch of transfer queries.
 * Checks (in priority order):
 *   1. Project-owned files, including transfers still in the Trash
 *   2. Linked originals and cached entries inside currently allowed video folders
 *   3. Scarlet's default video folder and any enabled video folders (`remoteVideoFolders`)
 *   4. Direct O(1) filename lookup in standard `~/Movies` (`~/Videos`) and parent folders of existing linked media
 *
 * A match requires the same byte size, quick fingerprint and full SHA-256.
 * Never returns filesystem paths to callers outside this computer.
 */
export async function findLocalMatches(
  ctx: Ctx,
  queries: readonly FileMatchQuery[],
  signal?: AbortSignal,
): Promise<LocalFileMatchResult[]> {
  if (queries.length === 0) return [];
  signal?.throwIfAborted();

  const results = queries.map((): LocalFileMatchResult => ({ status: "missing" }));
  const wantedSizes = new Set(queries.map(q => q.size));
  const libraryReal = await realpath(ctx.paths.root).catch(() => ctx.paths.root);
  let roots: AllowedVideoFolderRoot[] = [];
  const candidatesBySize = new Map<number, Candidate[]>();
  const seenKeys = new Map<string, Candidate>();

  const rootMatchFor = (realPath: string): AllowedVideoFolderRoot | undefined =>
    roots.find(r => isInsideDir(r.realPath, realPath) && !insidePrivateLibrary(r.realPath, libraryReal, realPath));

  const addCandidate = (
    realPath: string,
    info: FileStamp,
    meta: { ownedByProject: boolean; inDefaultFolder: boolean; knownSha256?: string; inAllowedRoot?: boolean; fromMediaRow?: boolean },
  ) => {
    if (!wantedSizes.has(info.size)) return;
    if (!isAllowedCandidatePath(libraryReal, realPath, {
      inAllowedRoot: Boolean(meta.inAllowedRoot || rootMatchFor(realPath)),
      fromMediaRow: meta.fromMediaRow,
    })) return;
    const key = samePathKey(realPath);
    const existing = seenKeys.get(key);
    if (existing) {
      if (!meta.ownedByProject) existing.ownedByProject = false;
      if (meta.inDefaultFolder) existing.inDefaultFolder = true;
      if (!existing.knownSha256 && meta.knownSha256) existing.knownSha256 = meta.knownSha256;
      return;
    }
    const candidate: Candidate = {
      realPath,
      size: info.size,
      mtimeMs: info.mtimeMs,
      ctimeMs: info.ctimeMs,
      ownedByProject: meta.ownedByProject,
      inDefaultFolder: meta.inDefaultFolder,
      ...(meta.knownSha256 && { knownSha256: meta.knownSha256 }),
    };
    seenKeys.set(key, candidate);
    let bucket = candidatesBySize.get(info.size);
    if (!bucket) candidatesBySize.set(info.size, bucket = []);
    bucket.push(candidate);
  };

  // Keep the per-query budget across all rounds of candidate discovery.
  const checkedPerQuery = queries.map(() => new Set<string>());
  const evaluateUnresolved = async () => {
    for (let i = 0; i < queries.length; i++) {
      signal?.throwIfAborted();
      if (results[i]?.status !== "missing") continue;
      const query = queries[i]!;
      const bucket = candidatesBySize.get(query.size);
      if (!bucket?.length) continue;

      const sorted = [...bucket].sort((a, b) => {
        const aExact = Number(Boolean(query.sha256 && a.knownSha256 === query.sha256));
        const bExact = Number(Boolean(query.sha256 && b.knownSha256 === query.sha256));
        if (aExact !== bExact) return bExact - aExact;
        if (a.ownedByProject !== b.ownedByProject) return Number(b.ownedByProject) - Number(a.ownedByProject);
        return Number(b.inDefaultFolder) - Number(a.inDefaultFolder);
      });

      const tried = checkedPerQuery[i]!;
      for (const candidate of sorted) {
        signal?.throwIfAborted();
        if (tried.size >= MAX_CANDIDATES_PER_QUERY) break;
        const cKey = samePathKey(candidate.realPath);
        if (tried.has(cKey)) continue;
        tried.add(cKey);

        const match = candidate.ownedByProject
          ? await matchFileFingerprint(ctx, candidate, query, signal)
          : await matchExternalFile(ctx, candidate, query, signal);
        if (!match) continue;
        results[i] = match.status === "need_hash" ? match : {
          ...match,
          path: candidate.realPath,
          size: candidate.size,
          mtimeMs: candidate.mtimeMs,
          ctimeMs: candidate.ctimeMs,
          ownedByProject: candidate.ownedByProject,
          inDefaultFolder: candidate.inDefaultFolder,
        };
        break;
      }
    }
  };

  const allResolved = () => results.every(r => r.status !== "missing");

  // All Scarlet projects (active projects first, then trashed projects — supports instant back-and-forth moves).
  const knownLinkedDirs = new Set<string>();
  const mediaRows = ctx.db.prepare(`SELECT m.project_id, m.json
    FROM media m JOIN projects p ON p.id = m.project_id
    WHERE m.status <> 'failed'
    ORDER BY (p.deleted_at IS NOT NULL), p.updated_at DESC`)
    .all() as Array<{ project_id: string; json: string }>;

  const collectProjectMedia = async (linked: boolean, signal?: AbortSignal) => {
    for (const row of mediaRows) {
      signal?.throwIfAborted();
      let asset: MediaPathRef & { hash?: unknown; fingerprintStamp?: FileStamp };
      try {
        asset = JSON.parse(row.json);
      } catch {
        continue;
      }
      const isLinked = asset.storage === "linked";
      if (isLinked !== linked) continue;
      // Fast skip for library-owned files whose recorded fingerprint size doesn't match any query.
      if (!isLinked && asset.fingerprintStamp && !wantedSizes.has(asset.fingerprintStamp.size)) continue;
      // A reuse probe scans the entire library. Only offer files already available as ordinary bytes.
      const mediaDir = ctx.paths.media(row.project_id);
      const resolved = await (isLinked ? resolveMediaFileAsync(mediaDir, asset, signal) : fileInDirectoryAsync(mediaDir, asset.path)).catch(() => null);
      if (!resolved) continue;
      if (isLinked && knownLinkedDirs.size < MAX_LINKED_DIRS) {
        knownLinkedDirs.add(dirname(resolved));
      }
      if (asset.fingerprintStamp && !wantedSizes.has(asset.fingerprintStamp.size)) continue;
      const info = await stat(resolved).catch(() => null);
      if (!info?.isFile() || !wantedSizes.has(info.size)) continue;
      const real = await realpath(resolved).catch(() => null);
      if (!real) continue;
      const root = rootMatchFor(real);
      const knownSha256 = verifiedAssetHash(asset, info);
      addCandidate(real, info, {
        ownedByProject: !isLinked || isInsideProjectMediaDir(libraryReal, real),
        inDefaultFolder: Boolean(root?.isDefaultFolder),
        inAllowedRoot: Boolean(root),
        fromMediaRow: true,
        knownSha256,
      });
    }
  };

  // A private copy can satisfy the whole request even when the Mac cannot open Movies.
  await collectProjectMedia(false, signal);
  await evaluateUnresolved();
  if (allResolved()) return results;

  // Only race read-only discovery. A late filesystem reply can never start an import.
  // Each pass populates this batch's own candidate maps and cannot be shared with another batch.
  const batch = randomUUID();
  const discover = (work: (active: AbortSignal) => Promise<void>) =>
    boundedVideoAccess(ctx, batch, async active => {
      await work(active);
      return true;
    }, { signal });

  const indexed = await discover(async signal => {
    roots = await allowedVideoFolderRoots(ctx);
    signal.throwIfAborted();
    await collectProjectMedia(true, signal);
    signal.throwIfAborted();
    // Instant SQLite lookup in `folder_video_meta` (bounded to currently allowed video folder roots).
    if (hasFolderMetaTable(ctx) && wantedSizes.size > 0 && roots.length > 0) {
      const sizeList = [...wantedSizes];
      const placeholders = sizeList.map(() => "?").join(",");
      const rows = ctx.db.prepare(
        `SELECT * FROM folder_video_meta WHERE size IN (${placeholders})`,
      ).all(...sizeList) as Array<{ path: string; size: number; mtime_ms: number; hash: string | null }>;
      for (const row of rows) {
        signal?.throwIfAborted();
        const real = await realpath(row.path).catch(() => null);
        if (!real) continue;
        const root = rootMatchFor(real);
        if (!root) continue;
        const info = await stat(real).catch(() => null);
        if (!info?.isFile() || info.size !== row.size) continue;
        const knownSha256 = verifiedFolderHash(row, info);
        addCandidate(real, info, {
          ownedByProject: false,
          inDefaultFolder: root.isDefaultFolder,
          knownSha256,
        });
      }
    }
  });
  if (!indexed) return results;
  await evaluateUnresolved();
  if (allResolved()) return results;

  const scanned = await discover(async signal => {
    // 3. Walk allowed video folders (Scarlet default video folder + enabled Settings › Media › Video folders).
    for (const root of roots) {
      for await (const { realPath, info } of scanVideoFolder(root.realPath, libraryReal, signal)) {
        addCandidate(realPath, info, {
          ownedByProject: false,
          inDefaultFolder: root.isDefaultFolder,
          inAllowedRoot: true,
        });
      }
    }
  });
  if (!scanned) return results;
  await evaluateUnresolved();
  if (allResolved()) return results;

  // 4. Direct O(1) filename lookups (no directory listing) in standard ~/Movies (~/Videos) and known linked media dirs.
  const unresolvedNames = new Set<string>();
  for (let i = 0; i < queries.length; i++) {
    if (results[i]!.status !== "missing") continue;
    const clean = sanitizeBasename(queries[i]!.name);
    if (clean) unresolvedNames.add(clean);
  }

  if (unresolvedNames.size > 0) {
    const checked = await discover(async signal => {
      const moviesDir = join(resolveHomeDir(ctx), process.platform === "darwin" ? "Movies" : "Videos");
      const moviesDirReal = await realpath(moviesDir).catch(() => null);
      const directTargets: Array<{ dir: string; isHomeMovies: boolean }> = [];
      if (moviesDirReal) directTargets.push({ dir: moviesDirReal, isHomeMovies: true });
      for (const dir of knownLinkedDirs) {
        signal.throwIfAborted();
        const dirReal = await realpath(dir).catch(() => null);
        if (!dirReal || (moviesDirReal && samePathKey(dirReal) === samePathKey(moviesDirReal))) continue;
        if (isInsideDir(libraryReal, dirReal)) continue;
        directTargets.push({ dir: dirReal, isHomeMovies: false });
      }

      for (const target of directTargets) {
        signal?.throwIfAborted();
        for (const safeName of unresolvedNames) {
          signal?.throwIfAborted();
          const candidatePath = join(target.dir, safeName);
          const info = await stat(candidatePath).catch(() => null);
          if (!info?.isFile() || !wantedSizes.has(info.size)) continue;
          const real = await realpath(candidatePath).catch(() => null);
          // A filename lookup is implicit. Only the project and enabled-folder checks above
          // may select files inside the library, even if the library lives under Movies.
          if (!real || isInsideDir(libraryReal, real)) continue;
          if (target.isHomeMovies && !isInsideDir(target.dir, real)) continue;
          const root = rootMatchFor(real);
          addCandidate(real, info, {
            ownedByProject: false,
            inDefaultFolder: Boolean(root?.isDefaultFolder),
            inAllowedRoot: Boolean(root),
          });
        }
      }
    });
    if (checked) await evaluateUnresolved();
  }

  return results;
}
