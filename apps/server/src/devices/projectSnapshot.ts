import { randomBytes } from "node:crypto";
import { stat } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { packedGraphicPath, resolveMediaFileAsync } from "@scarlet/render";
import { z } from "zod/v3";
import { newId } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { ensureColumn, type Db } from "../db.js";
import { conflict, notFound } from "../errors.js";
import { warmProjectGraphics } from "../services/graphicArchive.js";
import { checkedProjectDir, projectBusy } from "../services/storage.js";
import { verifiedAssetHash } from "./fileFingerprints.js";
import { digest, FileEntry, Id, listFiles, relativeFile, type LocalFile } from "./files.js";

const filters = {
  projects: "id=?", members: "project_id=?", media: "project_id=?", transcripts: "project_id=?",
  timeline_versions: "project_id=?", changes: "project_id=?", notes: "project_id=?", tasks: "project_id=?",
  task_events: "task_id IN (SELECT id FROM tasks WHERE project_id=?)", task_usage: "project_id=?",
  activity: "project_id=?", cut_branches: "project_id=?", learnings: "project_id=?", batch_summaries: "project_id=?",
  show_areas: "media_id IN (SELECT id FROM media WHERE project_id=?)",
  dialogue_scan_pages: "media_id IN (SELECT id FROM media WHERE project_id=?)",
  transcription_work: "media_id IN (SELECT id FROM media WHERE project_id=?)",
  transcription_chunks: "media_id IN (SELECT id FROM media WHERE project_id=?)",
};
type Cell = string | number | null;
type Row = Record<string, Cell>;
const Tables = z.record(z.array(z.record(z.union([z.string(), z.number(), z.null()]))));
export const Manifest = z.object({ version: z.literal(1), project: Id, sourceRoot: z.string().min(1),
  rows: Tables, files: z.array(FileEntry), external: z.record(z.string()) });
export type Manifest = z.infer<typeof Manifest>;

function columns(ctx: Ctx, table: string) {
  return (ctx.db.prepare("PRAGMA table_info(" + table + ")").all() as {name:string}[]).map(c => c.name);
}
export function projectRows(ctx: Ctx, id: string) {
  if (!ctx.repos.projects.header(id)) throw notFound("Project");
  // The destination cannot resume a download using the source computer's private sign-in.
  if (ctx.db.prepare("SELECT 1 FROM connector_imports WHERE project_id=?").get(id))
    throw conflict("project_busy", "Finish or cancel the Google Drive imports in Media before moving this project.");
  // A resumable URL job and its credentials stay on the source. Check again
  // in the move's final transaction, including jobs waiting for a restart.
  if (ctx.db.prepare("SELECT 1 FROM url_imports WHERE project_id=?").get(id))
    throw conflict("project_busy", "Finish or cancel the downloads in Media before moving this project.");
  if (projectBusy(ctx, id) || ctx.db.prepare("SELECT 1 FROM renders WHERE project_id=? AND json_extract(json,'$.export') IS NOT NULL").get(id))
    throw conflict("project_busy", "Wait for the current edit, import or export to finish.");
  const rows: Record<string, Row[]> = {};
  for (const [table, where] of Object.entries(filters))
    rows[table] = ctx.db.prepare("SELECT " + columns(ctx, table).join(",") + " FROM " + table + " WHERE " + where).all(id) as Row[];
  // Keep the history of the export, but leave private video links and channel details on this computer.
  for (const row of rows.activity!) {
    if (row.type !== "youtube.published") continue;
    const entry = ctx.repos.activity.parse(String(row.json));
    row.json = JSON.stringify({ ...entry, summary: "Uploaded to YouTube", data: {} });
  }
  return rows;
}
export type SnapshotFile = LocalFile & {
  /** Original human filename (basename) for matching against existing files on the destination computer. */
  mediaName?: string;
  /** Already-verified SHA-256 hex digest when the asset's fingerprintStamp matches disk. */
  knownHash?: string;
  isMedia?: boolean;
};

