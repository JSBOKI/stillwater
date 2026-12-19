import { useEffect, useMemo, useRef, useState } from "react";
import type { BlockView, Point, UrgeView } from "../api";

type Mode = "split" | "overlay";

const H = 250;

export function SessionChart({
  startedAt,
  endedAt,
  blocks,
  urges,
  heartRate,
  hrv,
}: {
  startedAt: string;
  endedAt: string | null;
  blocks: BlockView[];
  urges: UrgeView[];
  heartRate: Point[];
  hrv: Point[];
}) {
  const [mode, setMode] = useState<Mode>("split");
  const frame = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(360);
  const start = Date.parse(startedAt);
  const end = Date.parse(endedAt ?? new Date().toISOString());
  const span = Math.max(1, end - start);
  const model = useMemo(() => build(start, span, blocks, urges, heartRate, hrv), [start, span, blocks, urges, heartRate, hrv]);
  useEffect(() => {
    const node = frame.current;
    if (!node) return;
    const update = () => {
      const next = Math.floor(node.clientWidth);
      if (next >= 280) setWidth(next);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => observer.disconnect();
  }, [heartRate.length, hrv.length]);

  if (!heartRate.length && !hrv.length) {
    return (
      <div className="card">
        <h2>No overlapping samples</h2>
        <p className="lede">Import Apple Health or load sample data. The chart appears when heart rate or HRV falls inside this session.</p>
      </div>
    );
  }

  return (
    <section className="card chart-card" data-testid="chart">
      <div className="spread" style={{ padding: "4px 8px 8px" }}>
        <div>
          <h2 style={{ fontSize: "1.45rem" }}>Heart rate and HRV</h2>
          <p className="lede">Shaded bands are 5/5 breathing and breath holds.</p>
        </div>
        <div className="chart-toggle" role="group" aria-label="Chart layout">
          <button type="button" className={mode === "split" ? "on" : ""} onClick={() => setMode("split")}>Split</button>
          <button type="button" className={mode === "overlay" ? "on" : ""} onClick={() => setMode("overlay")}>Overlay</button>
        </div>
      </div>
      <div className="legend">
        <span><i className="swatch" style={{ background: "var(--hr)" }} /> Heart rate</span>
        <span><i className="swatch" style={{ background: "var(--hrv)" }} /> HRV</span>
        <span><i className="swatch" style={{ background: "rgba(121,182,255,.45)" }} /> Hold</span>
      </div>
      <div className="chart-frame" ref={frame}>
        {mode === "split" ? (
          <div className="stack">
            <Panel title="Heart rate" unit="bpm" color="var(--hr)" points={model.hr} regions={model.regions} urges={model.urges} spanMs={span} width={width} />
            <Panel title="HRV" unit="ms" color="var(--hrv)" points={model.hv} regions={model.regions} urges={model.urges} spanMs={span} width={width} />
          </div>
        ) : (
          <Overlay regions={model.regions} urges={model.urges} hr={model.hr} hrv={model.hv} spanMs={span} width={width} />
        )}
      </div>
    </section>
  );
}

type Region = { x: number; w: number; kind: string; label: string };
type PlotPoint = { x: number; y: number; value: number };
type UrgeMark = { x: number; kind: string };

function Panel({
  title,
  unit,
  color,
  points,
  regions,
  urges,
  spanMs,
  width,
}: {
  title: string;
  unit: string;
  color: string;
  points: PlotPoint[];
  regions: Region[];
  urges: UrgeMark[];
  spanMs: number;
  width: number;
}) {
  const pad = { l: 42, r: 16, t: 26, b: 28 };
  const innerW = width - pad.l - pad.r;
  const innerH = H - pad.t - pad.b;
  const domain = domainOf(points.map((point) => point.value), title === "HRV" ? [0, 100] : [35, 100]);
  const y = (value: number) => pad.t + innerH - ((value - domain[0]) / (domain[1] - domain[0])) * innerH;
  const ticks = niceTicks(domain[0], domain[1], 4);
  const d = pathOf(points, y, pad.l, innerW);
  return (
    <svg viewBox={`0 0 ${width} ${H}`} role="img" aria-label={`${title} over the session`}>
      <text x={pad.l} y="16" fill="#c5d4cb" fontSize="13">{title} · {unit}</text>
      {regions.map((region, index) => (
        <g key={`${region.kind}-${index}`}>
          <rect x={pad.l + region.x * innerW} y={pad.t} width={Math.max(1, region.w * innerW)} height={innerH} fill={region.kind === "hold" ? "rgba(121,182,255,0.16)" : "rgba(215,242,90,0.08)"} />
          {region.w * innerW >= region.label.length * 7 + 12 ? <text x={pad.l + region.x * innerW + 6} y={pad.t + 16} fill="#c5d4cb" fontSize="12">{region.label}</text> : null}
        </g>
      ))}
      {ticks.map((tick) => (
        <g key={tick}>
          <line x1={pad.l} x2={width - pad.r} y1={y(tick)} y2={y(tick)} stroke="rgba(237,243,238,0.08)" />
          <text x={pad.l - 8} y={y(tick) + 4} textAnchor="end" fill="#6d8176" fontSize="12">{Math.round(tick)}</text>
        </g>
      ))}
      {d ? <path d={d} fill="none" stroke={color} strokeWidth="2.4" strokeLinejoin="round" strokeLinecap="round" /> : null}
      {urges.map((urge, index) => (
        <g key={`${urge.kind}-${index}`}>
          <line x1={pad.l + urge.x * innerW} x2={pad.l + urge.x * innerW} y1={pad.t} y2={pad.t + innerH} stroke={urge.kind === "strong" ? "#ffb15a" : "#d7f25a"} strokeDasharray="3 3" />
        </g>
      ))}
      {minuteTicks(innerW, pad.l, spanMs, H)}
    </svg>
  );
}

function Overlay({ regions, urges, hr, hrv, spanMs, width }: { regions: Region[]; urges: UrgeMark[]; hr: PlotPoint[]; hrv: PlotPoint[]; spanMs: number; width: number }) {
  const pad = { l: 42, r: 46, t: 22, b: 28 };
  const innerW = width - pad.l - pad.r;
  const innerH = 280 - pad.t - pad.b;
  const hrDomain = domainOf(hr.map((point) => point.value), [35, 100]);
  const hvDomain = domainOf(hrv.map((point) => point.value), [0, 100]);
  const yHr = (value: number) => pad.t + innerH - ((value - hrDomain[0]) / (hrDomain[1] - hrDomain[0])) * innerH;
  const yHv = (value: number) => pad.t + innerH - ((value - hvDomain[0]) / (hvDomain[1] - hvDomain[0])) * innerH;
  const hrPath = pathOf(hr, yHr, pad.l, innerW);
  const hvPath = pathOf(hrv, yHv, pad.l, innerW);
  return (
    <svg viewBox={`0 0 ${width} 280`} role="img" aria-label="Heart rate and HRV on one timeline">
      {regions.map((region, index) => (
        <rect key={index} x={pad.l + region.x * innerW} y={pad.t} width={Math.max(1, region.w * innerW)} height={innerH} fill={region.kind === "hold" ? "rgba(121,182,255,0.16)" : "rgba(215,242,90,0.08)"} />
      ))}
      {hrPath ? <path d={hrPath} fill="none" stroke="var(--hr)" strokeWidth="2.4" /> : null}
      {hvPath ? <path d={hvPath} fill="none" stroke="var(--hrv)" strokeWidth="2.4" /> : null}
      {urges.map((urge, index) => (
        <line key={index} x1={pad.l + urge.x * innerW} x2={pad.l + urge.x * innerW} y1={pad.t} y2={pad.t + innerH} stroke="#ffb15a" strokeDasharray="3 3" />
      ))}
      <text x="8" y="16" fill="#ff6a45" fontSize="12">bpm</text>
      <text x={width - 8} y="16" textAnchor="end" fill="#79b6ff" fontSize="12">ms</text>
      {minuteTicks(innerW, pad.l, spanMs, 280)}
    </svg>
  );
}

function minuteTicks(innerW: number, padL: number, spanMs: number, height: number) {
  const minutes = Math.max(spanMs / 60000, 0.25);
  let step = minutes > 30 ? 5 : minutes > 12 ? 2 : 1;
  while ((innerW / minutes) * step < 42 && step < minutes) step *= 2;
  const ticks = [];
  for (let minute = 0; minute <= minutes + 0.001; minute += step) {
    const x = padL + (minute / minutes) * innerW;
    ticks.push(
      <text key={minute} x={x} y={height - 8} textAnchor="middle" fill="#6d8176" fontSize="12">{Math.round(minute)}</text>,
    );
  }
  return <g>{ticks}</g>;
}

function build(start: number, span: number, blocks: BlockView[], urges: UrgeView[], heartRate: Point[], hrv: Point[]) {
  const xOf = (iso: string) => (Date.parse(iso) - start) / span;
  const regions: Region[] = blocks
    .filter((block) => block.endedAt)
    .map((block) => {
      const x = clamp01(xOf(block.startedAt));
      const right = clamp01(xOf(block.endedAt!));
      return {
        x,
        w: Math.max(0, right - x),
        kind: block.kind,
        label: block.kind === "hold" ? `Hold ${block.round}` : breathLabel(block),
      };
    });
  const toPoints = (series: Point[]): PlotPoint[] =>
    series
      .map((point) => ({ x: clamp01(xOf(point.ts)), y: 0, value: point.value }))
      .filter((point) => point.x >= 0 && point.x <= 1);
  return {
    regions,
    urges: urges.map((urge) => ({ x: clamp01(xOf(urge.at)), kind: urge.kind })),
    hr: toPoints(heartRate),
    hv: toPoints(hrv),
  };
}

function pathOf(points: PlotPoint[], y: (value: number) => number, padL: number, innerW: number): string | null {
  if (!points.length) return null;
  return points
    .map((point, index) => `${index ? "L" : "M"}${(padL + point.x * innerW).toFixed(1)},${y(point.value).toFixed(1)}`)
    .join(" ");
}

function domainOf(values: number[], fallback: [number, number]): [number, number] {
  if (!values.length) return fallback;
  let min = Math.min(...values);
  let max = Math.max(...values);
  if (max - min < 8) {
    min -= 4;
    max += 4;
  }
  const pad = (max - min) * 0.12;
  return [min - pad, max + pad];
}

function niceTicks(min: number, max: number, count: number): number[] {
  const step = (max - min) / count;
  return Array.from({ length: count + 1 }, (_, index) => min + step * index);
}

function breathLabel(block: BlockView): string {
  if (block.inhaleSec && block.exhaleSec) return `${trimSec(block.inhaleSec)}/${trimSec(block.exhaleSec)}`;
  return "Breathe";
}

function trimSec(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

function clamp01(n: number): number {
  return Math.min(1, Math.max(0, n));
}
