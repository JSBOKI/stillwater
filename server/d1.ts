import type { SqlStatement, Store } from "./store.js";

type Bound = {
  all<T>(): Promise<{ results?: T[] }>;
  first<T>(): Promise<T | null>;
  run(): Promise<{ meta?: { changes?: number | null } }>;
};

type Prepared = Bound & {
  bind(...values: unknown[]): Bound;
};

/** Structural slice of the D1 binding. Keeps the Worker store free of a hand-written Env. */
export type D1Like = {
  prepare(query: string): Prepared;
  batch<T>(statements: Bound[]): Promise<T[]>;
};

function changesOf(result: { meta?: { changes?: number | null } } | undefined): number {
  return Number(result?.meta?.changes ?? 0);
}

function statement(db: D1Like, sql: string, params: unknown[] | undefined): Bound {
  const prepared = db.prepare(sql);
  if (!params?.length) return prepared;
  return prepared.bind(...params.map((value) => (value === undefined ? null : value)));
}

export function createD1Store(db: D1Like): Store {
  return {
    async all<T>(sql: string, params?: unknown[]): Promise<T[]> {
      const result = await statement(db, sql, params).all<T>();
      return result.results ?? [];
    },
    async get<T>(sql: string, params?: unknown[]): Promise<T | undefined> {
      const row = await statement(db, sql, params).first<T>();
      return row ?? undefined;
    },
    async run(sql: string, params?: unknown[]): Promise<number> {
      const result = await statement(db, sql, params).run();
      return changesOf(result);
    },
    async batch(statements: SqlStatement[]): Promise<number[]> {
      if (!statements.length) return [];
      const prepared = statements.map((entry) => statement(db, entry.sql, entry.params));
      const results = await db.batch<{ meta?: { changes?: number | null } }>(prepared);
      return results.map((result) => changesOf(result));
    },
  };
}
