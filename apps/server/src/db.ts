import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import {
  ensureBranchSettings,
  ensureColumn,
  ensureGraphics,
  ensureLearnSessions,
  ensureLookupIndexes,
  ensureProjectRowRevision,
  ensureReadIndexes,
  migrate,
  retireDefaultCuttingTask,
} from "./dbMigrations.js";

export { ensureColumn, ensureGraphics, ensureLearnSessions, migrate } from "./dbMigrations.js";

/**
 * Thin wrapper over Node's built-in SQLite (no native addon, so the engine can
 * ship as a single executable). Exposes the small better-sqlite3-shaped API the
 * repos use: prepare().run/get/all, exec, pragma, transaction, close.
 */
type Bindable = null | number | bigint | string | Uint8Array;
type Param = unknown;

/** node:sqlite refuses undefined and booleans; map them the way SQLite users expect. */
function coerce(params: Param[]): Bindable[] {
  return params.map((p) => (p === undefined ? null : typeof p === "boolean" ? (p ? 1 : 0) : (p as Bindable)));
}

export class Statement {
  constructor(private readonly stmt: StatementSync) {}
  run(...params: Param[]): { changes: number | bigint; lastInsertRowid: number | bigint } {
    return this.stmt.run(...coerce(params));
  }
  get(...params: Param[]): unknown {
    return this.stmt.get(...coerce(params));
  }
  all(...params: Param[]): unknown[] {
    return this.stmt.all(...coerce(params));
  }
  iterate(...params: Param[]) {
    return this.stmt.iterate(...coerce(params));
  }
}

export class Db {
  private readonly raw: DatabaseSync;
  private readonly cache = new Map<string, Statement>();
  private commitEffects?: Array<() => void>;
  /** Told when an effect scheduled with afterCommit throws. The engine writes it to its log. */
  onEffectError: (error: unknown) => void = error => process.emitWarning(error instanceof Error ? error : String(error));

  constructor(path: string) {
    this.raw = new DatabaseSync(path);
    // SQLite's own `'localtime'` on Windows calls Win32 and ignores `TZ`, while V8's `Date` reads both the OS clock and `TZ`.
    this.raw.function("local_day", (at) => {
      if (typeof at !== "string") return null;
      const d = new Date(at);
      if (Number.isNaN(d.getTime())) return null;
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    });
  }
  prepare(sql: string): Statement {
    let s = this.cache.get(sql);
    if (!s) {
      s = new Statement(this.raw.prepare(sql));
      this.cache.set(sql, s);
    }
    return s;
  }
  /**
   * Runs a read that names the lookup index it reads (`INDEXED BY`), or the same read without it when that index is
   * missing from the library, as it could be if another build changed the library after this one installed it. Both
   * find the same rows; the index only saves reading the rest of each row.
   */
  indexed<T>(sql: string, run: (statement: Statement) => T): T {
    try {
      return run(this.prepare(sql));
    } catch (error) {
      if (!/no such index/i.test(error instanceof Error ? error.message : String(error))) throw error;
      return run(this.prepare(sql.replace(/\s+INDEXED BY \w+/g, "")));
    }
  }
  exec(sql: string): void {
    this.raw.exec(sql);
  }
  pragma(text: string, opts: { simple?: boolean } = {}): unknown {
    if (text.includes("=")) {
      this.raw.exec(`PRAGMA ${text}`);
      return undefined;
    }
    const row = this.raw.prepare(`PRAGMA ${text}`).get() as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return opts.simple ? Object.values(row)[0] : row;
  }
  get inTransaction(): boolean { return this.commitEffects !== undefined; }

  /** Schedule an observable effect after durable commit. Outside a transaction the write is already visible. */
  afterCommit(effect: () => void): void {
    if (this.commitEffects) this.commitEffects.push(effect);
    else effect();
  }

  /** Returns a function that runs `fn` inside BEGIN/COMMIT (ROLLBACK on throw). */
  transaction<A extends unknown[], R>(fn: (...args: A) => R, mode: "deferred" | "immediate" = "deferred"): (...args: A) => R {
    return (...args: A) => {
      this.raw.exec(mode === "immediate" ? "BEGIN IMMEDIATE" : "BEGIN");
      const effects: Array<() => void> = [];
      this.commitEffects = effects;
      let result: R;
      try {
        result = fn(...args);
        this.raw.exec("COMMIT");
      } catch (e) {
        // SQLite ends the transaction itself on some errors (a full disk, RAISE(ROLLBACK)); keep that error.
        // Node before 22.16 has no isTransaction: roll back as before.
        if (this.raw.isTransaction !== false) this.raw.exec("ROLLBACK");
        throw e;
      } finally {
        this.commitEffects = undefined;
      }
      for (const effect of effects) {
        try {
          effect();
        } catch (error) {
          // A listener cannot roll back the committed write or prevent later notifications.
          this.onEffectError(error);
        }
      }
      return result;
    };
  }
  /**
   * Run `fn` as a part of the open transaction that can fail by itself: what it wrote is undone and what it would
   * have announced is dropped, and the rest of the transaction stands. Outside a transaction it is one of its own.
   */
  savepoint<R>(fn: () => R): R {
    const effects = this.commitEffects;
    if (!effects) return this.transaction(fn, "immediate")();
    const announced = effects.length;
    this.raw.exec("SAVEPOINT part");
    try {
      const result = fn();
      this.raw.exec("RELEASE part");
      return result;
    } catch (e) {
      if (this.raw.isTransaction !== false) {
        this.raw.exec("ROLLBACK TO part");
        this.raw.exec("RELEASE part");
      }
      effects.length = announced;
      throw e;
    }
  }
  close(): void {
    this.cache.clear();
    this.raw.close();
  }
}

