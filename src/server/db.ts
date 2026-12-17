import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import initSqlJs, { type BindParams, type Database, type SqlJsStatic } from 'sql.js';
import type { z } from 'zod';
import { ABSENCE_KINDS, EMPLOYMENT, OFFER_STATUSES, ROLES, SHIFTS, SKILLS } from '../domain/model';

const among = (values: readonly string[]) => `(${values.map((v) => `'${v}'`).join(', ')})`;

/**
 * The schema holds the invariants no code path may break: one shift per person
 * per day, a post's role and certification must be ones the person holds, and a
 * skilled subset can't exceed its total.
 */
const SCHEMA = `
CREATE TABLE staff (
  id              TEXT PRIMARY KEY,
  name            TEXT NOT NULL UNIQUE,
  employment      TEXT NOT NULL CHECK (employment IN ${among(EMPLOYMENT)}),
  max_hours       INTEGER NOT NULL CHECK (max_hours > 0),
  preferred_shift TEXT CHECK (preferred_shift IN ${among(SHIFTS)})
);

CREATE TABLE staff_role (
  staff_id   TEXT NOT NULL REFERENCES staff (id),
  role       TEXT NOT NULL CHECK (role IN ${among(ROLES)}),
  is_primary INTEGER NOT NULL CHECK (is_primary IN (0, 1)),
  PRIMARY KEY (staff_id, role)
);
CREATE UNIQUE INDEX one_primary_role ON staff_role (staff_id) WHERE is_primary = 1;

CREATE TABLE staff_skill (
  staff_id TEXT NOT NULL REFERENCES staff (id),
  skill    TEXT NOT NULL CHECK (skill IN ${among(SKILLS)}),
  PRIMARY KEY (staff_id, skill)
);

CREATE TABLE availability (
  staff_id TEXT NOT NULL REFERENCES staff (id),
  weekday  INTEGER NOT NULL CHECK (weekday BETWEEN 1 AND 7),
  shift    TEXT NOT NULL CHECK (shift IN ${among(SHIFTS)}),
  PRIMARY KEY (staff_id, weekday, shift)
);

CREATE TABLE absence (
  id         INTEGER PRIMARY KEY,
  staff_id   TEXT NOT NULL REFERENCES staff (id),
  start_date TEXT NOT NULL,
  end_date   TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ${among(ABSENCE_KINDS)}),
  -- Out for only this shift on each day; NULL for whole days.
  shift      TEXT CHECK (shift IN ${among(SHIFTS)}),
  CHECK (start_date <= end_date)
);

-- A rule holds from effective_from until a later row for the same weekday shift and role.
CREATE TABLE coverage_rule (
  weekday        INTEGER NOT NULL CHECK (weekday BETWEEN 1 AND 7),
  shift          TEXT NOT NULL CHECK (shift IN ${among(SHIFTS)}),
  role           TEXT NOT NULL CHECK (role IN ${among(ROLES)}),
  effective_from TEXT NOT NULL,
  total          INTEGER NOT NULL CHECK (total >= 0),
  skill          TEXT CHECK (skill IN ${among(SKILLS)}),
  skilled        INTEGER NOT NULL DEFAULT 0 CHECK (skilled BETWEEN 0 AND total),
  CHECK ((skill IS NULL) = (skilled = 0)),
  PRIMARY KEY (weekday, shift, role, effective_from)
);

-- Counts for one date's shift and role, over the weekly rule for that date only.
CREATE TABLE coverage_override (
  date    TEXT NOT NULL,
  shift   TEXT NOT NULL CHECK (shift IN ${among(SHIFTS)}),
  role    TEXT NOT NULL CHECK (role IN ${among(ROLES)}),
  total   INTEGER NOT NULL CHECK (total >= 0),
  skill   TEXT CHECK (skill IN ${among(SKILLS)}),
  skilled INTEGER NOT NULL DEFAULT 0 CHECK (skilled BETWEEN 0 AND total),
  CHECK ((skill IS NULL) = (skilled = 0)),
  PRIMARY KEY (date, shift, role)
);

CREATE TABLE assignment (
  id       INTEGER PRIMARY KEY,
  date     TEXT NOT NULL,
  shift    TEXT NOT NULL CHECK (shift IN ${among(SHIFTS)}),
  role     TEXT NOT NULL,
  skill    TEXT,
  staff_id TEXT NOT NULL,
  reason   TEXT NOT NULL,
  UNIQUE (staff_id, date),
  FOREIGN KEY (staff_id, role) REFERENCES staff_role (staff_id, role),
  FOREIGN KEY (staff_id, skill) REFERENCES staff_skill (staff_id, skill)
);
CREATE INDEX assignment_date ON assignment (date);

CREATE TABLE change (
  id      INTEGER PRIMARY KEY,
  at      TEXT NOT NULL,
  kind    TEXT NOT NULL CHECK (kind IN ('edit', 'undo')),
  summary TEXT NOT NULL,
  diff    TEXT NOT NULL,
  reverts INTEGER UNIQUE REFERENCES change (id),
  CHECK ((kind = 'undo') = (reverts IS NOT NULL))
);

CREATE TABLE message (
  id         INTEGER PRIMARY KEY,
  at         TEXT NOT NULL,
  role       TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  text       TEXT NOT NULL,
  change_id  INTEGER REFERENCES change (id),
  handled_by TEXT CHECK (handled_by IN ('local', 'model', 'fallback')),
  details    TEXT NOT NULL
);

-- Who the manager asked to work one exact post and what they answered. Written
-- and undone through the change log like every other fact.
CREATE TABLE offer (
  id       INTEGER PRIMARY KEY,
  staff_id TEXT NOT NULL REFERENCES staff (id),
  date     TEXT NOT NULL,
  shift    TEXT NOT NULL CHECK (shift IN ${among(SHIFTS)}),
  role     TEXT NOT NULL CHECK (role IN ${among(ROLES)}),
  skill    TEXT CHECK (skill IN ${among(SKILLS)}),
  status   TEXT NOT NULL CHECK (status IN ${among(OFFER_STATUSES)})
);
-- One ask on record per person and exact post: asking or answering again updates it.
CREATE UNIQUE INDEX offer_post ON offer (staff_id, date, shift, role, IFNULL(skill, ''));

-- The demo's today, written when the demo is seeded, so the story reads the same on any day.
CREATE TABLE clock (
  id    INTEGER PRIMARY KEY CHECK (id = 1),
  today TEXT NOT NULL
);
`;

