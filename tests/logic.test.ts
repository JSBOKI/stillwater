import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { crc32 } from "node:zlib";
import { catchUp, currentPhase, endHoldEarly, markUrge, startEngine, stopEngine } from "../shared/engine.js";
import { computeSessionMetrics, computeTrends, pearson, type TrendDay } from "../shared/metrics.js";
import { PRESETS, expandProtocol, formatPlan, parseProtocol, plannedSeconds } from "../shared/protocol.js";
import { buildSession, featuredPlans, generateDataset } from "../shared/sample.js";
import { parseHealthFile, samplesFromJson } from "../server/parse-health.js";
import { importHealthFile } from "../src/import-health.js";
import { readRange } from "../shared/health.js";
import { deflateRawSync } from "node:zlib";

const mackenzie = PRESETS[0];
const easy = PRESETS[1];
const co2 = PRESETS[2];
const button = PRESETS[5];

test("Mackenzie preset is five rounds and twenty minutes", () => {
  assert.equal(mackenzie.name, "Mackenzie 5×(2m 5/5 + 2m Hold)");
  const phases = expandProtocol(mackenzie);
  const apneas = phases.filter((phase) => phase.type === "apnea");
  assert.equal(apneas.length, 5);
  assert.ok(apneas.every((phase) => phase.durationSec === 120));
  const breathes = phases.filter((phase) => phase.type !== "apnea");
  const byRound = new Map<number, number>();
  for (const phase of breathes) byRound.set(phase.round, (byRound.get(phase.round) ?? 0) + (phase.durationSec ?? 0));
  assert.deepEqual([...byRound.values()], [120, 120, 120, 120, 120]);
  assert.equal(plannedSeconds(mackenzie).fixedSec, 1200);
  assert.equal(formatPlan(mackenzie), "20:00");
});

test("CO2 table shortens recovery and box breathing has no apnea", () => {
  const phases = expandProtocol(co2);
  const apneas = phases.filter((phase) => phase.type === "apnea");
  assert.equal(apneas.length, 8);
  assert.ok(apneas.every((phase) => phase.durationSec === 60));
  const round2 = phases.filter((phase) => phase.round === 2 && phase.type !== "apnea");
  const breathe = round2.reduce((sum, phase) => sum + (phase.durationSec ?? 0), 0);
  assert.equal(breathe, 105);
  assert.equal(expandProtocol(PRESETS[3]).some((phase) => phase.type === "apnea"), false);
  assert.equal(plannedSeconds(easy).openHolds, 3);
  const bad = parseProtocol({ ...mackenzie, rounds: 0 });
  assert.equal(bad.ok, false);
});

test("the timer catches up, logs one urge per hold, and ends a hold early", () => {
  const start = Date.parse("2026-06-01T12:00:00.000Z");
  let state = startEngine(button, start);
  assert.equal(currentPhase(state)?.type, "inhale");
  state = catchUp(state, button, start + 21_000);
  assert.equal(currentPhase(state)?.type, "apnea");
  state = markUrge(state, "first", start + 22_000);
  state = markUrge(state, "first", start + 23_000);
  state = markUrge(state, "strong", start + 24_000);
  assert.equal(state.urges.length, 2);
  state = endHoldEarly(state, button, start + 25_000);
  assert.equal(state.status, "completed");
  const hold = state.blocks.find((block) => block.kind === "hold");
  assert.ok(hold?.endedAtMs);
  assert.equal((hold!.endedAtMs! - hold!.startedAtMs) / 1000, 5);
  const full = catchUp(startEngine(mackenzie, start), mackenzie, start + 20 * 60 * 1000);
  assert.equal(full.status, "completed");
  assert.equal(full.blocks.filter((block) => block.kind === "breathe").length, 5);
  assert.equal(full.blocks.filter((block) => block.kind === "hold").length, 5);
  let open = startEngine(easy, start);
  open = catchUp(open, easy, start + 10 * 60 * 1000);
  assert.equal(open.status, "running");
  assert.equal(currentPhase(open)?.type, "apnea");
  open = stopEngine(open, start + 10 * 60 * 1000 + 5000);
  assert.equal(open.status, "stopped");
});

