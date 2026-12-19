export type MetricBlock = {
  kind: "breathe" | "hold";
  round: number;
  startedAt: string;
  endedAt: string | null;
};

export type MetricUrge = {
  kind: "first" | "strong";
  at: string;
};

export type MetricSample = {
  ts: string;
  value: number;
};

export type RoundMetric = {
  round: number;
  breatheAvgHr: number | null;
  exhaleLowHr: number | null;
  holdAvgHr: number | null;
  holdPlateauHr: number | null;
  recoverySec: number | null;
  breatheAvgHrv: number | null;
  holdAvgHrv: number | null;
  hrvRebound: number | null;
  holdSec: number | null;
  firstUrgeSec: number | null;
  strongUrgeSec: number | null;
};

export type SessionMetrics = {
  hasHeartRate: boolean;
  hasHrv: boolean;
  rounds: RoundMetric[];
  breatheAvgHr: number | null;
  holdAvgHr: number | null;
  breatheAvgHrv: number | null;
  holdAvgHrv: number | null;
  plateauFirst: number | null;
  plateauLast: number | null;
  recoveryFirstSec: number | null;
  recoveryLastMeasuredSec: number | null;
};

export type TrendDay = {
  date: string;
  sessions: number;
  apneaSec: number;
  holdCount: number;
  rhr: number | null;
  hrv: number | null;
};

export type Correlation = {
  id: string;
  practice: string;
  outcome: string;
  r: number | null;
  n: number;
};

export type TrendMath = {
  correlations: Correlation[];
  summary: string;
};

const RECOVERY_BAND_BPM = 6;

/**
 * Per-round physiology for one session.
 * Plateau is the median heart rate over the last 40% of the hold.
 * Recovery is how long after the hold heart rate stays back down inside
 * 6 bpm of the breathing-block baseline (median HR after the first 40s of
 * that block, so a slow step-down does not inflate the baseline).
 * HRV rebound is the mean HRV in the first 45s of the next breathing block
 * minus the mean HRV during the hold.
 */
export function computeSessionMetrics(
  blocks: MetricBlock[],
  urges: MetricUrge[],
  heartRate: MetricSample[],
  hrv: MetricSample[],
): SessionMetrics {
  const hr = sorted(heartRate);
  const hv = sorted(hrv);
  const breathes = blocks.filter((block) => block.kind === "breathe" && block.endedAt);
  const holds = blocks.filter((block) => block.kind === "hold" && block.endedAt);
  const rounds = uniqueRounds(blocks);

  const roundMetrics = rounds.map((round) => {
    const breathe = breathes.find((block) => block.round === round) ?? null;
    const hold = holds.find((block) => block.round === round) ?? null;
    const nextBreathe = breathes.find((block) => block.round === round + 1) ?? null;
    const breatheVals = breathe ? valuesBetween(hr, breathe.startedAt, breathe.endedAt!) : [];
    const holdVals = hold ? valuesBetween(hr, hold.startedAt, hold.endedAt!) : [];
    const breatheHrv = breathe ? valuesBetween(hv, breathe.startedAt, breathe.endedAt!) : [];
    const holdHrv = hold ? valuesBetween(hv, hold.startedAt, hold.endedAt!) : [];
    const baseline = breathe ? breathingBaseline(hr, breathe.startedAt, breathe.endedAt!) : null;
    let recoverySec: number | null = null;
    if (hold && nextBreathe && baseline !== null) {
      recoverySec = recoveryTime(hr, hold.endedAt!, nextBreathe.endedAt!, baseline);
    }
    let hrvRebound: number | null = null;
    if (hold && nextBreathe && holdHrv.length && hv.length) {
      const reboundEnd = new Date(
        Math.min(Date.parse(nextBreathe.endedAt!), Date.parse(nextBreathe.startedAt) + 45_000),
      ).toISOString();
      const reboundVals = valuesBetween(hv, nextBreathe.startedAt, reboundEnd);
      if (reboundVals.length) hrvRebound = mean(reboundVals)! - mean(holdHrv)!;
    }
    const holdStart = hold ? Date.parse(hold.startedAt) : null;
    const holdEnd = hold?.endedAt ? Date.parse(hold.endedAt) : null;
    return {
      round,
      breatheAvgHr: mean(breatheVals),
      exhaleLowHr: percentile(breatheVals, 0.05),
      holdAvgHr: mean(holdVals),
      holdPlateauHr: plateau(holdVals),
      recoverySec,
      breatheAvgHrv: mean(breatheHrv),
      holdAvgHrv: mean(holdHrv),
      hrvRebound,
      holdSec: holdStart !== null && holdEnd !== null ? (holdEnd - holdStart) / 1000 : null,
      firstUrgeSec: urgeOffset(urges, "first", holdStart, holdEnd),
      strongUrgeSec: urgeOffset(urges, "strong", holdStart, holdEnd),
    };
  });

  const breatheHrAll = breathes.flatMap((block) => valuesBetween(hr, block.startedAt, block.endedAt!));
  const holdHrAll = holds.flatMap((block) => valuesBetween(hr, block.startedAt, block.endedAt!));
  const breatheHrvAll = breathes.flatMap((block) => valuesBetween(hv, block.startedAt, block.endedAt!));
  const holdHrvAll = holds.flatMap((block) => valuesBetween(hv, block.startedAt, block.endedAt!));
  const plateaus = roundMetrics.map((round) => round.holdPlateauHr).filter((value): value is number => value !== null);
  const recoveries = roundMetrics.map((round) => round.recoverySec).filter((value): value is number => value !== null);

  return {
    hasHeartRate: hr.length > 0,
    hasHrv: hv.length > 0,
    rounds: roundMetrics,
    breatheAvgHr: mean(breatheHrAll),
    holdAvgHr: mean(holdHrAll),
    breatheAvgHrv: mean(breatheHrvAll),
    holdAvgHrv: mean(holdHrvAll),
    plateauFirst: plateaus[0] ?? null,
    plateauLast: plateaus.length ? plateaus[plateaus.length - 1] : null,
    recoveryFirstSec: recoveries[0] ?? null,
    recoveryLastMeasuredSec: recoveries.length ? recoveries[recoveries.length - 1] : null,
  };
}

