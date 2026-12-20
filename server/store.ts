export type SqlParams = unknown[];

export type SqlStatement = {
  sql: string;
  params?: SqlParams;
};

/**
 * Persistence used by the API. Node implements this with SQLite or Postgres.
 * The Worker implements it with the D1 binding `env.DB`.
 * `batch` runs every statement in one transaction (D1 `batch()`, or BEGIN/COMMIT locally).
 */
export interface Store {
  all<T>(sql: string, params?: SqlParams): Promise<T[]>;
  get<T>(sql: string, params?: SqlParams): Promise<T | undefined>;
  run(sql: string, params?: SqlParams): Promise<number>;
  batch(statements: SqlStatement[]): Promise<number[]>;
}
