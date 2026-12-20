import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import test from "node:test";
import { unstable_dev, type Unstable_DevWorker } from "wrangler";
import { PRESETS } from "../shared/protocol.js";

test("worker routes against local D1", { timeout: 180_000 }, async () => {
  if (!existsSync("dist/index.html")) {
    mkdirSync("dist", { recursive: true });
    writeFileSync("dist/index.html", "<!doctype html><title>Stillwater</title><div id=\"root\"></div>");
  }
  execFileSync("npx", ["wrangler", "d1", "migrations", "apply", "stillwater", "--local", "--force"], {
    stdio: "inherit",
  });
  const worker = await unstable_dev("worker/index.ts", {
    config: "wrangler.jsonc",
    local: true,
    logLevel: "error",
    experimental: { disableExperimentalWarning: true, forceLocal: true },
  });
  try {
    const healthz = await worker.fetch("http://stillwater.test/healthz");
    assert.equal(healthz.status, 200);
    assert.equal(await healthz.text(), "ok");

    const health = await worker.fetch("http://stillwater.test/api/health");
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true });

    const page = await worker.fetch("http://stillwater.test/settings");
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Stillwater/);

    const me = await json(worker, "/api/me");
    assert.equal(me.status, 200);
    assert.equal(me.id, "user:owner");
    assert.equal(String(me.ingestToken).length, 64);

    const created = await json(worker, "/api/sessions", {
      method: "POST",
      body: JSON.stringify({
        startedAt: "2026-06-01T12:00:00.000Z",
        endedAt: "2026-06-01T12:01:00.000Z",
        status: "completed",
        protocol: PRESETS[5],
        notes: "worker",
        rpe: 4,
        blocks: [
          {
            clientId: "b1",
            kind: "breathe",
            round: 1,
            startedAt: "2026-06-01T12:00:00.000Z",
            endedAt: "2026-06-01T12:00:20.000Z",
            inhaleSec: 4,
            exhaleSec: 4,
            holdTopSec: 0,
            holdBottomSec: 0,
            plannedSec: 20,
          },
        ],
        urges: [],
      }),
    });
    assert.equal(created.status, 201);
    const sessions = await json(worker, "/api/sessions");
    assert.equal(sessions.status, 200);
    assert.equal(sessions.sessions.length >= 1, true);

    const denied = await worker.fetch("http://stillwater.test/api/health/ingest", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ samples: [] }),
    });
    assert.equal(denied.status, 401);

    const stamp = new Date().toISOString();
    const ingested = await worker.fetch("http://stillwater.test/api/health/ingest", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${me.ingestToken}`,
      },
      body: JSON.stringify({
        samples: [{ type: "heart_rate", value: 72, timestamp: stamp, source: "worker" }],
      }),
    });
    const ingestBody = (await ingested.json()) as { stored: number };
    assert.equal(ingested.status, 200, JSON.stringify(ingestBody));
    assert.equal(ingestBody.stored, 1);

    const samples = await json(worker, "/api/health/samples", {
      method: "POST",
      body: JSON.stringify({
        samples: [{ type: "hrv_sdnn", value: 48, timestamp: stamp, source: "browser" }],
      }),
    });
    assert.equal(samples.status, 200);
    assert.equal(samples.stored, 1);

    const loaded = await json(worker, "/api/sample-data", {
      method: "POST",
      body: JSON.stringify({ action: "load" }),
    });
    assert.equal(loaded.status, 200, JSON.stringify(loaded));
    assert.equal(loaded.loaded, true);
    assert.ok(loaded.sessions > 10);
    assert.ok(loaded.samples > 1000);

    const cleared = await json(worker, "/api/sample-data", {
      method: "POST",
      body: JSON.stringify({ action: "clear" }),
    });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.loaded, false);
    assert.equal(cleared.sessions, 0);

    const summary = await json(worker, "/api/health/summary");
    assert.equal(summary.status, 200);
    assert.ok(summary.types.some((row: { type: string; count: number }) => row.type === "heart_rate" && row.count > 0));
  } finally {
    await worker.stop();
  }
});

async function json(
  worker: Unstable_DevWorker,
  path: string,
  init?: { method?: string; body?: string; headers?: Record<string, string> },
): Promise<Record<string, any>> {
  const headers = { ...(init?.headers ?? {}) };
  if (init?.body && !headers["content-type"]) headers["content-type"] = "application/json";
  const response = await worker.fetch(`http://stillwater.test${path}`, {
    method: init?.method,
    body: init?.body,
    headers,
  });
  const body = (await response.json()) as Record<string, any>;
  return { status: response.status, ...body };
}