/** Bumped with every schema change. A file from an older version is refused, not half read. */
const VERSION = 8;

export const DEFAULT_DB_PATH = 'data/daymark.sqlite';

let sqlJs: Promise<SqlJsStatic> | undefined;

/**
 * SQLite compiled to WebAssembly, so install needs no native build on any Node
 * version. The database lives in memory and is written to disk, atomically, after
 * every committed transaction. One process is the only writer.
 */
export class Store {
  private constructor(
    private db: Database,
    private readonly SQL: SqlJsStatic,
    private readonly path: string | null,
  ) {
    this.db.exec('PRAGMA foreign_keys = ON');
  }

  /** Opens `path`, or an in-memory database when it's null. `created` means the schema is brand new. */
  static async open(path: string | null): Promise<{ store: Store; created: boolean }> {
    const SQL = await (sqlJs ??= initSqlJs());
    const image = path ? readIfExists(path) : null;
    const store = new Store(new SQL.Database(image ?? undefined), SQL, path);
    if (!image) store.db.exec(`${SCHEMA}PRAGMA user_version = ${VERSION};`);
    else if (store.version() !== VERSION) {
      store.close();
      throw new Error(`${path} was made by an older version of Daymark. npm run reset starts it over.`);
    }
    return { store, created: !image };
  }

  all<T>(sql: string, params: BindParams, row: z.ZodType<T>): T[] {
    const statement = this.db.prepare(sql, params);
    try {
      const rows: T[] = [];
      while (statement.step()) rows.push(row.parse(statement.getAsObject()));
      return rows;
    } finally {
      statement.free();
    }
  }

  /** Runs one write and returns the new row id. */
  run(sql: string, params: BindParams): number {
    this.db.run(sql, params);
    return Number(this.db.exec('SELECT last_insert_rowid()')[0]?.values[0]?.[0] ?? 0);
  }

  /** All or nothing. If the file can't be written after commit, memory goes back to the last saved image. */
  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN');
    let result: T;
    try {
      result = fn();
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    try {
      this.persist();
    } catch (error) {
      if (this.path) this.reload(this.path);
      throw error;
    }
    return result;
  }

  private version(): number {
    return Number(this.db.exec('PRAGMA user_version')[0]?.values[0]?.[0] ?? 0);
  }

  close(): void {
    this.db.close();
  }

  private persist(): void {
    if (!this.path) return;
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, this.db.export());
    renameSync(tmp, this.path);
    // export() resets connection pragmas.
    this.db.exec('PRAGMA foreign_keys = ON');
  }

  private reload(path: string): void {
    const image = readIfExists(path);
    this.db.close();
    this.db = new this.SQL.Database(image ?? undefined);
    if (!image) this.db.exec(`${SCHEMA}PRAGMA user_version = ${VERSION};`);
    this.db.exec('PRAGMA foreign_keys = ON');
  }
}

function readIfExists(path: string): Uint8Array | null {
  try {
    return readFileSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}