test("the reference trace shows the hold plateau, the recovery step-down, and the HRV rebound", () => {
  const session = buildSession(new Date("2026-06-01T15:00:00.000Z"), featuredPlans(), "Sample data.", 5);
  const metrics = computeSessionMetrics(
    session.blocks.map((block) => ({
      kind: block.kind,
      round: block.round,
      startedAt: block.startedAt,
      endedAt: block.endedAt,
    })),
    session.urges.map((urge) => ({ kind: urge.kind, at: urge.at })),
    session.heartRate,
    session.hrv,
  );
  const rounds = metrics.rounds;
  assert.equal(rounds.length, 5);
  assert.ok(metrics.breatheAvgHr !== null && metrics.breatheAvgHr < 70);
  assert.ok(metrics.holdAvgHr !== null && metrics.holdAvgHr > metrics.breatheAvgHr);
  assert.ok(rounds[0].holdPlateauHr !== null && rounds[4].holdPlateauHr !== null);
  assert.ok(rounds[0].holdPlateauHr! > rounds[4].holdPlateauHr! + 8);
  assert.ok(rounds[0].holdPlateauHr! > 84 && rounds[0].holdPlateauHr! < 96);
  assert.ok(rounds[4].holdPlateauHr! > 68 && rounds[4].holdPlateauHr! < 80);
  assert.ok(rounds[0].recoverySec !== null && rounds[0].recoverySec >= 24 && rounds[0].recoverySec <= 48);
  assert.ok(rounds[3].recoverySec !== null && rounds[3].recoverySec < 16);
  assert.equal(rounds[4].recoverySec, null);
  assert.ok(metrics.breatheAvgHrv !== null && metrics.holdAvgHrv !== null);
  assert.ok(metrics.breatheAvgHrv > metrics.holdAvgHrv + 25);
  assert.ok(rounds[0].hrvRebound !== null && rounds[0].hrvRebound > 15);
  assert.ok(rounds[0].firstUrgeSec !== null && Math.abs(rounds[0].firstUrgeSec - 48) < 1);
  assert.ok(rounds[0].exhaleLowHr !== null && rounds[0].exhaleLowHr < rounds[0].breatheAvgHr!);
});

test("weeks of the sample log move with lower resting heart rate and higher HRV", () => {
  const math = bucketSample(new Date("2026-12-19T18:00:00.000Z"));
  const apneaRhr = math.correlations.find((item) => item.id === "apnea7_rhr");
  const apneaHrv = math.correlations.find((item) => item.id === "apnea7_hrv");
  const freqRhr = math.correlations.find((item) => item.id === "sessions7_rhr");
  const freqHrv = math.correlations.find((item) => item.id === "sessions7_hrv");
  assert.ok(apneaRhr?.r !== null && apneaRhr!.r! < -0.5);
  assert.ok(apneaHrv?.r !== null && apneaHrv!.r! > 0.5);
  assert.ok(freqRhr?.r !== null && freqRhr!.r! < 0);
  assert.ok(freqHrv?.r !== null && freqHrv!.r! > 0);
  assert.match(math.summary, /not, by itself, evidence/);
  assert.equal(pearson([1, 2, 3], [3, 2, 1])! < -0.9, true);
  assert.equal(pearson([1, 2], [1, 2]), null);
});

