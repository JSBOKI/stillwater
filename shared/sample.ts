import type { BlockDraft, UrgeDraft } from "./engine.js";
import type { Protocol } from "./protocol.js";
import { PRESETS } from "./protocol.js";

export type TracePoint = { ts: string; value: number };

export type SampleSession = {
  startedAt: string;
  endedAt: string;
  status: "completed";
  protocol: Protocol;
  notes: string;
  rpe: number;
  blocks: Array<Omit<BlockDraft, "startedAtMs" | "endedAtMs"> & { startedAt: string; endedAt: string }>;
  urges: Array<Omit<UrgeDraft, "atMs"> & { at: string }>;
  heartRate: TracePoint[];
  hrv: TracePoint[];
};

export type SampleDaily = { ts: string; rhr: number; hrv: number };

export type SampleDataset = {
  sessions: SampleSession[];
  daily: SampleDaily[];
};

type RoundPlan = {
  breatheSec: number;
  holdSec: number;
  plateau: number;
  recoverySec: number;
  firstUrgeSec: number | null;
  strongUrgeSec: number | null;
};

const MACKENZIE = PRESETS[0];

/** The reference 20-minute trace: high HRV and a low HR wave on 5/5, a flat HRV and rising HR plateau on each hold. */
export function featuredPlans(): RoundPlan[] {
  return [
    { breatheSec: 120, holdSec: 120, plateau: 90, recoverySec: 36, firstUrgeSec: 48, strongUrgeSec: 76 },
    { breatheSec: 120, holdSec: 120, plateau: 86, recoverySec: 26, firstUrgeSec: 58, strongUrgeSec: 90 },
    { breatheSec: 120, holdSec: 120, plateau: 82, recoverySec: 14, firstUrgeSec: 70, strongUrgeSec: 104 },
    { breatheSec: 120, holdSec: 120, plateau: 78, recoverySec: 6, firstUrgeSec: 84, strongUrgeSec: null },
    { breatheSec: 120, holdSec: 120, plateau: 74, recoverySec: 0, firstUrgeSec: 96, strongUrgeSec: null },
  ];
}

export function buildSession(start: Date, plans: RoundPlan[], notes: string, rpe: number): SampleSession {
  const protocol: Protocol = {
    ...MACKENZIE,
    rounds: plans.length,
    holdSec: plans[0]?.holdSec ?? 120,
    breatheSec: plans[0]?.breatheSec ?? 120,
  };
  const blocks: SampleSession["blocks"] = [];
  const urges: SampleSession["urges"] = [];
  const heartRate: TracePoint[] = [];
  const hrv: TracePoint[] = [];
  let cursor = start.getTime();

  plans.forEach((plan, index) => {
    const breatheStart = cursor;
    const breatheEnd = breatheStart + plan.breatheSec * 1000;
    blocks.push({
      clientId: `sample-breathe-${index + 1}-${breatheStart}`,
      kind: "breathe",
      round: index + 1,
      startedAt: new Date(breatheStart).toISOString(),
      endedAt: new Date(breatheEnd).toISOString(),
      inhaleSec: 5,
      holdTopSec: 0,
      exhaleSec: 5,
      holdBottomSec: 0,
      plannedSec: 120,
    });
    cursor = breatheEnd;
    const holdStart = cursor;
    const holdEnd = holdStart + plan.holdSec * 1000;
    const holdId = `sample-hold-${index + 1}-${holdStart}`;
    blocks.push({
      clientId: holdId,
      kind: "hold",
      round: index + 1,
      startedAt: new Date(holdStart).toISOString(),
      endedAt: new Date(holdEnd).toISOString(),
      inhaleSec: 5,
      holdTopSec: 0,
      exhaleSec: 5,
      holdBottomSec: 0,
      plannedSec: 120,
    });
    if (plan.firstUrgeSec !== null && plan.firstUrgeSec < plan.holdSec) {
      urges.push({
        clientId: `${holdId}-first`,
        blockClientId: holdId,
        kind: "first",
        at: new Date(holdStart + plan.firstUrgeSec * 1000).toISOString(),
        round: index + 1,
      });
    }
    if (plan.strongUrgeSec !== null && plan.strongUrgeSec < plan.holdSec) {
      urges.push({
        clientId: `${holdId}-strong`,
        blockClientId: holdId,
        kind: "strong",
        at: new Date(holdStart + plan.strongUrgeSec * 1000).toISOString(),
        round: index + 1,
      });
    }
    cursor = holdEnd;
  });

  const end = cursor;
  for (let t = start.getTime(); t <= end; t += 2000) {
    const sec = (t - start.getTime()) / 1000;
    heartRate.push({ ts: new Date(t).toISOString(), value: round1(hrAt(sec, plans) + noise(sec, 1.7)) });
  }
  for (let t = start.getTime(); t <= end; t += 5000) {
    const sec = (t - start.getTime()) / 1000;
    hrv.push({ ts: new Date(t).toISOString(), value: round1(clamp(hrvAt(sec, plans) + noise(sec, 9.1) * 0.6, 16, 96)) });
  }

  return {
    startedAt: start.toISOString(),
    endedAt: new Date(end).toISOString(),
    status: "completed",
    protocol,
    notes,
    rpe,
    blocks,
    urges,
    heartRate,
    hrv,
  };
}