export async function snapshot(ctx: Ctx, project: string) {
  Id.parse(project);
  const rows = ctx.db.transaction(() => projectRows(ctx, project))();
  // Compare the original records at commit, before assigning destinations to repeated links.
  const revision = digest(JSON.stringify(rows));
  // Every revision travels, including graphics used only in old edits. Older peers need ordinary movie files.
  const root = checkedProjectDir(ctx, project);
  await warmProjectGraphics(ctx, project);
  const files: SnapshotFile[] = (await listFiles(root, new Set(["proxies","segments","renders","waveforms"])))
    // A cancelled download can still be closing or awaiting cleanup. Its private bytes never travel.
    .filter(f => !/^media\/\.[^/]+\.part$/i.test(f.name))
    .map(f => ({ ...f, ...(f.name.startsWith("media/") && { isMedia: true }) }));
  const byName = new Map(files.map(f => [f.name, f]));
  const external: Record<string,string> = {};
  const archives = new Set<string>();
  for (const row of rows.media!) {
    const asset = JSON.parse(String(row.json));
    const source = await resolveMediaFileAsync(ctx.paths.media(project), asset);
    if (!source) throw new Error("Locate the missing footage before moving this project: " + asset.name);
    const info = await stat(source);
    const knownHash = verifiedAssetHash(asset, info);
    if (asset.storage !== "linked") {
      // A crash or a failed unlink can leave a second copy beside the restored movie.
      const archive = packedGraphicPath(ctx.paths.media(project), asset);
      if (archive) archives.add("media/" + basename(archive));
      const existing = byName.get("media/" + relativeFile(asset.path));
      if (!existing) throw new Error("A file changed while preparing the move. Try again.");
      existing.isMedia = true;
      existing.mediaName = basename(asset.name || source);
      if (knownHash) existing.knownHash = knownHash;
      continue;
    }
    const name = Id.parse(asset.id) + extname(basename(source));
    relativeFile(name);
    // The same recording can be linked more than once. Each row travels with a separate copy,
    // so give later links their own alias instead of redirecting every row to the last copy.
    if (Object.hasOwn(external, asset.path)) {
      asset.path = `linked/${name}`;
      row.json = JSON.stringify(asset);
    }
    external[asset.path] = name;
    if (files.some(f => f.name === "media/" + name)) throw new Error("Two media files have the same destination.");
    files.push({
      name: "media/" + name,
      file: source,
      size: info.size,
      stamp: info.mtimeMs,
      isMedia: true,
      mediaName: basename(source),
      ...(knownHash && { knownHash }),
    });
  }
  const transfer = files.filter(f => !archives.has(f.name) || f.mediaName !== undefined);
  const manifest: Manifest = { version:1, project, sourceRoot:ctx.paths.root, rows,
    files: transfer.map(({name,size}) => ({name,size})), external };
  return { manifest, files: transfer, revision };
}

// The receiver needs stable names to rebase file references. Give it placeholders, never
// the library location or the source paths. Leave the local snapshot intact for retries.
export function manifestForPeer(m: Manifest): string {
  const root = "scarlet-library";
  const aliases = new Map(Object.entries(m.external).map(([path, name]) => [path, `linked/${name}`]));
  const external = Object.fromEntries(Object.values(m.external).map(name => [`linked/${name}`, name]));
  function portable(value: string) {
    const alias = aliases.get(value);
    if (alias) return alias;
    if (value === m.sourceRoot) return root;
    if (value.startsWith(m.sourceRoot + "/") || value.startsWith(m.sourceRoot + "\\")) return root + value.slice(m.sourceRoot.length);
    return value;
  }
  const documents = new Set(["json", "settings", "completed_threads", "style_guide", "result", "alignment"]);
  return JSON.stringify({ ...m, sourceRoot: root, external }, (key, value: unknown) => {
    if (typeof value !== "string") return value;
    if (!documents.has(key)) return portable(value);
    if (!value.includes("/") && !value.includes("\\")) return value;
    let parsed: unknown;
    try { parsed = JSON.parse(value); } catch { return portable(value); }
    return JSON.stringify(parsed, (_key, field: unknown) => typeof field === "string" ? portable(field) : field);
  });
}

// Earlier moves recorded the receiving project but not the requests it arrived with. Pause
// outstanding automatic resumes in those projects once, before startup can act on them.
export function secureEarlierMoves(db: Db) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='linked_incoming'").get()) return;
  ensureColumn(db, "linked_incoming", "origin_checked", `
    ALTER TABLE linked_incoming ADD COLUMN origin_checked INTEGER NOT NULL DEFAULT 1;
    UPDATE tasks SET json=json_remove(json_set(json, '$.context.fromLinkedComputer', json('true')), '$.continueWhenReady')
      WHERE project_id IN (SELECT target FROM linked_incoming WHERE state='done')
        AND state='done' AND json_extract(json, '$.continueWhenReady')=1 AND json_extract(json, '$.retryTaskId') IS NULL;`);
}

export async function checkFiles(files: LocalFile[]) {
  for (const file of files) {
    const s = await stat(file.file);
    if (s.size !== file.size || s.mtimeMs !== file.stamp) throw new Error("The footage changed during the move. Try again.");
  }
}

