import { useEffect, useRef, useState } from "react";
import { catchUp, currentPhase, endHoldEarly, markUrge, startEngine, stopEngine, type EngineState } from "@shared/engine";
import { DEFAULT_PRESET, PRESETS, formatClock, formatPlan, parseProtocol, phaseHint, phaseLabel, type Protocol } from "@shared/protocol";
import { api } from "../api";
import { playExhale, playHoldEnd, playHoldStart, playInhale, playSoft, playUrge, setWakeLock, unlockAudio } from "../audio";
import { Builder } from "../components/Builder";
import { ACTIVE_KEY, sessionBody } from "../payload";
import { navigate } from "../router";

type Active = {
  sessionId: string;
  protocol: Protocol;
  startedAtMs: number;
  state: EngineState;
};

type PresetRow = { id: string; name: string; protocol: Protocol };

export function Practice() {
  const [protocol, setProtocol] = useState<Protocol>(DEFAULT_PRESET);
  const [presets, setPresets] = useState<PresetRow[]>([]);
  const [builder, setBuilder] = useState(false);
  const [soundOn, setSoundOn] = useState(true);
  const [run, setRun] = useState<Active | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [resume, setResume] = useState<Active | null>(null);
  const [wrap, setWrap] = useState<{ id: string; body: ReturnType<typeof sessionBody> } | null>(null);
  const [notes, setNotes] = useState("");
  const [rpe, setRpe] = useState<number | null>(null);
  const [confirmStop, setConfirmStop] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [wakeOn, setWakeOn] = useState(false);
  const soundRef = useRef(true);
  const runRef = useRef<Active | null>(null);
  const orb = useRef<SVGGElement | null>(null);
  soundRef.current = soundOn;
  runRef.current = run;

  useEffect(() => {
    void api.presets().then((result) => setPresets(result.presets)).catch(() => undefined);
    const raw = sessionStorage.getItem(ACTIVE_KEY);
    if (!raw) return;
    try {
      const saved = JSON.parse(raw) as Active;
      if (saved?.state?.status === "running") setResume(saved);
    } catch {
      sessionStorage.removeItem(ACTIVE_KEY);
    }
  }, []);

  useEffect(() => {
    if (!run || run.state.status !== "running") return;
    const id = window.setInterval(() => {
      const at = Date.now();
      setNow(at);
      setRun((current) => {
        if (!current || current.state.status !== "running") return current;
        const base = stamped(current);
        const nextState = catchUp(base.state, base.protocol, at);
        const next = { ...base, state: nextState };
        runRef.current = next;
        if (
          nextState.phaseIndex !== current.state.phaseIndex ||
          nextState.urges.length !== current.state.urges.length ||
          nextState.status !== current.state.status
        ) {
          persist(next);
          void flush(next);
        }
        if (nextState.status === "completed") queueMicrotask(() => void finish(next));
        return next;
      });
    }, 100);
    return () => window.clearInterval(id);
  }, [run?.state.status]);

  const phaseIndex = run?.state.phaseIndex ?? -1;
  useEffect(() => {
    if (!run || run.state.status !== "running" || !soundRef.current) return;
    const phase = currentPhase(run.state);
    if (!phase) return;
    const previous = phaseIndex > 0 ? run.state.phases[phaseIndex - 1] : null;
    if (previous?.type === "apnea") playHoldEnd();
    else if (phase.type === "apnea") playHoldStart();
    else if (phase.type === "inhale") playInhale();
    else if (phase.type === "exhale") playExhale();
    else playSoft();
  }, [phaseIndex, run?.state.status]);

  useEffect(() => {
    const phase = run ? currentPhase(run.state) : null;
    const node = orb.current;
    if (!node || !phase) return;
    const target = phase.type === "inhale" || phase.type === "holdTop" ? 1 : 0.62;
    const from = phase.type === "inhale" ? 0.62 : phase.type === "exhale" ? 1 : target;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    node.style.transition = "none";
    node.style.transform = `scale(${from})`;
    void node.getBoundingClientRect();
    const dur = phase.durationSec ?? 0;
    node.style.transition = !reduce && (phase.type === "inhale" || phase.type === "exhale")
      ? `transform ${dur}s cubic-bezier(0.45, 0.05, 0.55, 1)`
      : "none";
    node.style.transform = `scale(${target})`;
  }, [phaseIndex, run?.state.status]);

  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === "hidden" && runRef.current) void flush(runRef.current, true);
    };
    document.addEventListener("visibilitychange", onHide);
    return () => document.removeEventListener("visibilitychange", onHide);
  }, []);

  async function start(nextProtocol = protocol) {
    const parsed = parseProtocol(nextProtocol);
    if (!parsed.ok) {
      setError(parsed.error);
      return;
    }
    setError(null);
    setWrap(null);
    try {
      await unlockAudio();
    } catch {
      setError("Sound could not start. The timer still runs.");
    }
    const locked = await setWakeLock(true);
    setWakeOn(locked);
    const startedAtMs = Date.now();
    const state = startEngine(parsed.protocol, startedAtMs);
    const active: Active = { sessionId: "", protocol: parsed.protocol, startedAtMs, state };
    setRun(active);
    runRef.current = active;
    persist(active);
    void flush(active);
  }

  function onUrge(kind: "first" | "strong") {
    if (!run) return;
    if (soundOn) playUrge();
    const base = stamped(run);
    const next = { ...base, state: markUrge(base.state, kind, Date.now()) };
    setRun(next);
    persist(next);
    void flush(next);
  }

  function onEndHold() {
    if (!run) return;
    const base = stamped(run);
    const next = { ...base, state: endHoldEarly(base.state, base.protocol, Date.now()) };
    setRun(next);
    persist(next);
    void flush(next);
    if (next.state.status === "completed") void finish(next);
  }

  async function onStop() {
    if (!run) return;
    const base = stamped(run);
    const next = { ...base, state: stopEngine(base.state, Date.now()) };
    setConfirmStop(false);
    await finish(next);
  }

  async function finish(active: Active) {
    if (finishedStarts.has(active.startedAtMs)) return;
    finishedStarts.add(active.startedAtMs);
    const settled = stamped(active);
    setRun(null);
    runRef.current = null;
    sessionStorage.removeItem(ACTIVE_KEY);
    await setWakeLock(false);
    setWakeOn(false);
    const id = await flush(settled);
    idsByStart.delete(settled.startedAtMs);
    if (!id) return;
    setNotes("");
    setRpe(null);
    setWrap({ id, body: sessionBody(settled.protocol, settled.startedAtMs, settled.state) });
  }

  async function saveWrap() {
    if (!wrap) return;
    await api.updateSession(wrap.id, { ...wrap.body, notes, rpe });
    const id = wrap.id;
    setWrap(null);
    navigate(`/sessions/${id}`);
  }

  const phase = run ? currentPhase(run.state) : null;
  const openBlock = run?.state.blocks[run.state.blocks.length - 1];
  const urgeFor = (kind: "first" | "strong") =>
    run?.state.urges.find((urge) => urge.kind === kind && urge.blockClientId === openBlock?.clientId);
  const remain = phase && run
    ? phase.durationSec === null
      ? (now - run.state.phaseStartedAtMs) / 1000
      : Math.max(0, ((run.state.phaseEndsAtMs ?? now) - now) / 1000)
    : 0;
  const progress = phase && phase.durationSec
    ? 1 - Math.min(1, remain / phase.durationSec)
    : phase?.type === "apnea"
      ? Math.min(1, remain / 120)
      : 0;

  return (
    <div className={run ? "practice-grid" : "stack"}>
      <section className={phase?.type === "apnea" ? "hold-panel stack" : "stack"}>
        {run && phase ? (
          <>
            <div className="pacer-wrap">
              <p className="phase-kicker">Round {phase.round} of {run.protocol.rounds}</p>
              <div className="pacer" aria-hidden="true">
                <svg viewBox="0 0 200 200">
                  <circle cx="100" cy="100" r="90" fill="none" stroke="rgba(237,243,238,0.12)" strokeWidth="3" />
                  <circle
                    cx="100"
                    cy="100"
                    r="90"
                    fill="none"
                    stroke={phase.type === "apnea" ? "#ffb15a" : "#d7f25a"}
                    strokeWidth="4"
                    strokeLinecap="round"
                    strokeDasharray={2 * Math.PI * 90}
                    strokeDashoffset={(1 - progress) * 2 * Math.PI * 90}
                    transform="rotate(-90 100 100)"
                  />
                  <g ref={orb} className="pacer-orb">
                    <circle cx="100" cy="100" r="62" fill={phase.type === "apnea" ? "#ffb15a" : "#d7f25a"} opacity="0.92" />
                  </g>
                </svg>
              </div>
              <h1 className="phase-word" data-testid="phase-label" aria-live="polite">{phaseLabel(phase.type)}</h1>
              <p className="phase-time" data-testid="phase-time">{formatClock(remain)}</p>
              <p className="phase-hint">{phaseHint(phase.type)}</p>
            </div>
            {phase.type === "apnea" ? (
              <div className="stack">
                <button type="button" className={urgeFor("first") ? "urge logged" : "urge"} data-testid="first-urge" onClick={() => onUrge("first")} disabled={Boolean(urgeFor("first"))}>
                  <strong>First Urge</strong>
                  <span>{urgeFor("first") ? formatClock((urgeFor("first")!.atMs - (openBlock?.startedAtMs ?? urgeFor("first")!.atMs)) / 1000) : "Tap"}</span>
                </button>
                <button type="button" className={urgeFor("strong") ? "urge strong logged" : "urge"} data-testid="strong-urge" onClick={() => onUrge("strong")} disabled={Boolean(urgeFor("strong"))}>
                  <strong>Strong Urge</strong>
                  <span>{urgeFor("strong") ? formatClock((urgeFor("strong")!.atMs - (openBlock?.startedAtMs ?? urgeFor("strong")!.atMs)) / 1000) : "Tap"}</span>
                </button>
                <button type="button" className="urge" data-testid="end-hold" onClick={onEndHold}>
                  <strong>{phase.durationSec === null ? "End hold" : "End Hold Early"}</strong>
                  <span>Log the real length</span>
                </button>
              </div>
            ) : null}
            <button type="button" className="btn-danger" data-testid="stop-session" onClick={() => setConfirmStop(true)}>Stop session</button>
            <p className="faint">{soundOn ? "Sound cues on." : "Sound cues off."} {wakeOn ? "Screen stay-awake is on." : "Screen stay-awake is unavailable in this browser."}</p>
          </>
        ) : (
          <>
            <div>
              <p className="phase-kicker">Practice</p>
              <h1 style={{ fontSize: "clamp(2.4rem, 8vw, 4rem)" }}>Settle, then hold.</h1>
              <p className="lede">Five-five breathing keeps heart rate in a low wave and HRV high. The hold lifts heart rate into a plateau and flattens HRV.</p>
            </div>
            {resume ? (
              <div className="card stack">
                <strong>A session is still open on this phone.</strong>
                <div className="row">
                  <button type="button" className="btn" onClick={() => {
                    const caught = catchUp(resume.state, resume.protocol, Date.now());
                    const next = { ...resume, state: caught };
                    setResume(null);
                    if (caught.status !== "running") {
                      void finish(next);
                      return;
                    }
                    setRun(next);
                    void setWakeLock(true).then(setWakeOn);
                  }}>Resume</button>
                  <button type="button" className="btn-ghost" onClick={() => {
                    const saved = resume;
                    sessionStorage.removeItem(ACTIVE_KEY);
                    setResume(null);
                    const stopped = { ...saved, state: stopEngine(saved.state, Date.now()) };
                    void flush(stopped).catch(() => undefined);
                  }}>Discard</button>
                </div>
              </div>
            ) : null}
            <div className="chips" aria-label="Presets">
              {PRESETS.map((preset) => (
                <button
                  key={preset.name}
                  type="button"
                  className={protocol.name === preset.name ? "chip active" : "chip"}
                  data-testid={preset.name.startsWith("Mackenzie") ? "preset-mackenzie" : undefined}
                  onClick={() => setProtocol(preset)}
                >
                  {preset.name}
                </button>
              ))}
              {presets.map((preset) => (
                <button key={preset.id} type="button" className={protocol.name === preset.protocol.name ? "chip active" : "chip"} onClick={() => setProtocol(preset.protocol)}>
                  {preset.name}
                </button>
              ))}
            </div>
            <div className="card">
              <div className="spread">
                <h2 style={{ fontSize: "1.5rem" }}>{protocol.name}</h2>
                <button type="button" className="btn-ghost" onClick={() => setBuilder(true)}>Customize</button>
              </div>
              <p className="lede">{protocol.description}</p>
              <p>{formatPlan(protocol)} · {protocol.rounds} round{protocol.rounds === 1 ? "" : "s"} · inhale {protocol.inhaleSec}s / exhale {protocol.exhaleSec}s</p>
            </div>
            <p className="note">Holds do not need to be a maximum. Tap First Urge and Strong Urge when they show up, end the hold whenever you want, and start easy. Stop if you feel unwell.</p>
            <label className="row">
              <input type="checkbox" checked={soundOn} onChange={(event) => setSoundOn(event.target.checked)} />
              Gentle sound cues
            </label>
            {error ? <p className="error">{error}</p> : null}
            <button type="button" className="btn-primary" data-testid="start-session" onClick={() => void start()}>Start</button>
          </>
        )}
      </section>
      {run ? (
        <aside className="card stack">
          <h2>This round</h2>
          <p className="muted">Round {phase?.round} · {run.protocol.name}</p>
          <div className="row">
            {Array.from({ length: run.protocol.rounds }, (_, index) => (
              <span key={index} className="badge" style={{ opacity: index + 1 === phase?.round ? 1 : 0.35 }}>{index + 1}</span>
            ))}
          </div>
          <p className="note">Early holds often take half a minute for heart rate to step back into the breathing wave. Later rounds usually recover in a few seconds, with a lower plateau.</p>
        </aside>
      ) : null}
      {builder ? (
        <Builder
          initial={protocol}
          onClose={() => setBuilder(false)}
          onUse={(next) => {
            setProtocol(next);
            setBuilder(false);
          }}
          onSave={async (next) => {
            await api.savePreset(next);
            const result = await api.presets();
            setPresets(result.presets);
          }}
        />
      ) : null}
      {confirmStop ? (
        <div className="sheet" role="dialog" aria-modal="true">
          <div className="sheet-card stack">
            <h2>End this session?</h2>
            <p className="muted">The time so far is saved, including any urges you marked.</p>
            <button type="button" className="btn-danger" data-testid="confirm-stop" onClick={() => void onStop()}>End session</button>
            <button type="button" className="btn" onClick={() => setConfirmStop(false)}>Keep going</button>
          </div>
        </div>
      ) : null}
      {wrap ? (
        <div className="sheet" role="dialog" aria-modal="true">
          <div className="sheet-card stack">
            <h2>Session saved</h2>
            <p className="muted">Optional effort score and a note. You can skip this.</p>
            <div className="chips">
              {Array.from({ length: 10 }, (_, index) => (
                <button key={index} type="button" className={rpe === index + 1 ? "chip active" : "chip"} onClick={() => setRpe(index + 1)}>{index + 1}</button>
              ))}
            </div>
            <label className="field">
              <span>Note</span>
              <textarea value={notes} onChange={(event) => setNotes(event.target.value)} placeholder="How the holds felt" />
            </label>
            <button type="button" className="btn-primary" onClick={() => void saveWrap()}>Save note</button>
            <button type="button" className="btn-ghost" onClick={() => navigate(`/sessions/${wrap.id}`)}>Skip</button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

const idsByStart = new Map<number, string>();
const creates = new Map<number, Promise<string>>();
const finishedStarts = new Set<number>();

function stamped(active: Active): Active {
  const sessionId = active.sessionId || idsByStart.get(active.startedAtMs) || "";
  return sessionId && sessionId !== active.sessionId ? { ...active, sessionId } : active;
}

async function flush(active: Active, keepalive = false): Promise<string> {
  const known = active.sessionId || idsByStart.get(active.startedAtMs) || "";
  const body = sessionBody(active.protocol, active.startedAtMs, active.state);
  try {
    if (!known) {
      let pending = creates.get(active.startedAtMs);
      if (!pending) {
        pending = api.createSession(body).then((created) => {
          idsByStart.set(active.startedAtMs, created.id);
          active.sessionId = created.id;
          persist(stamped(active));
          return created.id;
        }).finally(() => {
          creates.delete(active.startedAtMs);
        });
        creates.set(active.startedAtMs, pending);
      }
      const id = await pending;
      active.sessionId = id;
      return id;
    }
    active.sessionId = known;
    await fetch(`/api/sessions/${known}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      keepalive,
    });
    return known;
  } catch (error) {
    console.error(error);
    return active.sessionId || known;
  }
}

function persist(active: Active) {
  sessionStorage.setItem(ACTIVE_KEY, JSON.stringify(active));
}