export function generateDataset(now = new Date()): SampleDataset {
  const endDay = utcMidnight(now);
  if (endDay.getTime() > now.getTime() - 60_000) endDay.setUTCDate(endDay.getUTCDate() - 1);
  const startDay = new Date(endDay);
  startDay.setUTCDate(startDay.getUTCDate() - 55);

  const sessions: SampleSession[] = [];
  const daily: SampleDaily[] = [];
  const cursor = new Date(startDay);
  let sessionIndex = 0;
  while (cursor.getTime() <= endDay.getTime()) {
    const dayIndex = Math.round((cursor.getTime() - startDay.getTime()) / 86_400_000);
    const week = Math.min(7, Math.floor(dayIndex / 7));
    const dow = cursor.getUTCDay();
    const train = week < 2 ? dow === 1 || dow === 3 || dow === 5 : dow === 0 || dow === 1 || dow === 3 || dow === 5;
    const rhr = clamp(66 - week * 1.65 + (train ? -0.7 : 1.15) + noise(dayIndex, 2.2) * 0.35, 48, 74);
    const morningHrv = clamp(38 + week * 4.05 + (train ? 2.1 : -1.5) + noise(dayIndex, 4.4) * 0.8, 24, 92);
    const morning = new Date(cursor);
    morning.setUTCHours(13, 0, 0, 0);
    daily.push({ ts: morning.toISOString(), rhr: round1(rhr), hrv: round1(morningHrv) });

    if (train) {
      const plans = weekPlans(week, sessionIndex);
      const start = new Date(cursor);
      start.setUTCHours(15, 30, 0, 0);
      sessions.push(
        buildSession(
          start,
          plans,
          "Sample data. A simulated Mackenzie session, not a recording from Apple Health.",
          Math.max(3, Math.min(7, 6 - Math.floor(week / 2))),
        ),
      );
      sessionIndex += 1;
    }
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }

  const featuredStart = new Date(now.getTime() - 3 * 60 * 60 * 1000);
  sessions.push(
    buildSession(
      featuredStart,
      featuredPlans(),
      "Sample data. Reference 20-minute trace: HR waves on 5/5, plateaus on the holds, faster recovery each round.",
      5,
    ),
  );

  return { sessions, daily };
}

function weekPlans(week: number, sessionIndex: number): RoundPlan[] {
  const hold = [82, 94, 104, 112, 118, 120, 120, 120][week];
  const plateau0 = 96 - week * 2.4;
  const urgeShift = (sessionIndex % 3) * 2;
  return [0, 1, 2, 3, 4].map((round) => {
    const holdSec = Math.max(48, hold - round * 3);
    const recoverySec = Math.max(4, Math.round(36 - week * 4.1 - round * 4));
    return {
      breatheSec: 120,
      holdSec,
      plateau: round1(plateau0 - round * 3.2),
      recoverySec,
      firstUrgeSec: Math.min(holdSec - 12, 42 + round * 6 + urgeShift),
      strongUrgeSec: week < 5 ? Math.min(holdSec - 4, 64 + round * 6 + urgeShift) : null,
    };
  });
}

function hrAt(sec: number, plans: RoundPlan[]): number {
  let t = 0;
  for (let i = 0; i < plans.length; i += 1) {
    const plan = plans[i];
    if (sec < t + plan.breatheSec) {
      const local = sec - t;
      const wave = hrWave(local);
      const rec = i === 0 ? 0 : plans[i - 1].recoverySec;
      if (local < rec && rec > 0) {
        const plateau = plans[i - 1].plateau;
        const knee = rec * 0.42;
        if (local < knee) return plateau - 3 * (local / knee);
        const eased = smoothstep((local - knee) / (rec - knee));
        return plateau - 3 + (wave - (plateau - 3)) * eased;
      }
      return wave;
    }
    t += plan.breatheSec;
    if (sec < t + plan.holdSec) {
      const local = sec - t;
      return plan.plateau - (plan.plateau - 42) * Math.exp(-local / 12);
    }
    t += plan.holdSec;
  }
  return 56;
}

function hrvAt(sec: number, plans: RoundPlan[]): number {
  let t = 0;
  for (let i = 0; i < plans.length; i += 1) {
    const plan = plans[i];
    if (sec < t + plan.breatheSec) {
      const local = sec - t;
      const base = 68 + i * 2.5;
      const wobble = 6.5 * Math.sin((2 * Math.PI * (local % 18)) / 18);
      let target = base + wobble;
      const rec = i === 0 ? 0 : plans[i - 1].recoverySec;
      if (local < rec && rec > 0) {
        const eased = smoothstep(local / Math.max(8, rec * 0.75));
        target = 25 + (target - 25) * eased;
      }
      return target;
    }
    t += plan.breatheSec;
    if (sec < t + plan.holdSec) {
      const local = sec - t;
      const eased = Math.min(1, local / 8);
      const flat = 27 - i * 0.7;
      return 74 + (flat - 74) * eased;
    }
    t += plan.holdSec;
  }
  return 40;
}

/** 5s inhale rises from ~40 to ~72, 5s exhale falls back. */
function hrWave(localSec: number): number {
  const s = Math.sin((2 * Math.PI * (localSec % 10)) / 10 - Math.PI / 2);
  return 56 + 16 * s;
}

function smoothstep(k: number): number {
  const x = Math.min(1, Math.max(0, k));
  return x * x * (3 - 2 * x);
}

function noise(seed: number, salt: number): number {
  const x = Math.sin(seed * 12.9898 + salt * 78.233) * 43758.5453;
  return (x - Math.floor(x) - 0.5) * 1.6;
}

function utcMidnight(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}
