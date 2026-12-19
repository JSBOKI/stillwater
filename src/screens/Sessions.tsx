import { useEffect, useState } from "react";
import { formatClock } from "@shared/protocol";
import { api, type SessionSummary } from "../api";
import { onLink } from "../router";

export function Sessions() {
  const [sessions, setSessions] = useState<SessionSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function load() {
    const result = await api.sessions();
    setSessions(result.sessions);
  }

  useEffect(() => {
    void load().catch((err: Error) => setError(err.message));
  }, []);

  async function loadSample() {
    setBusy(true);
    try {
      await api.sampleAction("load");
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load sample data.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="stack">
      <div>
        <p className="phase-kicker">Log</p>
        <h1>Sessions</h1>
        <p className="lede">Every start, hold, urge, and stop is stored with its timestamp.</p>
      </div>
      {error ? <p className="error">{error}</p> : null}
      {sessions && sessions.length === 0 ? (
        <div className="card stack">
          <h2>Nothing logged yet</h2>
          <p className="muted">Load the simulated Mackenzie series to see the heart-rate wave and hold plateaus before your first Apple Health import.</p>
          <button type="button" className="btn-primary" data-testid="load-sample" disabled={busy} onClick={() => void loadSample()}>
            {busy ? "Loading sample…" : "Load sample data"}
          </button>
        </div>
      ) : null}
      <div>
        {sessions?.map((session) => {
          const duration = session.endedAt ? (Date.parse(session.endedAt) - Date.parse(session.startedAt)) / 1000 : null;
          return (
            <a key={session.id} className="session-link" href={`/sessions/${session.id}`} onClick={onLink(`/sessions/${session.id}`)} data-testid="session-link">
              <div className="spread">
                <strong>{session.protocol?.name ?? "Session"}</strong>
                {session.isSample ? <span className="badge">Sample data</span> : <span className="badge quiet">{session.status}</span>}
              </div>
              <span className="muted">
                {new Date(session.startedAt).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}
                {duration !== null ? ` · ${formatClock(duration)}` : ""}
                {session.holdSec ? ` · holds ${formatClock(session.holdSec)}` : ""}
                {session.hasHeartRate ? " · HR overlap" : ""}
              </span>
            </a>
          );
        })}
      </div>
    </section>
  );
}
