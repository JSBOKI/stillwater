import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { Pool, PoolClient, QueryResult } from "pg";

type Params = unknown[];

let sqlite: DatabaseSync | null = null;
let pool: Pool | null = null;
let txClient: PoolClient | null = null;
let queue: Promise<unknown> = Promise.resolve();
let inTx = false;
let ready: Promise<void> | null = null;

export function initDb(): Promise<void> {
  if (!ready) ready = open();
  return ready;
}

export async function closeDb(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = null;
  }
  if (sqlite) {
    sqlite.close();
    sqlite = null;
  }
  ready = null;
}

export function all<T = Record<string, unknown>>(sql: string, params: Params = []): Promise<T[]> {
  return enqueue(() => allNow<T>(sql, params));
}

export function get<T = Record<string, unknown>>(sql: string, params: Params = []): Promise<T | undefined> {
  return enqueue(async () => {
    const rows = await allNow<T>(sql, params);
    return rows[0];
  });
}

export function run(sql: string, params: Params = []): Promise<number> {
  return enqueue(() => runNow(sql, params));
}

export function transaction<T>(fn: () => Promise<T>): Promise<T> {
  return enqueue(async () => {
    if (sqlite) {
      inTx = true;
      sqlite.exec("BEGIN");
      try {
        const result = await fn();
        sqlite.exec("COMMIT");
        return result;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      } finally {
        inTx = false;
      }
    }
    if (!pool) throw new Error("Database is not open.");
    const client = await pool.connect();
    txClient = client;
    inTx = true;
    try {
      await client.query("BEGIN");
      const result = await fn();
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      inTx = false;
      txClient = null;
      client.release();
    }
  });
}

/** SQLITE_PATH wins, then DB_PATH, then data/stillwater.sqlite. The directory is created on open. */
export function sqlitePath(): string {
  const configured = process.env.SQLITE_PATH?.trim() || process.env.DB_PATH?.trim();
  return configured || path.resolve("data", "stillwater.sqlite");
}

/**
 * Render's external Postgres hostnames need TLS. Internal hostnames (no .render.com)
 * stay unencrypted on the private network. sslmode=disable is left alone.
 * require/prefer on Render's public certs is sent as no-verify so Node accepts the chain.
 */
export function postgresPoolConfig(raw: string): { connectionString: string; ssl?: { rejectUnauthorized: false } } {
  const connectionString = raw.trim();
  let host = "";
  let sslmode = "";
  try {
    const parsed = new URL(connectionString);
    host = parsed.hostname.toLowerCase();
    sslmode = (parsed.searchParams.get("sslmode") || "").toLowerCase();
  } catch {
    host = "";
  }
  const disabled = process.env.PGSSLMODE?.trim().toLowerCase() === "disable" || sslmode === "disable";
  if (disabled) return { connectionString };
  const renderExternal = host === "render.com" || host.endsWith(".render.com");
  const asksForSsl = ["require", "prefer", "verify-ca", "verify-full", "no-verify"].includes(sslmode)
    || process.env.PGSSLMODE?.trim().toLowerCase() === "require";
  if (!renderExternal && !asksForSsl) return { connectionString };
  if (sslmode === "verify-full" || sslmode === "verify-ca") return { connectionString };
  return { connectionString: withSslMode(connectionString, "no-verify"), ssl: { rejectUnauthorized: false } };
}

function withSslMode(url: string, mode: string): string {
  if (/([?&])sslmode=[^&]*/i.test(url)) return url.replace(/([?&])sslmode=[^&]*/i, `$1sslmode=${mode}`);
  return `${url}${url.includes("?") ? "&" : "?"}sslmode=${mode}`;
}

async function open(): Promise<void> {
  const url = process.env.DATABASE_URL?.trim();
  if (url) {
    const { default: pg } = await import("pg");
    const config = postgresPoolConfig(url);
    pool = new pg.Pool({
      connectionString: config.connectionString,
      max: 4,
      ...(config.ssl ? { ssl: config.ssl } : {}),
    });
    await applySql(async (statement) => {
      await pool!.query(toPg(statement));
    });
    return;
  }
  const file = sqlitePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  sqlite = new DatabaseSync(file);
  sqlite.exec("PRAGMA journal_mode = WAL");
  sqlite.exec("PRAGMA foreign_keys = ON");
  await applySql(async (statement) => {
    sqlite!.exec(statement);
  });
}

async function applySql(exec: (statement: string) => Promise<void>): Promise<void> {
  const file = path.resolve("migrations", "001_init.sql");
  const text = fs.readFileSync(file, "utf8");
  for (const statement of statements(text)) {
    await exec(statement);
  }
}

function statements(sql: string): string[] {
  return sql
    .split(/;\s*(?:\n|$)/)
    .map((part) => part.replace(/--[^\n]*/g, "").trim())
    .filter(Boolean);
}

async function allNow<T>(sql: string, params: Params): Promise<T[]> {
  if (sqlite) {
    const rows = sqlite.prepare(sql).all(...(params as SQLInputValue[])) as unknown[];
    return rows.map((row) => ({ ...(row as object) }) as T);
  }
  const result = await pgQuery(sql, params);
  return result.rows as T[];
}

async function runNow(sql: string, params: Params): Promise<number> {
  if (sqlite) {
    const info = sqlite.prepare(sql).run(...(params as SQLInputValue[]));
    return Number(info.changes ?? 0);
  }
  const result = await pgQuery(sql, params);
  return result.rowCount ?? 0;
}

function pgQuery(sql: string, params: Params): Promise<QueryResult> {
  const text = toPg(sql);
  if (txClient) return txClient.query(text, params as never[]);
  if (!pool) throw new Error("Database is not open.");
  return pool.query(text, params as never[]);
}

function toPg(sql: string): string {
  let index = 0;
  return sql.replace(/\?/g, () => {
    index += 1;
    return `$${index}`;
  });
}

function enqueue<T>(fn: () => Promise<T>): Promise<T> {
  if (inTx) return fn();
  const run = queue.then(fn, fn);
  queue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}
