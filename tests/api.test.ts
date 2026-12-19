import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { catchUp, endHoldEarly, markUrge, startEngine } from "../shared/engine.js";
import { PRESETS } from "../shared/protocol.js";
import { sessionBody } from "../src/payload.js";

const dir = mkdtempSync(path.join(tmpdir(), "stillwater-api-"));
process.env.STILLWATER_TEST = "1";
process.env.DB_PATH = path.join(dir, "app.sqlite");
delete process.env.SQLITE_PATH;
delete process.env.DATABASE_URL;
delete process.env.RENDER;
delete process.env.SINGLE_USER_MODE;
delete process.env.CURSOR_APP_ID;
delete process.env.VERCEL;

test("sessions, imports, the ingest token, sample data, and trends", { timeout: 180_000 }, async () => {
  const { createApp } = await import("../server/app.js");
  const { closeDb } = await import("../server/db.js");
  const app = await createApp();
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;

  try {
    const ready = await fetch(`${base}/api/ready`);
    assert.equal(ready.status, 200);

    const me = await json(base, "/api/me");
    assert.equal(me.simulated, true);
    assert.equal(String(me.ingestToken).length, 64);

    const preset = await json(base, "/api/presets", {
      method: "POST",
      body: JSON.stringify({ protocol: { ...PRESETS[0], name: "Desk copy" } }),
    });
    assert.equal(preset.status, 201);
    const presets = await json(base, "/api/presets");
    assert.equal(presets.presets.some((row: { name: string }) => row.name === "Desk copy"), true);

    const csv = await upload(base, "week.csv", "text/csv", `type,value,startDate,source
Heart Rate,62,2026-06-01 12:00:02 +0000,Watch
Heart Rate,88,2026-06-01 12:00:22 +0000,Watch
HRV,64,2026-06-01 12:00:04 +0000,Watch
Resting Heart Rate,57,2026-06-01 08:00:00 +0000,Watch
Heart Rate,70,2026-01-01 08:00:00 +0000,Old
`, "2026-06-01", "2026-06-02");
    assert.equal(csv.stored, 4);
    assert.equal(csv.read.heart_rate, 2);
    assert.equal(csv.read.hrv_sdnn, 1);
    assert.equal(csv.read.resting_heart_rate, 1);

    const xml = `<?xml version="1.0"?><HealthData>
      <Record type="HKQuantityTypeIdentifierHeartRate" value="71" sourceName="Watch" startDate="2026-06-01 12:00:10 +0000"/>
      <Record type="HKQuantityTypeIdentifierStepCount" value="12" sourceName="Phone" startDate="2026-06-01 12:00:10 +0000"/>
    </HealthData>`;
    const xmlResult = await upload(base, "export.xml", "text/xml", xml, "2026-06-01", "2026-06-01");
    assert.equal(xmlResult.stored, 1);

    const shortcut = await upload(
      base,
      "shortcut.json",
      "application/json",
      JSON.stringify({
        samples: [{ type: "hrv_sdnn", value: 33, timestamp: "2026-06-01T12:00:20Z", source: "file" }],
      }),
      "",
      "",
    );
    assert.equal(shortcut.stored, 1);

    const denied = await fetch(`${base}/api/health/ingest`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ samples: [] }),
    });
    assert.equal(denied.status, 401);

    const ingested = await fetch(`${base}/api/health/ingest`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${me.ingestToken}`,
      },
      body: JSON.stringify({
        data: {
          metrics: [
            { name: "Heart Rate", data: [{ qty: 90, date: "2026-06-01 12:00:24 +0000", source: "Auto Export" }] },
            { name: "Resting Heart Rate", data: [{ qty: 56, date: "2026-06-02 08:00:00 +0000" }] },
          ],
        },
      }),
    });
    const ingestBody = await ingested.json();
    assert.equal(ingested.status, 200);
    assert.equal(ingestBody.stored, 2);

    const again = await fetch(`${base}/api/health/ingest`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Ingest-Token": String(me.ingestToken) },
      body: JSON.stringify({
        samples: [{ type: "heart_rate", value: 90, timestamp: "2026-06-01T12:00:24Z", source: "Auto Export" }],
      }),
    });
    const duplicate = await again.json();
    assert.equal(duplicate.stored, 0);
    assert.equal(duplicate.duplicates, 1);

    const start = Date.parse("2026-06-01T12:00:00.000Z");
    const liveBody = sessionBody(PRESETS[5], start, startEngine(PRESETS[5], start));
    assert.equal(liveBody.status, "in_progress");
    const live = await json(base, "/api/sessions", { method: "POST", body: JSON.stringify(liveBody) });
    assert.equal(live.status, 201);
    assert.equal((await json(base, `/api/sessions/${live.id}`, { method: "DELETE" })).ok, true);
    let state = startEngine(PRESETS[5], start);
    state = catchUp(state, PRESETS[5], start + 21_000);
    state = markUrge(state, "first", start + 22_000);
    state = markUrge(state, "strong", start + 24_000);
    state = endHoldEarly(state, PRESETS[5], start + 25_000);
    const created = await json(base, "/api/sessions", {
      method: "POST",
      body: JSON.stringify(sessionBody(PRESETS[5], start, state, "button check", 4)),
    });
    assert.equal(created.status, 201);
    const detail = await json(base, `/api/sessions/${created.id}`);
    assert.equal(detail.isSample, false);
    assert.equal(detail.metrics.hasHeartRate, true);
    assert.equal(detail.metrics.hasHrv, true);
    assert.equal(detail.blocks.filter((block: { kind: string }) => block.kind === "hold").length, 1);
    assert.ok(detail.metrics.rounds[0].firstUrgeSec !== null);
    assert.ok(detail.heartRate.length >= 2);
    const list = await json(base, "/api/sessions");
    assert.equal(list.sessions[0].hasHeartRate, true);
    const removed = await json(base, `/api/sessions/${created.id}`, { method: "DELETE" });
    assert.equal(removed.ok, true);

    const loaded = await json(base, "/api/sample-data", {
      method: "POST",
      body: JSON.stringify({ action: "load" }),
    });
    assert.equal(loaded.loaded, true);
    assert.ok(loaded.sessions > 10);
    assert.ok(loaded.samples > 1000);
    const trends = await json(base, "/api/trends?days=80&timeZone=UTC");
    assert.match(trends.summary, /^Sample data\./);
    assert.match(trends.summary, /not, by itself, evidence/);
    const apnea = trends.correlations.find((item: { id: string }) => item.id === "apnea7_rhr");
    const hrv = trends.correlations.find((item: { id: string }) => item.id === "apnea7_hrv");
    assert.ok(apnea.r < -0.4);
    assert.ok(hrv.r > 0.4);
    const sessions = await json(base, "/api/sessions");
    const featured = sessions.sessions.find((session: { notes: string }) => session.notes.includes("Reference 20-minute"));
    assert.ok(featured);
    const overlay = await json(base, `/api/sessions/${featured.id}`);
    assert.equal(overlay.isSample, true);
    assert.ok(overlay.heartRate.length > 100);
    assert.ok(overlay.hrv.length > 40);
    assert.ok(overlay.metrics.plateauFirst > overlay.metrics.plateauLast);
    assert.ok(overlay.metrics.recoveryFirstSec > 20);
    assert.ok(overlay.metrics.rounds[3].recoverySec < 16);
    assert.ok(overlay.metrics.breatheAvgHrv > overlay.metrics.holdAvgHrv);

    const cleared = await json(base, "/api/sample-data", {
      method: "POST",
      body: JSON.stringify({ action: "clear" }),
    });
    assert.equal(cleared.loaded, false);
    assert.equal(cleared.sessions, 0);
    const summary = await json(base, "/api/health/summary");
    assert.ok(summary.types.some((row: { type: string; count: number }) => row.type === "heart_rate" && row.count > 0));

    const rotated = await json(base, "/api/me/ingest-token", { method: "POST", body: "{}" });
    const stale = await fetch(`${base}/api/health/ingest`, {
      method: "POST",
      headers: { Authorization: `Bearer ${me.ingestToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ samples: [{ type: "heart_rate", value: 60, timestamp: "2026-06-03T12:00:00Z" }] }),
    });
    assert.equal(stale.status, 401);
    const fresh = await fetch(`${base}/api/health/ingest`, {
      method: "POST",
      headers: { Authorization: `Bearer ${rotated.ingestToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ samples: [{ type: "heart_rate", value: 60, timestamp: "2026-06-03T12:00:00Z" }] }),
    });
    assert.equal(fresh.status, 200);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    await closeDb();
    rmSync(dir, { recursive: true, force: true });
  }
});

async function json(base: string, url: string, init?: RequestInit): Promise<Record<string, any>> {
  const headers = new Headers(init?.headers);
  if (init?.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  const response = await fetch(`${base}${url}`, { ...init, headers });
  const body = (await response.json()) as Record<string, any>;
  return { status: response.status, ...body };
}

async function upload(base: string, name: string, type: string, text: string, from: string, to: string) {
  const form = new FormData();
  form.set("file", new Blob([text], { type }), name);
  if (from) form.set("from", from);
  if (to) form.set("to", to);
  const response = await fetch(`${base}/api/health/import`, { method: "POST", body: form });
  const body = (await response.json()) as Record<string, any>;
  assert.equal(response.status, 200, JSON.stringify(body));
  return body;
}
