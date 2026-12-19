import { useEffect, useRef, useState } from "react";
import type { TrendDay } from "@shared/metrics";
import { api, type Trends } from "../api";

export function Trends() {
  const [days, setDays] = useState(56);
  const [data, setData] = useState<Trends | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    void api.trends(days, timeZone).then(setData).catch((err: Error) => setError(err.message));
  }, [days]);

  return (
    <section className="stack">
      <div className="spread">
        <div>
          <p className="phase-kicker">Weeks</p>
          <h1>How practice sits with resting heart rate</h1>
        </div>
        <label className="field">
          <span>Window</span>
          <select value={days} onChange={(event) => setDays(Number(event.target.value))}>
            <option value={28}>4 weeks</option>
            <option value={56}>8 weeks</option>
            <option value={84}>12 weeks</option>
            <option value={180}>26 weeks</option>
          </select>
        </label>
      </div>
      {error ? <p className="error">{error}</p> : null}
      {data ? (
        <>
          <p className="card" data-testid="trend-summary" style={{ padding: 16 }}>{data.summary}</p>
          <TrendChart days={data.days} />
          <div className="stats">
            {data.correlations.map((item) => (
              <div className="stat" key={item.id}>
                <b>{item.r === null ? "—" : item.r.toFixed(2)}</b>
                <span>{item.practice} vs {item.outcome} · n={item.n}</span>
              </div>
            ))}
          </div>
        </>
      ) : (
        <p className="muted">Loading the trend…</p>
      )}
    </section>
  );
}

function TrendChart({ days }: { days: TrendDay[] }) {
  const frame = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(360);
  const h = 220;
  useEffect(() => {
    const node = frame.current;
    if (!node) return;
    const update = () => {
      const next = Math.floor(node.clientWidth);
      if (next >= 280) setW(next);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const pad = { l: 36, r: 12, t: 16, b: 28 };
  const innerW = w - pad.l - pad.r;
  const innerH = h - pad.t - pad.b;
  const apnea = days.map((day) => day.apneaSec / 60);
  const maxApnea = Math.max(10, ...apnea);
  const rhr = days.map((day) => day.rhr).filter((value): value is number => value !== null);
  const hrv = days.map((day) => day.hrv).filter((value): value is number => value !== null);
  const rhrMin = rhr.length ? Math.min(...rhr) - 2 : 45;
  const rhrMax = rhr.length ? Math.max(...rhr) + 2 : 70;
  const hrvMin = hrv.length ? Math.min(...hrv) - 4 : 20;
  const hrvMax = hrv.length ? Math.max(...hrv) + 4 : 80;
  const x = (index: number) => pad.l + (days.length <= 1 ? innerW / 2 : (index / (days.length - 1)) * innerW);
  const line = (pick: (day: TrendDay) => number | null, min: number, max: number) => {
    const parts: string[] = [];
    days.forEach((day, index) => {
      const value = pick(day);
      if (value === null || max === min) return;
      const y = pad.t + innerH - ((value - min) / (max - min)) * innerH;
      parts.push(`${parts.length ? "L" : "M"}${x(index).toFixed(1)},${y.toFixed(1)}`);
    });
    return parts.join(" ");
  };
  return (
    <div className="card chart-card stack">
      <div className="chart-frame" ref={frame}>
      <svg viewBox={`0 0 ${w} ${h}`} role="img" aria-label="Daily apnea minutes">
        {days.map((day, index) => {
          const barH = (apnea[index] / maxApnea) * innerH;
          const barW = Math.max(1, innerW / Math.max(days.length, 1) - 2);
          return <rect key={day.date} x={x(index) - barW / 2} y={pad.t + innerH - barH} width={barW} height={barH} fill="rgba(215,242,90,0.45)" rx="2" />;
        })}
        <text x={pad.l} y="14" fill="#93a79a" fontSize="12">Daily apnea minutes</text>
      </svg>
      <svg viewBox={`0 0 ${w} ${h}`} role="img" aria-label="Resting heart rate and daily HRV">
        <path d={line((day) => day.rhr, rhrMin, rhrMax)} fill="none" stroke="#ff6a45" strokeWidth="2.4" />
        <path d={line((day) => day.hrv, hrvMin, hrvMax)} fill="none" stroke="#79b6ff" strokeWidth="2.4" />
        <text x={pad.l} y="14" fill="#ff6a45" fontSize="12">Resting HR</text>
        <text x={w - pad.r} y="14" textAnchor="end" fill="#79b6ff" fontSize="12">Daily HRV</text>
      </svg>
      </div>
    </div>
  );
}
