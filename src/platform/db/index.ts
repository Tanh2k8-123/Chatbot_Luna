import { readFileSync } from "node:fs";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { Pool, type PoolClient, type QueryResultRow } from "pg";
import type { AppConfig } from "../config/index.js";

export interface QueryResultLike<T extends QueryResultRow = QueryResultRow> {
  rows: T[];
  rowCount: number;
}

export interface SqlClient {
  query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    params?: unknown[]
  ): Promise<QueryResultLike<T>>;
}

export interface Database extends SqlClient {
  transaction<T>(fn: (client: SqlClient) => Promise<T>): Promise<T>;
  ping(): Promise<boolean>;
  close(): Promise<void>;
  readonly kind: "pg" | "pglite";
}

class PgPoolDatabase implements Database {
  readonly kind = "pg" as const;
  private pool: Pool;

  constructor(connectionString: string) {
    const isLocal =
      connectionString.includes("localhost") || connectionString.includes("127.0.0.1");
    this.pool = new Pool({
      connectionString,
      max: 5,
      idleTimeoutMillis: 15_000,
      connectionTimeoutMillis: 5_000,
      ssl: isLocal ? undefined : { rejectUnauthorized: false }
    });
  }

  async query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    params: unknown[] = []
  ): Promise<QueryResultLike<T>> {
    const res = await this.pool.query<T>(text, params);
    return { rows: res.rows, rowCount: res.rowCount ?? res.rows.length };
  }

  async transaction<T>(fn: (client: SqlClient) => Promise<T>): Promise<T> {
    const client: PoolClient = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const wrapped: SqlClient = {
        async query<R extends QueryResultRow = QueryResultRow>(
          text: string,
          params: unknown[] = []
        ) {
          const res = await client.query<R>(text, params);
          return { rows: res.rows, rowCount: res.rowCount ?? res.rows.length };
        }
      };
      const out = await fn(wrapped);
      await client.query("COMMIT");
      return out;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async ping(): Promise<boolean> {
    try {
      const res = await this.query<{ ok: number }>("SELECT 1 AS ok");
      return res.rows[0]?.ok === 1;
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

interface PGliteLike {
  query<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[]
  ): Promise<{ rows: T[]; affectedRows?: number }>;
  exec(sql: string): Promise<unknown>;
  transaction<T>(callback: (tx: PGliteLike) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

class PGliteDatabase implements Database {
  readonly kind = "pglite" as const;
  private db: PGliteLike;
  private lock: Promise<void> = Promise.resolve();

  constructor(db: PGliteLike) {
    this.db = db;
  }

  private async enqueue<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prev = this.lock;
    this.lock = prev.then(() => next);
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    params: unknown[] = []
  ): Promise<QueryResultLike<T>> {
    return this.enqueue(async () => {
      const res = await this.db.query<T>(text, params);
      return {
        rows: res.rows,
        rowCount: res.affectedRows ?? res.rows.length
      };
    });
  }

  async exec(sql: string): Promise<void> {
    await this.enqueue(async () => {
      await this.db.exec(sql);
    });
  }

  async transaction<T>(fn: (client: SqlClient) => Promise<T>): Promise<T> {
    return this.enqueue(async () => {
      return this.db.transaction(async (tx) => {
        const wrapped: SqlClient = {
          async query<R extends QueryResultRow = QueryResultRow>(
            text: string,
            params: unknown[] = []
          ) {
            const res = await tx.query<R>(text, params);
            return {
              rows: res.rows,
              rowCount: res.affectedRows ?? res.rows.length
            };
          }
        };
        return fn(wrapped);
      });
    });
  }

  async ping(): Promise<boolean> {
    try {
      const res = await this.query<{ ok: number }>("SELECT 1 AS ok");
      return res.rows[0]?.ok === 1;
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    await this.db.close();
  }
}

export async function runMigrations(
  db: Database,
  migrationPath = path.resolve(process.cwd(), "supabase/migrations/001_luna_mvp.sql")
): Promise<void> {
  const sql = readFileSync(migrationPath, "utf8");
  if (db instanceof PGliteDatabase) {
    await db.exec(sql);
    return;
  }
  await db.query(sql);
}

export async function createPGliteDatabase(dataDir?: string): Promise<Database> {
  const mod = await import("@electric-sql/pglite");
  const PGliteCtor = mod.PGlite as unknown as new (dir?: string) => PGliteLike;
  if (dataDir && dataDir !== ":memory:") {
    mkdirSync(dataDir, { recursive: true });
    const instance = new PGliteCtor(dataDir);
    const db = new PGliteDatabase(instance);
    await runMigrations(db);
    return db;
  }
  const instance = new PGliteCtor();
  const db = new PGliteDatabase(instance);
  await runMigrations(db);
  return db;
}

let cachedDatabase: Database | null = null;
let cachedDbKey: string | null = null;

export async function getDatabase(config: AppConfig): Promise<Database> {
  const key = `${config.appEnv}|${config.databaseUrl}|${config.pgliteDataDir}`;
  if (cachedDatabase && cachedDbKey === key) {
    return cachedDatabase;
  }
  if (config.databaseUrl) {
    cachedDatabase = new PgPoolDatabase(config.databaseUrl);
    cachedDbKey = key;
    return cachedDatabase;
  }
  if (config.appEnv === "production" || config.appEnv === "staging") {
    throw new Error(`DATABASE_URL_REQUIRED_IN_${config.appEnv.toUpperCase()}`);
  }
  const dir = config.appEnv === "test" ? ":memory:" : config.pgliteDataDir;
  cachedDatabase = await createPGliteDatabase(dir);
  cachedDbKey = key;
  return cachedDatabase;
}

export async function resetCachedDatabase(): Promise<void> {
  if (cachedDatabase) {
    await cachedDatabase.close().catch(() => undefined);
    cachedDatabase = null;
    cachedDbKey = null;
  }
}
