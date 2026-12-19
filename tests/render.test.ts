import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const dir = mkdtempSync(path.join(tmpdir(), "stillwater-render-"));
const sqliteFile = path.join(dir, "nested", "stillwater.sqlite");
process.env.STILLWATER_TEST = "1";
process.env.RENDER = "true";
process.env.CURSOR_APP_ID = "app_render_test";
process.env.SQLITE_PATH = sqliteFile;
delete process.env.SINGLE_USER_MODE;
delete process.env.DATABASE_URL;
delete process.env.DB_PATH;
delete process.env.VERCEL;
delete process.env.PGSSLMODE;

test("Render serves the owner without a Grok identity header", { timeout: 30_000 }, async () => {
  const { postgresPoolConfig, sqlitePath, closeDb } = await import("../server/db.js");
  const { createApp } = await import("../server/app.js");
  assert.equal(sqlitePath(), sqliteFile);

  const external = postgresPoolConfig("postgres://user:secret@dpg-abc.oregon-postgres.render.com/stillwater");
  assert.equal(external.ssl?.rejectUnauthorized, false);
  assert.match(external.connectionString, /sslmode=no-verify/);
  const internal = postgresPoolConfig("postgres://user:secret@dpg-abc-a/stillwater");
  assert.equal(internal.ssl, undefined);
  assert.equal(internal.connectionString.includes("sslmode"), false);
  const disabled = postgresPoolConfig("postgres://user:secret@dpg-abc.oregon-postgres.render.com/stillwater?sslmode=disable");
  assert.equal(disabled.ssl, undefined);
  const required = postgresPoolConfig("postgres://user:secret@db.example.com/stillwater?sslmode=require");
  assert.equal(required.ssl?.rejectUnauthorized, false);
  assert.match(required.connectionString, /sslmode=no-verify/);
  const verified = postgresPoolConfig("postgres://user:secret@db.example.com/stillwater?sslmode=verify-full");
  assert.equal(verified.ssl, undefined);
  assert.match(verified.connectionString, /sslmode=verify-full/);

  const app = await createApp();
  assert.equal(existsSync(path.dirname(sqliteFile)), true);
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  try {
    const healthz = await fetch(`${base}/healthz`);
    assert.equal(healthz.status, 200);
    assert.equal(await healthz.text(), "ok");
    const health = await fetch(`${base}/api/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true });

    const sessions = await fetch(`${base}/api/sessions`);
    assert.equal(sessions.status, 200);
    const me = await fetch(`${base}/api/me`);
    const body = await me.json();
    assert.equal(me.status, 200);
    assert.equal(body.id, "user:owner");
    assert.equal(body.name, "Owner");

    const forged = await fetch(`${base}/api/sessions`, { headers: { "x-cursor-identity-v2": "not-a-token" } });
    assert.equal(forged.status, 401);

    process.env.SINGLE_USER_MODE = "true";
    const forced = await fetch(`${base}/api/sessions`, { headers: { "x-cursor-identity-v2": "not-a-token" } });
    assert.equal(forced.status, 200);

    const ingest = await fetch(`${base}/api/health/ingest`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ samples: [] }),
    });
    assert.equal(ingest.status, 401);
  } finally {
    delete process.env.SINGLE_USER_MODE;
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    await closeDb();
    rmSync(dir, { recursive: true, force: true });
  }
});
