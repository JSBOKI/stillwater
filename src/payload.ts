import type { EngineState } from "@shared/engine";
import type { Protocol } from "@shared/protocol";

export function sessionBody(protocol: Protocol, startedAtMs: number, state: EngineState, notes = "", rpe: number | null = null) {
  return {
    startedAt: new Date(startedAtMs).toISOString(),
    endedAt: state.endedAtMs ? new Date(state.endedAtMs).toISOString() : null,
    status: state.status === "running" ? "in_progress" : state.status,
    protocol,
    notes,
    rpe,
    blocks: state.blocks.map((block) => ({
      clientId: block.clientId,
      kind: block.kind,
      round: block.round,
      startedAt: new Date(block.startedAtMs).toISOString(),
      endedAt: block.endedAtMs ? new Date(block.endedAtMs).toISOString() : null,
      inhaleSec: block.inhaleSec,
      holdTopSec: block.holdTopSec,
      exhaleSec: block.exhaleSec,
      holdBottomSec: block.holdBottomSec,
      plannedSec: block.plannedSec,
    })),
    urges: state.urges.map((urge) => ({
      clientId: urge.clientId,
      blockClientId: urge.blockClientId,
      kind: urge.kind,
      at: new Date(urge.atMs).toISOString(),
    })),
  };
}

export const ACTIVE_KEY = "stillwater-active-v1";
