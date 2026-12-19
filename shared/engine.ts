import { breatheSecFor, expandProtocol, type Phase, type Protocol } from "./protocol.js";

export type BlockDraft = {
  clientId: string;
  kind: "breathe" | "hold";
  round: number;
  startedAtMs: number;
  endedAtMs: number | null;
  inhaleSec: number;
  holdTopSec: number;
  exhaleSec: number;
  holdBottomSec: number;
  plannedSec: number | null;
};

export type UrgeDraft = {
  clientId: string;
  blockClientId: string;
  kind: "first" | "strong";
  atMs: number;
  round: number;
};

export type EngineState = {
  phases: Phase[];
  phaseIndex: number;
  phaseStartedAtMs: number;
  phaseEndsAtMs: number | null;
  blocks: BlockDraft[];
  urges: UrgeDraft[];
  status: "running" | "completed" | "stopped";
  endedAtMs: number | null;
};

export function startEngine(protocol: Protocol, nowMs: number): EngineState {
  const phases = expandProtocol(protocol);
  const state: EngineState = {
    phases,
    phaseIndex: 0,
    phaseStartedAtMs: nowMs,
    phaseEndsAtMs: null,
    blocks: [],
    urges: [],
    status: phases.length ? "running" : "completed",
    endedAtMs: phases.length ? null : nowMs,
  };
  if (!phases.length) return state;
  armPhase(state, protocol, 0, nowMs);
  return state;
}

export function currentPhase(state: EngineState): Phase | null {
  if (state.status !== "running") return null;
  return state.phases[state.phaseIndex] ?? null;
}

/** Advance every phase whose end is already in the past. Used when the phone wakes. */
export function catchUp(state: EngineState, protocol: Protocol, nowMs: number): EngineState {
  const next = clone(state);
  for (let i = 0; i < 8000 && next.status === "running"; i += 1) {
    if (next.phaseEndsAtMs === null || next.phaseEndsAtMs > nowMs) break;
    finishPhase(next, protocol, next.phaseEndsAtMs);
  }
  return next;
}

export function tick(state: EngineState, protocol: Protocol, nowMs: number): EngineState {
  return catchUp(state, protocol, nowMs);
}

export function endHoldEarly(state: EngineState, protocol: Protocol, nowMs: number): EngineState {
  const next = clone(state);
  const phase = currentPhase(next);
  if (!phase || phase.type !== "apnea" || next.status !== "running") return next;
  finishPhase(next, protocol, nowMs);
  return next;
}

export function markUrge(state: EngineState, kind: "first" | "strong", nowMs: number): EngineState {
  const next = clone(state);
  const phase = currentPhase(next);
  if (!phase || phase.type !== "apnea" || next.status !== "running") return next;
  const block = openBlock(next);
  if (!block || block.kind !== "hold") return next;
  if (next.urges.some((urge) => urge.kind === kind && urge.blockClientId === block.clientId)) return next;
  next.urges.push({
    clientId: id("urge"),
    blockClientId: block.clientId,
    kind,
    atMs: nowMs,
    round: phase.round,
  });
  return next;
}

export function stopEngine(state: EngineState, nowMs: number): EngineState {
  const next = clone(state);
  if (next.status !== "running") return next;
  const block = openBlock(next);
  if (block) block.endedAtMs = nowMs;
  next.status = "stopped";
  next.endedAtMs = nowMs;
  return next;
}

function finishPhase(state: EngineState, protocol: Protocol, atMs: number): void {
  const phase = state.phases[state.phaseIndex];
  if (!phase || state.status !== "running") return;
  const block = openBlock(state);
  const nextIndex = state.phaseIndex + 1;
  const nextPhase = state.phases[nextIndex];
  const leavingSegment = !nextPhase || segmentKey(nextPhase) !== segmentKey(phase);
  if (leavingSegment && block) block.endedAtMs = atMs;
  if (!nextPhase) {
    state.status = "completed";
    state.endedAtMs = atMs;
    return;
  }
  state.phaseIndex = nextIndex;
  armPhase(state, protocol, nextIndex, atMs);
}

function armPhase(state: EngineState, protocol: Protocol, index: number, atMs: number): void {
  const phase = state.phases[index];
  state.phaseStartedAtMs = atMs;
  state.phaseEndsAtMs = phase.durationSec === null ? null : atMs + phase.durationSec * 1000;
  const block = openBlock(state);
  if (!block || segmentKey(phase) !== blockSegment(block)) {
    state.blocks.push(makeBlock(protocol, phase, atMs));
  }
}

function makeBlock(protocol: Protocol, phase: Phase, atMs: number): BlockDraft {
  const apnea = phase.type === "apnea";
  return {
    clientId: id(apnea ? "hold" : "breathe"),
    kind: apnea ? "hold" : "breathe",
    round: phase.round,
    startedAtMs: atMs,
    endedAtMs: null,
    inhaleSec: protocol.inhaleSec,
    holdTopSec: protocol.holdTopSec,
    exhaleSec: protocol.exhaleSec,
    holdBottomSec: protocol.holdBottomSec,
    plannedSec: apnea ? phase.durationSec : breatheSecFor(protocol, phase.round),
  };
}

function segmentKey(phase: Phase): string {
  return `${phase.round}:${phase.type === "apnea" ? "hold" : "breathe"}`;
}

function blockSegment(block: BlockDraft): string {
  return `${block.round}:${block.kind === "hold" ? "hold" : "breathe"}`;
}

function openBlock(state: EngineState): BlockDraft | null {
  const block = state.blocks[state.blocks.length - 1];
  if (!block || block.endedAtMs !== null) return null;
  return block;
}

function clone(state: EngineState): EngineState {
  return {
    ...state,
    phases: state.phases,
    blocks: state.blocks.map((block) => ({ ...block })),
    urges: state.urges.map((urge) => ({ ...urge })),
  };
}

let seq = 0;
function id(prefix: string): string {
  seq += 1;
  return `${prefix}-${seq.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}