test("Apple Health XML, CSV, JSON, and zip imports keep only HR, HRV, and resting heart rate", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "still-parse-"));
  try {
    const xml = `<?xml version="1.0"?>
      <HealthData>
        <Record type="HKQuantityTypeIdentifierHeartRate" value="72" sourceName="Apple Watch" startDate="2026-01-15 10:00:00 -0500" endDate="2026-01-15 10:00:00 -0500"/>
        <Record type="HKQuantityTypeIdentifierHeartRateVariabilitySDNN" value="48" sourceName="Apple Watch" startDate="2026-01-15 10:05:00 -0500"/>
        <Record type="HKQuantityTypeIdentifierRestingHeartRate" value="58" sourceName="Watch" startDate="2026-01-15 08:00:00 -0500"/>
        <Record type="HKQuantityTypeIdentifierStepCount" value="100" sourceName="Watch" startDate="2026-01-15 08:00:00 -0500"/>
        <Record type="HKQuantityTypeIdentifierHeartRate" value="999" sourceName="Watch" startDate="2026-01-15 11:00:00 -0500"/>
      </HealthData>`;
    const xmlPath = path.join(dir, "export.xml");
    writeFileSync(xmlPath, xml);
    const xmlSamples = await readFile(xmlPath, "export.xml");
    assert.equal(xmlSamples.samples.length, 3);
    assert.equal(xmlSamples.skipped, 1);
    assert.equal(xmlSamples.samples[0].ts, "2026-01-15T15:00:00.000Z");

    const csvPath = path.join(dir, "heart.csv");
    writeFileSync(
      csvPath,
      `\uFEFFtype,value,startDate,source\nHeart Rate,61,2026-01-01 00:30:00 +0000,Watch\n"HRV SDNN","44","2026-01-02 00:30:00 +0000","Watch"\nResting Heart Rate,54,2026-01-03 00:30:00 +0000,Watch\n`,
    );
    const ranged = await readFile(csvPath, "heart.csv", new Date("2026-01-02T00:00:00.000Z"), new Date("2026-01-02T23:59:59.999Z"));
    assert.equal(ranged.samples.length, 1);
    assert.equal(ranged.samples[0].type, "hrv_sdnn");
    assert.equal(ranged.skipped, 0);

    const simple = samplesFromJson({
      samples: [
        { type: "heart_rate", value: 70, timestamp: "2026-02-01T12:00:00Z", source: "Shortcut" },
        { type: "steps", value: 10, timestamp: "2026-02-01T12:00:00Z" },
      ],
    });
    assert.equal(simple.samples.length, 1);
    assert.equal(simple.skipped, 1);
    const roundTrip = samplesFromJson({
      samples: [{ type: "heart_rate", value: 71, ts: "2026-02-01T12:00:00.000Z", source: "browser" }],
    });
    assert.equal(roundTrip.samples.length, 1);
    assert.equal(roundTrip.samples[0].ts, "2026-02-01T12:00:00.000Z");

    const auto = samplesFromJson({
      data: {
        metrics: [
          { name: "Heart Rate", data: [{ qty: 66, date: "2026-02-02 12:00:00 +0000", source: "Apple Watch" }] },
          { name: "Heart Rate Variability SDNN", data: [{ qty: 41, date: "2026-02-02 12:00:00 +0000" }] },
          { name: "Resting Heart Rate", data: [{ qty: 52, date: "2026-02-02 08:00:00 +0000" }] },
          { name: "Step Count", data: [{ qty: 4000, date: "2026-02-02 12:00:00 +0000" }] },
        ],
      },
    });
    assert.deepEqual(auto.samples.map((sample) => sample.type).sort(), ["heart_rate", "hrv_sdnn", "resting_heart_rate"]);

    const zipPath = path.join(dir, "export.zip");
    writeFileSync(zipPath, zipStore("apple_health_export/export.xml", Buffer.from(xml)));
    const zipped = await readFile(zipPath, "export.zip");
    assert.equal(zipped.samples.length, 3);
    assert.equal(zipped.files[0], "apple_health_export/export.xml");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the browser import streams XML, CSV, JSON, and zip entries", async () => {
  const xml = `<?xml version="1.0"?>
    <HealthData>
      <Record type="HKQuantityTypeIdentifierHeartRate" value="72" sourceName="Apple Watch" startDate="2026-01-15 10:00:00 -0500"/>
      <Record type="HKQuantityTypeIdentifierHeartRateVariabilitySDNN" value="48" sourceName="Apple Watch" startDate="2026-01-15 10:05:00 -0500"/>
      <Record type="HKQuantityTypeIdentifierRestingHeartRate" value="58" sourceName="Watch" startDate="2026-01-15 08:00:00 -0500"/>
      <Record type="HKQuantityTypeIdentifierStepCount" value="100" sourceName="Watch" startDate="2026-01-15 08:00:00 -0500"/>
      <Record type="HKQuantityTypeIdentifierHeartRate" value="999" sourceName="Watch" startDate="2026-01-15 11:00:00 -0500"/>
    </HealthData>`;
  const xmlResult = await collectImport(new File([xml], "export.xml"), null, null);
  assert.equal(xmlResult.samples.length, 3);
  assert.equal(xmlResult.skipped, 1);
  assert.equal(xmlResult.samples[0].ts, "2026-01-15T15:00:00.000Z");

  const csv = `\uFEFFtype,value,startDate,source\nHeart Rate,61,2026-01-01 00:30:00 +0000,Watch\n"HRV SDNN","44","2026-01-02 00:30:00 +0000","Watch"\nResting Heart Rate,54,2026-01-03 00:30:00 +0000,Watch\n`;
  const ranged = readRange("2026-01-02", "2026-01-02");
  assert.equal("error" in ranged, false);
  if ("error" in ranged) return;
  const csvResult = await collectImport(new File([csv], "heart.csv"), ranged.from, ranged.to);
  assert.equal(csvResult.samples.length, 1);
  assert.equal(csvResult.samples[0].type, "hrv_sdnn");

  const jsonResult = await collectImport(
    new File([JSON.stringify({ samples: [{ type: "heart_rate", value: 70, timestamp: "2026-02-01T12:00:00Z" }] })], "shortcut.json"),
    null,
    null,
  );
  assert.equal(jsonResult.samples.length, 1);

  const stored = await collectImport(new File([new Uint8Array(zipStore("apple_health_export/export.xml", Buffer.from(xml)))], "export.zip"), null, null);
  assert.equal(stored.samples.length, 3);
  assert.equal(stored.files[0], "apple_health_export/export.xml");

  const deflated = await collectImport(
    new File([new Uint8Array(zipDeflate("apple_health_export/export.xml", Buffer.from(xml)))], "export.zip"),
    null,
    null,
  );
  assert.equal(deflated.samples.length, 3);
});