// A project returning to a device can find its previous copy still in Trash. Preserve that copy,
// giving only the returning records with colliding identities fresh IDs throughout the snapshot.
export function importNames(ctx: Ctx, m: Manifest) {
  if (Object.keys(m.rows).some(t => !Object.hasOwn(filters,t))) throw new Error("Unknown project records. Update Scarlet on both devices.");
  const ids: Record<string,string> = {};
  const old = ctx.db.prepare("SELECT deleted_at FROM projects WHERE id=?").get(m.project) as {deleted_at:string|null} | undefined;
  if (old && !old.deleted_at) throw conflict("project_exists", "This device already has an active copy of this project.");
  if (old) {
    for (const [table, rows] of Object.entries(m.rows)) {
      if (!Object.hasOwn(filters, table)) throw new Error("Unknown project record.");
      for (const row of rows) {
        if (typeof row.id !== "string" || !ctx.db.prepare("SELECT 1 FROM " + table + " WHERE id=?").get(row.id)) continue;
        Id.parse(row.id);
        ids[row.id] = newId(row.id.split("_")[0]);
      }
    }
  }
  // Each version of a cut has its own identity too. The copy in Trash keeps its own; the returning one gets a new one.
  for (const row of m.rows.cut_branches ?? []) {
    const branch = row.branch_id;
    if (typeof branch === "string" && /^[a-f0-9]{32}$/.test(branch) && ctx.db.prepare("SELECT 1 FROM cut_branches WHERE branch_id=?").get(branch))
      ids[branch] = randomBytes(16).toString("hex");
  }
  return ids;
}

export function mappedTokens(value: string, ids: Record<string,string>) {
  return value.replace(/[a-zA-Z0-9_-]+/g, word => Object.hasOwn(ids, word) ? ids[word]! : word);
}

const IDLE_TASK_STATES = new Set(["waiting_for_user", "done", "failed", "cancelled"]);

// Validate the final document, after both returning-project IDs and linked file names have been replaced.
// Recovery reads the indexed columns to find work, then acts on the JSON (including the IDs it names).
function transferredTask(ctx: Ctx, row: Row, tasks: ReadonlySet<string>) {
  let task;
  try { task = ctx.repos.tasks.parse(String(row.json)); } catch { throw new Error("Invalid task record."); }
  if (!IDLE_TASK_STATES.has(task.state)) throw new Error("Cannot move a project with active or queued tasks.");
  if (task.id !== row.id || task.projectId !== row.project_id || task.state !== row.state || task.kind !== row.kind || task.agent !== row.agent ||
    (task.resumeRootId && !tasks.has(task.resumeRootId)) || (task.retryTaskId && !tasks.has(task.retryTaskId))) {
    throw new Error("Invalid task record.");
  }
  for (const a of task.context.attachments ?? []) {
    Id.parse(a.id);
    if (basename(relativeFile(a.name)) !== a.name) throw new Error("Invalid attachment in a transferred request.");
  }
  // History can be answered or retried explicitly. Neither a local CLI session nor an instruction to
  // restart a job unattended travels with it, even if the sender says the request was local.
  row.json = JSON.stringify({
    ...task, context: { ...task.context, fromLinkedComputer: true, transcriptionWorkspace: undefined }, hostId: null,
    session: undefined, sessionCarriesOn: undefined, sessionWarmUntil: undefined, sessionWorkspaceId: undefined, sessionRevokedFor: undefined,
    continueWhenReady: undefined, retryAfter: undefined, interrupted: task.kind === "transcribe" ? undefined : task.interrupted,
  });
}

function transferredLearning(ctx: Ctx, row: Row, tasks: ReadonlySet<string>) {
  let learning;
  try { learning = ctx.repos.learnings.parse(String(row.json)); } catch { throw new Error("Invalid learning record."); }
  if (learning.id !== row.id || learning.projectId !== row.project_id || learning.state !== row.state || !tasks.has(learning.taskId)) {
    throw new Error("Invalid learning record.");
  }
  // Startup would turn an unfinished approval into a new skill edit on this computer.
  if (learning.state === "saving") {
    row.state = "suggested";
    row.json = JSON.stringify({ ...learning, state: row.state, approvedBy: undefined, runWith: undefined, editTaskId: undefined, approvedAfter: undefined });
  }
}