export function localDate(iso: string, timeZone: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso.slice(0, 10);
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(date);
  } catch {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: "UTC",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(date);
  }
}

export function computeTrends(days: TrendDay[]): TrendMath {
  const full = days.map((day, index) => {
    const window = days.slice(Math.max(0, index - 6), index + 1);
    const sessions = window.reduce((sum, item) => sum + item.sessions, 0);
    const apneaSec = window.reduce((sum, item) => sum + item.apneaSec, 0);
    const holds = window.reduce((sum, item) => sum + item.holdCount, 0);
    return {
      ...day,
      sessions7: sessions,
      apneaMin7: apneaSec / 60,
      avgHold7: holds > 0 ? apneaSec / holds : null,
      complete: index >= 6,
    };
  });
  const usable = full.filter((day) => day.complete);

  const correlations: Correlation[] = [
    pair(usable, "sessions7_rhr", "Practice frequency", "resting heart rate", (day) => day.sessions7, (day) => day.rhr),
    pair(usable, "apnea7_rhr", "Apnea time", "resting heart rate", (day) => day.apneaMin7, (day) => day.rhr),
    pair(usable, "hold7_rhr", "Average hold", "resting heart rate", (day) => day.avgHold7, (day) => day.rhr),
    pair(usable, "sessions7_hrv", "Practice frequency", "daily HRV", (day) => day.sessions7, (day) => day.hrv),
    pair(usable, "apnea7_hrv", "Apnea time", "daily HRV", (day) => day.apneaMin7, (day) => day.hrv),
    pair(usable, "hold7_hrv", "Average hold", "daily HRV", (day) => day.avgHold7, (day) => day.hrv),
  ];

  return { correlations, summary: trendSummary(correlations) };
}

export function trendSummary(correlations: Correlation[]): string {
  const freqRhr = correlations.find((item) => item.id === "sessions7_rhr");
  const apneaRhr = correlations.find((item) => item.id === "apnea7_rhr");
  const freqHrv = correlations.find((item) => item.id === "sessions7_hrv");
  const apneaHrv = correlations.find((item) => item.id === "apnea7_hrv");
  const sentences = [
    line(freqRhr, "More frequent practice", "resting heart rate"),
    line(apneaRhr, "More time in breath holds", "resting heart rate"),
    line(freqHrv, "More frequent practice", "daily HRV"),
    line(apneaHrv, "More time in breath holds", "daily HRV"),
  ];
  sentences.push(
    "This describes how the two series move together across the logged days. It is not, by itself, evidence that the sessions caused the change.",
  );
  return sentences.join(" ");
}

function line(correlation: Correlation | undefined, practice: string, outcome: string): string {
  if (!correlation || correlation.r === null || correlation.n < 8) {
    return `There are not enough days yet to compare ${practice.toLowerCase()} with ${outcome}.`;
  }
  const mag = Math.abs(correlation.r);
  const strength = mag >= 0.7 ? "strong" : mag >= 0.45 ? "moderate" : mag >= 0.25 ? "mild" : "weak";
  const direction = correlation.r >= 0 ? "higher" : "lower";
  return `${practice} lines up with a ${direction} ${outcome} (r = ${correlation.r.toFixed(2)}, ${strength}, ${correlation.n} days).`;
}

