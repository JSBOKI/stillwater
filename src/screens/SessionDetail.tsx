import { useEffect, useState } from "react";
import { formatClock } from "@shared/protocol";
import type { RoundMetric } from "@shared/metrics";
import { api, type SessionDetail } from "../api";
import { SessionChart } from "../components/Chart";
import { navigate, onLink } from "../router";

export function SessionDetailView({ id }: { id: string }) {
  const [session, setSession] = useState<SessionDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notes, setNotes] = useState("");
  const [rpe, setRpe] = useState<number | null>(null);

  useEffect(() => {
    void api.session(id).then((detail) => {
      setSession(detail);
      setNotes(detail.notes);
      setRpe(detail.rpe);
    }).catch((err: Error) => setError(err.message));
  }, [id]);

  if (error) return <p className="error">{error}</p>;
  if (!session) return <p className="muted">Loading session…</p>;
  const metrics = session.metrics;

  return (
    <article className="stack">
      <a href="/sessions" onClick={onLink("/sessions")} className="muted">All sessions</a>
      <div className="spread">
        <div>
          <p className="phase-kicker">{new Date(session.startedAt).toLocaleString(undefined, { weekday: "long", month: "long", day: "numeric", hour: "numeric", minute: "2-digit" })}</p>
          <h1>{session.protocol?.name ?? "Session"}</h1>
        </div>
        {session.isSample ? <span className="badge">Sample data</span> : null}
      </div>
      <div className="stats">
        <div className="stat"><b>{fmt(metrics.breatheAvgHr, 0)}</b><span>Avg HR while breathing</span></div>
        <div className="stat"><b>{fmt(metrics.holdAvgHr, 0)}</b><span>Avg HR on holds</span></div>
        <div className="stat"><b>{metrics.plateauFirst !== null && metrics.plateauLast !== null ? `${Math.round(metrics.plateauFirst)} → ${Math.round(metrics.plateauLast)}` : "—"}</b><span>Hold plateau, first to last</span></div>
        <div className="stat"><b>{metrics.recoveryFirstSec !== null ? `${Math.round(metrics.recoveryFirstSec)}s` : "—"}</b><span>First recovery into the wave</span></div>
      </div>
      <SessionChart
        startedAt={session.startedAt}
        endedAt={session.endedAt}
        blocks={session.blocks}
        urges={session.urges}
        heartRate={session.heartRate}
        hrv={session.hrv}
      />
      {!metrics.hasHrv ? <p className="note">Apple Health HRV (SDNN) is usually a few readings a day, so a hold can have heart rate and still have no HRV line. Sample data fills both.</p> : null}
      <p className="muted">Recovery and the HRV rebound are measured on the next breathing block. The last hold leaves those blank.</p>
      <section className="rounds">
        {metrics.rounds.map((round) => (
          <RoundCard key={round.round} round={round} />
        ))}
      </section>
      {session.isSample ? (
        <p className="muted">{session.notes}</p>
      ) : (
        <form
          className="card stack"
          onSubmit={(event) => {
            event.preventDefault();
            void api.updateSession(session.id, {
              startedAt: session.startedAt,
              endedAt: session.endedAt,
              status: session.status,
              protocol: session.protocol,
              notes,
              rpe,
              blocks: session.blocks.map((block) => ({
                clientId: block.clientId,
                kind: block.kind,
                round: block.round,
                startedAt: block.startedAt,
                endedAt: block.endedAt,
                inhaleSec: block.inhaleSec,
                holdTopSec: block.holdTopSec,
                exhaleSec: block.exhaleSec,
                holdBottomSec: block.holdBottomSec,
                plannedSec: block.plannedSec,
              })),
              urges: session.urges.map((urge) => ({
                clientId: urge.clientId,
                blockClientId: urge.blockClientId,
                kind: urge.kind,
                at: urge.at,
              })),
            }).then(() => navigate(`/sessions/${session.id}`)).catch((err: Error) => setError(err.message));
          }}
        >
          <h2>Note and effort</h2>
          <div className="chips">
            {Array.from({ length: 10 }, (_, index) => (
              <button key={index} type="button" className={rpe === index + 1 ? "chip active" : "chip"} onClick={() => setRpe(index + 1)}>{index + 1}</button>
            ))}
          </div>
          <textarea value={notes} onChange={(event) => setNotes(event.target.value)} />
          <button className="btn" type="submit">Save note</button>
        </form>
      )}
    </article>
  );
}

function RoundCard({ round }: { round: RoundMetric }) {
  return (
    <section className="round-card">
      <h3>Round {round.round}</h3>
      <div className="metric"><span>Breathing HR</span><b>{fmt(round.breatheAvgHr, 0)} bpm</b></div>
      <div className="metric"><span>Exhale low</span><b>{fmt(round.exhaleLowHr, 0)} bpm</b></div>
      <div className="metric"><span>Hold average</span><b>{fmt(round.holdAvgHr, 0)} bpm</b></div>
      <div className="metric"><span>Hold plateau</span><b>{fmt(round.holdPlateauHr, 0)} bpm</b></div>
      <div className="metric"><span>Recovery into the wave</span><b>{round.recoverySec === null ? "—" : `${Math.round(round.recoverySec)}s`}</b></div>
      <div className="metric"><span>HRV breathing / hold</span><b>{fmt(round.breatheAvgHrv, 0)} / {fmt(round.holdAvgHrv, 0)} ms</b></div>
      <div className="metric"><span>HRV rebound</span><b>{round.hrvRebound === null ? "—" : `${round.hrvRebound > 0 ? "+" : ""}${round.hrvRebound.toFixed(0)} ms`}</b></div>
      <div className="metric"><span>Hold length</span><b>{round.holdSec === null ? "—" : formatClock(round.holdSec)}</b></div>
      <div className="metric"><span>First urge</span><b>{round.firstUrgeSec === null ? "—" : formatClock(round.firstUrgeSec)}</b></div>
      <div className="metric"><span>Strong urge</span><b>{round.strongUrgeSec === null ? "—" : formatClock(round.strongUrgeSec)}</b></div>
    </section>
  );
}

function fmt(value: number | null, digits: number): string {
  if (value === null || !Number.isFinite(value)) return "—";
  return value.toFixed(digits);
}
