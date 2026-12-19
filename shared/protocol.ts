export type HoldMode = "fixed" | "open";

export type Protocol = {
  name: string;
  rounds: number;
  inhaleSec: number;
  holdTopSec: number;
  exhaleSec: number;
  holdBottomSec: number;
  breatheSec: number;
  /** Per-round breathing-block length. Missing entries use breatheSec. */
  breatheSecByRound?: number[];
  holdMode: HoldMode;
  holdSec: number;
  /** Per-round fixed hold length. Missing entries use holdSec. Ignored when holdMode is open. */
  holdSecByRound?: number[];
  description?: string;
};

export type BreathPhaseType = "inhale" | "holdTop" | "exhale" | "holdBottom";

export type Phase = {
  type: BreathPhaseType | "apnea";
  round: number;
  /** Null means an open-ended hold. */
  durationSec: number | null;
};

const BREATH_STEPS: Array<[BreathPhaseType, keyof Protocol]> = [
  ["inhale", "inhaleSec"],
  ["holdTop", "holdTopSec"],
  ["exhale", "exhaleSec"],
  ["holdBottom", "holdBottomSec"],
];

export function breatheSecFor(protocol: Protocol, round: number): number {
  const custom = protocol.breatheSecByRound?.[round - 1];
  return typeof custom === "number" && custom > 0 ? custom : protocol.breatheSec;
}

export function holdSecFor(protocol: Protocol, round: number): number | null {
  if (protocol.holdMode === "open") return null;
  const custom = protocol.holdSecByRound?.[round - 1];
  const sec = typeof custom === "number" ? custom : protocol.holdSec;
  return sec > 0 ? sec : null;
}

export function expandProtocol(protocol: Protocol): Phase[] {
  const phases: Phase[] = [];
  for (let round = 1; round <= protocol.rounds; round += 1) {
    const breathe = breatheSecFor(protocol, round);
    let elapsed = 0;
    let guard = 0;
    while (elapsed < breathe - 0.05 && guard < 4000) {
      guard += 1;
      for (const [type, key] of BREATH_STEPS) {
        const dur = protocol[key] as number;
        if (dur <= 0) continue;
        const remain = breathe - elapsed;
        if (remain <= 0.05) break;
        const use = Math.min(dur, remain);
        phases.push({ type, round, durationSec: roundSec(use) });
        elapsed += use;
      }
    }
    const hold = holdSecFor(protocol, round);
    if (protocol.holdMode === "open" || hold !== null) {
      phases.push({ type: "apnea", round, durationSec: hold === null ? null : roundSec(hold) });
    }
  }
  return phases;
}

function roundSec(n: number): number {
  return Math.round(n * 1000) / 1000;
}

export function plannedSeconds(protocol: Protocol): { fixedSec: number; openHolds: number } {
  let fixedSec = 0;
  let openHolds = 0;
  for (const phase of expandProtocol(protocol)) {
    if (phase.durationSec === null) openHolds += 1;
    else fixedSec += phase.durationSec;
  }
  return { fixedSec, openHolds };
}

