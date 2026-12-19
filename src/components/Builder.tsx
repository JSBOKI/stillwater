import { useMemo, useState } from "react";
import { formatPlan, parseProtocol, type Protocol } from "@shared/protocol";

export function Builder({
  initial,
  onClose,
  onUse,
  onSave,
}: {
  initial: Protocol;
  onClose: () => void;
  onUse: (protocol: Protocol) => void;
  onSave: (protocol: Protocol) => Promise<void>;
}) {
  const [draft, setDraft] = useState<Protocol>(() => ({
    ...initial,
    breatheSecByRound: initial.breatheSecByRound ? [...initial.breatheSecByRound] : undefined,
    holdSecByRound: initial.holdSecByRound ? [...initial.holdSecByRound] : undefined,
  }));
  const [descending, setDescending] = useState(Boolean(initial.breatheSecByRound?.length));
  const [perHold, setPerHold] = useState(Boolean(initial.holdSecByRound?.length));
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const protocol = useMemo(() => materialize(draft, descending, perHold), [draft, descending, perHold]);
  const plan = useMemo(() => {
    const parsed = parseProtocol(protocol);
    return parsed.ok ? formatPlan(parsed.protocol) : null;
  }, [protocol]);

  function set<K extends keyof Protocol>(key: K, value: Protocol[K]) {
    setDraft((current) => ({ ...current, [key]: value }));
  }

  function resize(rounds: number) {
    setDraft((current) => ({
      ...current,
      rounds,
      breatheSecByRound: resizeList(current.breatheSecByRound, rounds, current.breatheSec),
      holdSecByRound: resizeList(current.holdSecByRound, rounds, current.holdSec),
    }));
  }

  async function commit(save: boolean) {
    const parsed = parseProtocol(protocol);
    if (!parsed.ok) {
      setError(parsed.error);
      return;
    }
    setError(null);
    if (save) {
      setSaving(true);
      try {
        await onSave(parsed.protocol);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Could not save that preset.");
        setSaving(false);
        return;
      }
      setSaving(false);
    }
    onUse(parsed.protocol);
  }

  return (
    <div className="sheet" role="dialog" aria-modal="true" aria-labelledby="builder-title">
      <div className="sheet-card stack">
        <div className="spread">
          <h2 id="builder-title">Custom protocol</h2>
          <button type="button" className="btn-ghost" onClick={onClose}>Close</button>
        </div>
        <label className="field">
          <span>Name</span>
          <input value={draft.name} onChange={(event) => set("name", event.target.value)} maxLength={80} />
        </label>
        <div className="grid-2">
          <label className="field">
            <span>Rounds</span>
            <input type="number" min={1} max={20} value={draft.rounds} onChange={(event) => resize(Number(event.target.value))} />
          </label>
          <label className="field">
            <span>Breathing block (seconds)</span>
            <input type="number" min={4} max={1800} value={draft.breatheSec} onChange={(event) => set("breatheSec", Number(event.target.value))} />
          </label>
        </div>
        <div className="grid-4">
          <Num label="Inhale" value={draft.inhaleSec} onChange={(value) => set("inhaleSec", value)} />
          <Num label="Hold top" value={draft.holdTopSec} onChange={(value) => set("holdTopSec", value)} />
          <Num label="Exhale" value={draft.exhaleSec} onChange={(value) => set("exhaleSec", value)} />
          <Num label="Hold bottom" value={draft.holdBottomSec} onChange={(value) => set("holdBottomSec", value)} />
        </div>
        <div className="field">
          <span>Apnea hold</span>
          <div className="segment">
            <button type="button" className={draft.holdMode === "fixed" ? "on" : ""} onClick={() => set("holdMode", "fixed")}>Fixed length</button>
            <button type="button" className={draft.holdMode === "open" ? "on" : ""} onClick={() => set("holdMode", "open")}>Open stopwatch</button>
          </div>
        </div>
        {draft.holdMode === "fixed" ? (
          <Num label="Hold seconds (0 skips the apnea hold)" value={draft.holdSec} onChange={(value) => set("holdSec", value)} />
        ) : (
          <p className="muted">You end each hold yourself. First Urge and Strong Urge still log the time.</p>
        )}
        <label className="check">
          <input
            type="checkbox"
            checked={descending}
            onChange={(event) => {
              setDescending(event.target.checked);
              if (event.target.checked) {
                setDraft((current) => ({
                  ...current,
                  breatheSecByRound: resizeList(current.breatheSecByRound, current.rounds, current.breatheSec),
                }));
              }
            }}
          />
          <span>Descending recovery. Each round can use a shorter breathing block before the hold.</span>
        </label>
        {descending ? (
          <div className="grid-2">
            {Array.from({ length: draft.rounds }, (_, index) => (
              <Num
                key={index}
                label={`Round ${index + 1} breathe seconds`}
                value={draft.breatheSecByRound?.[index] ?? draft.breatheSec}
                onChange={(value) =>
                  setDraft((current) => {
                    const list = resizeList(current.breatheSecByRound, current.rounds, current.breatheSec);
                    list[index] = value;
                    return { ...current, breatheSecByRound: list };
                  })
                }
              />
            ))}
          </div>
        ) : null}
        {draft.holdMode === "fixed" ? (
          <label className="check">
            <input
              type="checkbox"
              checked={perHold}
              onChange={(event) => {
                setPerHold(event.target.checked);
                if (event.target.checked) {
                  setDraft((current) => ({
                    ...current,
                    holdSecByRound: resizeList(current.holdSecByRound, current.rounds, current.holdSec),
                  }));
                }
              }}
            />
            <span>Different hold length each round</span>
          </label>
        ) : null}
        {perHold && draft.holdMode === "fixed" ? (
          <div className="grid-2">
            {Array.from({ length: draft.rounds }, (_, index) => (
              <Num
                key={index}
                label={`Round ${index + 1} hold seconds`}
                value={draft.holdSecByRound?.[index] ?? draft.holdSec}
                onChange={(value) =>
                  setDraft((current) => {
                    const list = resizeList(current.holdSecByRound, current.rounds, current.holdSec);
                    list[index] = value;
                    return { ...current, holdSecByRound: list };
                  })
                }
              />
            ))}
          </div>
        ) : null}
        <p className="muted">{plan ? `Planned time ${plan}.` : "Check the timings."}</p>
        {error ? <p className="error">{error}</p> : null}
        <button type="button" className="btn-primary" onClick={() => void commit(false)}>Use this protocol</button>
        <button type="button" className="btn" disabled={saving} onClick={() => void commit(true)}>{saving ? "Saving…" : "Save preset and use it"}</button>
      </div>
    </div>
  );
}

function Num({ label, value, onChange }: { label: string; value: number; onChange: (value: number) => void }) {
  return (
    <label className="field">
      <span>{label}</span>
      <input type="number" value={Number.isFinite(value) ? value : 0} onChange={(event) => onChange(Number(event.target.value))} />
    </label>
  );
}

function resizeList(list: number[] | undefined, rounds: number, fallback: number): number[] {
  const next = list ? [...list] : [];
  while (next.length < rounds) next.push(fallback);
  return next.slice(0, rounds);
}

function materialize(draft: Protocol, descending: boolean, perHold: boolean): Protocol {
  const protocol: Protocol = { ...draft, rounds: Math.round(draft.rounds) || 1 };
  if (descending) protocol.breatheSecByRound = resizeList(draft.breatheSecByRound, protocol.rounds, draft.breatheSec);
  else delete protocol.breatheSecByRound;
  if (perHold && draft.holdMode === "fixed") protocol.holdSecByRound = resizeList(draft.holdSecByRound, protocol.rounds, draft.holdSec);
  else delete protocol.holdSecByRound;
  return protocol;
}