export function openDb(path: string, log: (line: string) => void = () => {}): Db {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Db(path);
  try {
    initializeDb(db, log);
    return db;
  } catch (error) {
    // Release the file for recovery on Windows, without hiding the original SQLite result.
    try { db.close(); } catch { /* Preserve the startup failure. */ }
    throw error;
  }
}

function initializeDb(db: Db, log: (line: string) => void) {
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  migrate(db, undefined, log);
  // These private in-flight results can coexist with a newer library schema used by another Scarlet build.
  db.exec(`CREATE TABLE IF NOT EXISTS transcription_work (
    media_id TEXT PRIMARY KEY REFERENCES media(id) ON DELETE CASCADE,
    task_id TEXT UNIQUE NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    identity TEXT, alignment TEXT, transcript_id TEXT, result TEXT
  );
  CREATE TABLE IF NOT EXISTS dialogue_scan_workspaces (
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, started_at TEXT NOT NULL,
    workspace TEXT NOT NULL, PRIMARY KEY (task_id, started_at)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS transcription_chunks (
    media_id TEXT NOT NULL REFERENCES transcription_work(media_id) ON DELETE CASCADE,
    through REAL NOT NULL, fraction REAL, result TEXT NOT NULL, PRIMARY KEY (media_id, through)
  ) WITHOUT ROWID;
  CREATE TRIGGER IF NOT EXISTS transcription_work_finished AFTER UPDATE OF state ON tasks
    WHEN NEW.kind = 'transcribe' AND (NEW.state IN ('done','cancelled') OR
      (NEW.state = 'failed' AND json_extract(NEW.json, '$.interrupted') IS NOT 1))
    BEGIN DELETE FROM transcription_work WHERE task_id = NEW.id; END;`);
  ensureColumn(db, "transcription_work", "said_pages", "ALTER TABLE transcription_work ADD COLUMN said_pages TEXT");
  ensureReadIndexes(db);
  ensureLookupIndexes(db, log);
  ensureGraphics(db);
  ensureLearnSessions(db);
  db.exec(`CREATE TABLE IF NOT EXISTS show_areas (
    media_id TEXT NOT NULL REFERENCES media(id) ON DELETE CASCADE, at REAL NOT NULL, json TEXT NOT NULL, created_at TEXT NOT NULL,
    PRIMARY KEY (media_id, at)
  );
  CREATE TABLE IF NOT EXISTS batch_summaries (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, batch_key TEXT NOT NULL, title TEXT NOT NULL, created_at TEXT NOT NULL,
    PRIMARY KEY (project_id, batch_key)
  );
  CREATE TABLE IF NOT EXISTS task_prompt_snapshots (
    task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE, system_prompt TEXT NOT NULL, created_at TEXT NOT NULL
  );`);
  // Native-editor grants live outside synced settings and the project data exposed to tools.
  db.exec(`CREATE TABLE IF NOT EXISTS media_import_grants (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    folder TEXT NOT NULL, UNIQUE(project_id, folder)
  ) WITHOUT ROWID;`);
  // A remote project has no local project row. Its grants never authorize ordinary imports or other peers.
  db.exec(`CREATE TABLE IF NOT EXISTS transfer_grants (
    id TEXT PRIMARY KEY, pairing TEXT NOT NULL, destination TEXT NOT NULL, project_id TEXT NOT NULL,
    project_name TEXT NOT NULL, folder TEXT NOT NULL, UNIQUE(pairing, project_id, folder)
  ) WITHOUT ROWID;`);
  // A watch permits only automatic additions to this project. It grants no external client folder access.
  db.exec(`CREATE TABLE IF NOT EXISTS watched_folders (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    folder TEXT NOT NULL, identity TEXT NOT NULL, error TEXT, results TEXT NOT NULL DEFAULT '[]',
    UNIQUE(project_id, folder)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS watched_files (
    watch_id TEXT NOT NULL REFERENCES watched_folders(id) ON DELETE CASCADE,
    identity TEXT NOT NULL, failed_version TEXT, PRIMARY KEY(watch_id, identity)
  ) WITHOUT ROWID;`);
  ensureColumn(db, "watched_files", "media_id", "ALTER TABLE watched_files ADD COLUMN media_id TEXT;");
  ensureColumn(db, "watched_files", "imported_version", "ALTER TABLE watched_files ADD COLUMN imported_version TEXT;");
  // Files another of the editor's computers is sending here (devices/arrivals.ts).
  db.exec(`CREATE TABLE IF NOT EXISTS files_on_the_way (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, peer TEXT NOT NULL,
    since TEXT NOT NULL, sent INTEGER NOT NULL, total INTEGER NOT NULL, imports TEXT NOT NULL
  ) WITHOUT ROWID;`);
  ensureColumn(db, "files_on_the_way", "match_format", "ALTER TABLE files_on_the_way ADD COLUMN match_format INTEGER NOT NULL DEFAULT 0;");
  // Connector downloads run on the project computer. Their credentials are never part of a job.
  db.exec(`CREATE TABLE IF NOT EXISTS connector_imports (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    provider TEXT NOT NULL, file_id TEXT NOT NULL, resource_key TEXT, name TEXT NOT NULL,
    size INTEGER NOT NULL, received INTEGER NOT NULL DEFAULT 0, since TEXT NOT NULL,
    linked INTEGER NOT NULL, state TEXT NOT NULL, worker_pid INTEGER, error TEXT,
    UNIQUE(project_id, provider, file_id)
  );
  CREATE INDEX IF NOT EXISTS connector_imports_state ON connector_imports(state);`);
  ensureColumn(db, "connector_imports", "cloud_consent", "ALTER TABLE connector_imports ADD COLUMN cloud_consent TEXT;");
  // YouTube publish jobs persisted across restarts so rendering and resumable uploads continue automatically (services/youtubePublish.ts).
  db.exec(`CREATE TABLE IF NOT EXISTS youtube_uploads (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    state TEXT NOT NULL, worker_pid INTEGER, json TEXT NOT NULL, created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_youtube_uploads_project ON youtube_uploads(project_id, created_at DESC);
  CREATE TABLE IF NOT EXISTS url_imports (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    worker_pid INTEGER, json TEXT NOT NULL, created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_url_imports_project ON url_imports(project_id, created_at ASC);`);
  // What came from an editing kit: which item here an item of its maker's became, and what both were then.
  db.exec(`CREATE TABLE IF NOT EXISTS kit_items (
    source_id TEXT PRIMARY KEY, local_id TEXT NOT NULL, source_hash TEXT NOT NULL, local_hash TEXT NOT NULL
  ) WITHOUT ROWID;`);
  // Each import keeps the changes the editor can still undo, independently of the original file.
  db.exec("CREATE TABLE IF NOT EXISTS kit_imports (id TEXT PRIMARY KEY, json TEXT NOT NULL);");
  ensureProjectRowRevision(db);
  // Keep the library's review count across launches. Changes, tasks and notes already advance
  // review_revision. Media classification and the saved timelines can also affect which edits survive.
  db.exec(`CREATE TABLE IF NOT EXISTS project_review_counts (
    project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
    review_revision INTEGER NOT NULL, row_revision INTEGER NOT NULL, format INTEGER NOT NULL, pending INTEGER NOT NULL
  ) WITHOUT ROWID;`);
  for (const table of ["media", "timeline_versions"]) for (const action of ["INSERT", "UPDATE", "DELETE"]) {
    const rows = action === "UPDATE" ? "OLD.project_id, NEW.project_id" : action === "INSERT" ? "NEW.project_id" : "OLD.project_id";
    const fields = table === "media" ? "id, project_id, json" : "project_id, version, parent, json, change_id, created_at, description";
    // Only the fields used by visualKind matter. Import progress is saved every second.
    const when = table === "media" && action === "UPDATE" ? `WHEN OLD.id IS NOT NEW.id OR OLD.project_id IS NOT NEW.project_id
      OR json_extract(OLD.json, '$.kind', '$.name', '$.source') IS NOT json_extract(NEW.json, '$.kind', '$.name', '$.source')` : "";
    db.exec(`CREATE TRIGGER IF NOT EXISTS review_revision_${table}_${action} AFTER ${action === "UPDATE" ? "UPDATE OF " + fields : action} ON ${table}
      ${when} BEGIN UPDATE projects SET review_revision = review_revision + 1 WHERE id IN (${rows}); END;`);
  }
  ensureBranchSettings(db);
  retireDefaultCuttingTask(db);
  ensureColumn(db, "projects", "chat_model", "ALTER TABLE projects ADD COLUMN chat_model TEXT;");
  ensureColumn(db, "projects", "editing_paused", "ALTER TABLE projects ADD COLUMN editing_paused INTEGER NOT NULL DEFAULT 0;");
}

export const now = () => new Date().toISOString();