export function formatClock(totalSec: number): string {
  const sec = Math.max(0, Math.round(totalSec));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${s.toString().padStart(2, "0")}`;
}

export function formatPlan(protocol: Protocol): string {
  const { fixedSec, openHolds } = plannedSeconds(protocol);
  const base = formatClock(fixedSec);
  if (openHolds === 0) return base;
  if (fixedSec <= 0) return openHolds === 1 ? "Open hold" : `${openHolds} open holds`;
  return `${base} + ${openHolds} open hold${openHolds === 1 ? "" : "s"}`;
}

export const PRESETS: Protocol[] = [
  {
    name: "Mackenzie 5×(2m 5/5 + 2m Hold)",
    description: "Five rounds. Two minutes of 5-second inhale / 5-second exhale, then a two-minute breath hold.",
    rounds: 5,
    inhaleSec: 5,
    holdTopSec: 0,
    exhaleSec: 5,
    holdBottomSec: 0,
    breatheSec: 120,
    holdMode: "fixed",
    holdSec: 120,
  },
  {
    name: "Easy start · 3×(2m 5/5 + open hold)",
    description: "Same 5/5 wave, three rounds, and you end each hold yourself. Start here.",
    rounds: 3,
    inhaleSec: 5,
    holdTopSec: 0,
    exhaleSec: 5,
    holdBottomSec: 0,
    breatheSec: 120,
    holdMode: "open",
    holdSec: 0,
  },
  {
    name: "CO2 table · descending recovery",
    description: "Fixed one-minute holds. Breathing recovery steps down each round. Keep the holds comfortable.",
    rounds: 8,
    inhaleSec: 5,
    holdTopSec: 0,
    exhaleSec: 5,
    holdBottomSec: 0,
    breatheSec: 120,
    breatheSecByRound: [120, 105, 90, 75, 60, 50, 40, 30],
    holdMode: "fixed",
    holdSec: 60,
  },
  {
    name: "Box breathing · 4-4-4-4",
    description: "Four minutes of even box breathing. No apnea hold.",
    rounds: 1,
    inhaleSec: 4,
    holdTopSec: 4,
    exhaleSec: 4,
    holdBottomSec: 4,
    breatheSec: 256,
    holdMode: "fixed",
    holdSec: 0,
  },
  {
    name: "4-7-8 calm",
    description: "Twelve rounds of inhale 4, hold 7, exhale 8. No apnea hold.",
    rounds: 1,
    inhaleSec: 4,
    holdTopSec: 7,
    exhaleSec: 8,
    holdBottomSec: 0,
    breatheSec: 228,
    holdMode: "fixed",
    holdSec: 0,
  },
  {
    name: "Button check · 20s + 15s hold",
    description: "A short loop to learn First Urge, Strong Urge, and End Hold before a real session.",
    rounds: 1,
    inhaleSec: 4,
    holdTopSec: 0,
    exhaleSec: 4,
    holdBottomSec: 0,
    breatheSec: 20,
    holdMode: "fixed",
    holdSec: 15,
  },
];

export const DEFAULT_PRESET = PRESETS[0];

type ParseOk = { ok: true; protocol: Protocol };
type ParseErr = { ok: false; error: string };

export function parseProtocol(input: unknown): ParseOk | ParseErr {
  if (!input || typeof input !== "object") return { ok: false, error: "Protocol is missing." };
  const raw = input as Record<string, unknown>;
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (name.length < 1 || name.length > 80) return { ok: false, error: "Name the protocol in 80 characters or fewer." };

  const rounds = num(raw.rounds);
  if (rounds === null || rounds < 1 || rounds > 20 || !Number.isInteger(rounds)) {
    return { ok: false, error: "Rounds must be a whole number from 1 to 20." };
  }

  const inhaleSec = num(raw.inhaleSec);
  const holdTopSec = num(raw.holdTopSec);
  const exhaleSec = num(raw.exhaleSec);
  const holdBottomSec = num(raw.holdBottomSec);
  const breatheSec = num(raw.breatheSec);
  const holdSec = num(raw.holdSec);
  if (
    inhaleSec === null ||
    holdTopSec === null ||
    exhaleSec === null ||
    holdBottomSec === null ||
    breatheSec === null ||
    holdSec === null
  ) {
    return { ok: false, error: "Breath timings need to be numbers." };
  }
  if (inhaleSec < 1 || inhaleSec > 60) return { ok: false, error: "Inhale must be between 1 and 60 seconds." };
  if (exhaleSec < 1 || exhaleSec > 90) return { ok: false, error: "Exhale must be between 1 and 90 seconds." };
  if (holdTopSec < 0 || holdTopSec > 120) return { ok: false, error: "Top hold must be between 0 and 120 seconds." };
  if (holdBottomSec < 0 || holdBottomSec > 180) return { ok: false, error: "Bottom hold must be between 0 and 180 seconds." };
  if (breatheSec < 4 || breatheSec > 1800) return { ok: false, error: "Each breathing block must be between 4 and 1800 seconds." };
  if (holdSec < 0 || holdSec > 900) return { ok: false, error: "Hold length must be between 0 and 900 seconds." };
  if (inhaleSec + holdTopSec + exhaleSec + holdBottomSec < 2) {
    return { ok: false, error: "The breath cycle needs at least 2 seconds." };
  }

  const holdMode = raw.holdMode === "open" ? "open" : raw.holdMode === "fixed" ? "fixed" : null;
  if (!holdMode) return { ok: false, error: "Hold mode must be fixed or open." };

  const breatheSecByRound = optionalList(raw.breatheSecByRound, rounds, 4, 1800);
  if (breatheSecByRound === "bad") return { ok: false, error: "Descending recovery needs one duration per round." };
  const holdSecByRound = optionalList(raw.holdSecByRound, rounds, 0, 900);
  if (holdSecByRound === "bad") return { ok: false, error: "Per-round holds need one duration per round." };

  const description = typeof raw.description === "string" ? raw.description.trim().slice(0, 280) : undefined;
  const protocol: Protocol = {
    name,
    rounds,
    inhaleSec: roundSec(inhaleSec),
    holdTopSec: roundSec(holdTopSec),
    exhaleSec: roundSec(exhaleSec),
    holdBottomSec: roundSec(holdBottomSec),
    breatheSec: roundSec(breatheSec),
    holdMode,
    holdSec: roundSec(holdSec),
  };
  if (breatheSecByRound) protocol.breatheSecByRound = breatheSecByRound;
  if (holdSecByRound) protocol.holdSecByRound = holdSecByRound;
  if (description) protocol.description = description;
  return { ok: true, protocol };
}

function num(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
  return null;
}

function optionalList(value: unknown, rounds: number, min: number, max: number): number[] | undefined | "bad" {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length === 0) return undefined;
  if (value.length !== rounds) return "bad";
  const out: number[] = [];
  for (const item of value) {
    const n = num(item);
    if (n === null || n < min || n > max) return "bad";
    out.push(roundSec(n));
  }
  return out;
}

export function phaseLabel(type: Phase["type"]): string {
  switch (type) {
    case "inhale":
      return "Inhale";
    case "exhale":
      return "Exhale";
    case "holdTop":
      return "Hold full";
    case "holdBottom":
      return "Hold empty";
    case "apnea":
      return "Hold";
  }
}

export function phaseHint(type: Phase["type"]): string {
  switch (type) {
    case "inhale":
      return "Easy air in. Heart rate usually rises.";
    case "exhale":
      return "Quiet air out. Heart rate usually falls.";
    case "holdTop":
      return "Full lungs, soft face, no strain.";
    case "holdBottom":
      return "Empty lungs. Stay relaxed.";
    case "apnea":
      return "Empty hold. Tap an urge when it arrives. End whenever you want.";
  }
}