export function installRows(ctx: Ctx, m: Manifest, ids: Record<string,string>) {
  const id = ids[m.project] ?? m.project;
  if (!m.rows.projects || m.rows.projects.length !== 1 || m.rows.projects[0]!.id !== m.project || m.rows.projects[0]!.deleted_at)
    throw new Error("Invalid project record.");
  const tasks = new Set(m.rows.tasks?.map(r => r.id));
  const media = new Set(m.rows.media?.map(r => r.id));
  const mapped = (v: string) => mappedTokens(v, ids);
  const receivedTasks = new Set([...tasks].map(t => mapped(Id.parse(t))));
  const projectDir = `projects/${m.project}`;
  function portable(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(portable);
    if (value && typeof value === "object") {
      const obj = value as Record<string,unknown>;
      const result = Object.fromEntries(Object.entries(obj).map(([k,v]) => [mapped(k), portable(v)]));
      if (obj.storage === "linked" && typeof obj.path === "string") {
        const name = m.external[obj.path];
        if (!name || basename(name) !== name) throw new Error("Linked footage was not included.");
        relativeFile(name);
        result.path = mapped(name); delete result.storage;
      }
      return result;
    }
    if (typeof value !== "string") return value;
    if (Object.hasOwn(m.external, value)) {
      const name = m.external[value]!;
      if (basename(name) !== name) throw new Error("Invalid linked footage filename.");
      relativeFile(name);
      return mapped(name);
    }
    for (const slash of ["/","\\"]) if (value.startsWith(m.sourceRoot + slash)) {
      const rel = relativeFile(value.slice(m.sourceRoot.length + 1).split(slash).join("/"));
      if (rel !== projectDir && !rel.startsWith(projectDir + "/")) throw new Error("A project record points outside its own folder.");
      return join(ctx.paths.root, mapped(rel));
    }
    return mapped(value);
  }
  for (const table of Object.keys(filters)) {
    const rows = m.rows[table];
    if (!rows) throw new Error("Missing project records. Update Scarlet on both devices.");
    const cols = columns(ctx, table);
    const insert = ctx.db.prepare("INSERT INTO " + table + "(" + cols.join(",") + ") VALUES(" + cols.map(()=>"?").join(",") + ")");
    if (table === "cut_branches") ctx.db.prepare("DELETE FROM cut_branches WHERE project_id=?").run(id);
    for (const row of rows) {
      if (Object.keys(row).length !== cols.length || !cols.every(c => Object.hasOwn(row,c))) throw new Error("The devices use different project formats. Update Scarlet on both.");
      if ("project_id" in row && row.project_id !== m.project || "task_id" in row && !tasks.has(row.task_id) ||
        "media_id" in row && !media.has(row.media_id)) throw new Error("This record belongs to a different project.");
      // Files and folders on disk are named by these ids.
      if (typeof row.id === "string") Id.parse(row.id);
      if (table === "tasks" && (typeof row.state !== "string" || !IDLE_TASK_STATES.has(row.state))) {
        throw new Error("Cannot move a project with active or queued tasks.");
      }
      const cell = (c: string) => {
        const v = row[c] ?? null;
        if (["ingest_pid","worker_pid","worker_seen_at","host_id"].includes(c)) return null;
        if (typeof v !== "string") return v;
        if (["json","settings","completed_threads","style_guide","result","alignment"].includes(c)) {
          let parsed: unknown;
          try { parsed = JSON.parse(v); } catch { return mapped(v); }
          return JSON.stringify(portable(parsed));
        }
        return mapped(v);
      };
      if (table === "media") {
        // A paused project can legitimately contain a half-prepared file without a worker (projectBusy).
        const status = cell("status");
        const paused = m.rows.projects[0]!.media_paused === 1 && row.ingest_pid === null;
        if (status !== "ready" && status !== "failed" && !(paused && status === "ingesting")) {
          throw new Error("Cannot move a project while media is being prepared.");
        }
      }
      if (table === "tasks" || table === "learnings") {
        const target: Row = Object.fromEntries(cols.map(c => [c, cell(c)]));
        if (table === "tasks") transferredTask(ctx, target, receivedTasks);
        else transferredLearning(ctx, target, receivedTasks);
        insert.run(...cols.map(c => target[c]));
      } else insert.run(...cols.map(cell));
    }
  }
  // The provider choice and consent revision only authorize automatic transcription on the sending computer.
  const clearConsent = ctx.db.prepare("UPDATE media SET json = json_remove(json, '$.transcriptionOnImport', '$.transcriptionRevisionOnImport', '$.transcriptionWorkspaceOnImport') WHERE id=?");
  for (const row of ctx.db.prepare("SELECT id, json FROM media WHERE project_id=?").all(id) as {id:string; json:string}[]) {
    const asset = JSON.parse(row.json);
    if (asset.id !== row.id) throw new Error("A transferred media record has two different ids.");
    if (asset.storage === "linked" || !m.files.some(f => mapped(f.name) === "media/" + relativeFile(asset.path)))
      throw new Error("The transferred project is missing a media file.");
    if ("transcriptionOnImport" in asset || "transcriptionRevisionOnImport" in asset || "transcriptionWorkspaceOnImport" in asset) clearConsent.run(row.id);
  }
  return id;
}