function pair(
  days: Array<TrendDay & { sessions7: number; apneaMin7: number; avgHold7: number | null }>,
  id: string,
  practice: string,
  outcome: string,
  xOf: (day: (typeof days)[number]) => number | null,
  yOf: (day: (typeof days)[number]) => number | null,
): Correlation {
  const xs: number[] = [];
  const ys: number[] = [];
  for (const day of days) {
    const x = xOf(day);
    const y = yOf(day);
    if (x === null || y === null || !Number.isFinite(x) || !Number.isFinite(y)) continue;
    xs.push(x);
    ys.push(y);
  }
  return { id, practice, outcome, r: pearson(xs, ys), n: xs.length };
}

export function pearson(xs: number[], ys: number[]): number | null {
  const n = xs.length;
  if (n < 3 || n !== ys.length) return null;
  let sx = 0;
  let sy = 0;
  for (let i = 0; i < n; i += 1) {
    sx += xs[i];
    sy += ys[i];
  }
  const mx = sx / n;
  const my = sy / n;
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < n; i += 1) {
    const a = xs[i] - mx;
    const b = ys[i] - my;
    num += a * b;
    dx += a * a;
    dy += b * b;
  }
  if (dx === 0 || dy === 0) return null;
  return num / Math.sqrt(dx * dy);
}

export function median(values: number[]): number | null {
  if (!values.length) return null;
  const sortedValues = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sortedValues.length / 2);
  if (sortedValues.length % 2) return sortedValues[mid];
  return (sortedValues[mid - 1] + sortedValues[mid]) / 2;
}

export function mean(values: number[]): number | null {
  if (!values.length) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const sortedValues = [...values].sort((a, b) => a - b);
  const index = Math.min(sortedValues.length - 1, Math.max(0, Math.round((sortedValues.length - 1) * p)));
  return sortedValues[index];
}

function plateau(values: number[]): number | null {
  if (!values.length) return null;
  if (values.length < 5) return median(values);
  return median(values.slice(Math.floor(values.length * 0.6)));
}

function breathingBaseline(samples: MetricSample[], startIso: string, endIso: string): number | null {
  const start = Date.parse(startIso);
  const skipped = valuesBetween(samples, new Date(start + 40_000).toISOString(), endIso);
  if (skipped.length >= 4) return median(skipped);
  return median(valuesBetween(samples, startIso, endIso));
}

function recoveryTime(samples: MetricSample[], holdEndIso: string, breatheEndIso: string, baseline: number): number | null {
  const holdEnd = Date.parse(holdEndIso);
  const breatheEnd = Date.parse(breatheEndIso);
  const threshold = baseline + RECOVERY_BAND_BPM;
  const window = samples.filter((sample) => {
    const t = Date.parse(sample.ts);
    return t >= holdEnd && t <= breatheEnd;
  });
  const smoothed = smooth(window, 4000);
  let pending: number | null = null;
  for (const sample of smoothed) {
    if (sample.value <= threshold) {
      if (pending === null) pending = sample.t;
      else return (pending - holdEnd) / 1000;
    } else {
      pending = null;
    }
  }
  return null;
}

function smooth(samples: MetricSample[], windowMs: number): Array<{ t: number; value: number }> {
  const points = samples.map((sample) => ({ t: Date.parse(sample.ts), value: sample.value }));
  return points.map((point) => {
    const near = points.filter((other) => Math.abs(other.t - point.t) <= windowMs / 2).map((other) => other.value);
    return { t: point.t, value: median(near) ?? point.value };
  });
}

function valuesBetween(samples: MetricSample[], startIso: string, endIso: string): number[] {
  const start = Date.parse(startIso);
  const end = Date.parse(endIso);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return [];
  return samples
    .filter((sample) => {
      const t = Date.parse(sample.ts);
      return t >= start && t <= end;
    })
    .map((sample) => sample.value);
}

function urgeOffset(urges: MetricUrge[], kind: MetricUrge["kind"], holdStart: number | null, holdEnd: number | null): number | null {
  if (holdStart === null || holdEnd === null) return null;
  const match = urges.find((urge) => {
    if (urge.kind !== kind) return false;
    const t = Date.parse(urge.at);
    return t >= holdStart - 500 && t <= holdEnd + 500;
  });
  if (!match) return null;
  return (Date.parse(match.at) - holdStart) / 1000;
}

function uniqueRounds(blocks: MetricBlock[]): number[] {
  return [...new Set(blocks.map((block) => block.round))].sort((a, b) => a - b);
}

function sorted(samples: MetricSample[]): MetricSample[] {
  return [...samples].sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
}