async function collectImport(file: File, from: Date | null, to: Date | null) {
  const samples: Array<{ type: string; ts: string }> = [];
  const result = await importHealthFile(file, file.name, { from, to }, async (batch) => {
    samples.push(...batch);
  });
  return { samples, skipped: result.skipped, files: result.files };
}

function bucketSample(now: Date) {
  const data = generateDataset(now);
  const days = 70;
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  start.setUTCDate(start.getUTCDate() - (days - 1));
  const by = new Map<string, TrendDay>();
  for (let i = 0; i < days; i += 1) {
    const date = new Date(start.getTime() + i * 86_400_000).toISOString().slice(0, 10);
    by.set(date, { date, sessions: 0, apneaSec: 0, holdCount: 0, rhr: null, hrv: null });
  }
  for (const session of data.sessions) {
    const key = session.startedAt.slice(0, 10);
    const day = by.get(key);
    if (!day) continue;
    day.sessions += 1;
    for (const block of session.blocks) {
      if (block.kind !== "hold" || !block.endedAt) continue;
      day.apneaSec += (Date.parse(block.endedAt) - Date.parse(block.startedAt)) / 1000;
      day.holdCount += 1;
    }
  }
  for (const daily of data.daily) {
    const day = by.get(daily.ts.slice(0, 10));
    if (!day) continue;
    day.rhr = daily.rhr;
    day.hrv = daily.hrv;
  }
  return computeTrends([...by.values()]);
}

async function readFile(filePath: string, name: string, from: Date | null = null, to: Date | null = null) {
  const samples: Array<{ type: string; ts: string }> = [];
  const result = await parseHealthFile(
    filePath,
    name,
    { from, to },
    async (batch) => {
      samples.push(...batch);
    },
    () => false,
  );
  return { samples, skipped: result.skipped, files: result.files };
}

function zipDeflate(name: string, data: Buffer): Buffer {
  return zipBytes(name, deflateRawSync(data), data, 8);
}

function zipStore(name: string, data: Buffer): Buffer {
  return zipBytes(name, data, data, 0);
}

function zipBytes(name: string, stored: Buffer, raw: Buffer, method: number): Buffer {
  const nameBuf = Buffer.from(name);
  const sum = crc32(raw) >>> 0;
  const local = Buffer.alloc(30 + nameBuf.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(method, 8);
  local.writeUInt16LE(nameBuf.length, 26);
  local.writeUInt32LE(sum, 14);
  local.writeUInt32LE(stored.length, 18);
  local.writeUInt32LE(raw.length, 22);
  nameBuf.copy(local, 30);
  const central = Buffer.alloc(46 + nameBuf.length);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(method, 10);
  central.writeUInt32LE(sum, 16);
  central.writeUInt32LE(stored.length, 20);
  central.writeUInt32LE(raw.length, 24);
  central.writeUInt16LE(nameBuf.length, 28);
  central.writeUInt32LE(0, 42);
  nameBuf.copy(central, 46);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(local.length + stored.length, 16);
  return Buffer.concat([local, stored, central, end]);
}
