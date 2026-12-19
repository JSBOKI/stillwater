import type { Protocol } from "@shared/protocol";
import type { Correlation, RoundMetric, TrendDay } from "@shared/metrics";

export type Me = {
  id: string;
  email: string;
  name: string;
  simulated: boolean;
  visibility: string;
  ingestToken: string;
};

export type SessionSummary = {
  id: string;
  startedAt: string;
  endedAt: string | null;
  status: string;
  notes: string;
  rpe: number | null;
  isSample: boolean;
  protocol: Protocol | null;
  hasHeartRate: boolean;
  holdSec: number;
  rounds: number;
};

export type BlockView = {
  id: string;
  clientId: string | null;
  kind: string;
  round: number;
  startedAt: string;
  endedAt: string | null;
  inhaleSec: number | null;
  holdTopSec: number | null;
  exhaleSec: number | null;
  holdBottomSec: number | null;
  plannedSec: number | null;
};

export type UrgeView = {
  id: string;
  clientId: string | null;
  blockClientId: string | null;
  kind: string;
  at: string;
};

export type Point = { ts: string; value: number };

export type SessionDetail = SessionSummary & {
  blocks: BlockView[];
  urges: UrgeView[];
  heartRate: Point[];
  hrv: Point[];
  metrics: {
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
};

export type Trends = {
  days: TrendDay[];
  correlations: Correlation[];
  summary: string;
  sampleOnly: boolean;
  timeZone: string;
};

export class ApiError extends Error {
  code: string;
  status: number;
  constructor(message: string, code: string, status: number) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body && !(init.body instanceof FormData) && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const response = await fetch(path, { ...init, headers });
  const text = await response.text();
  const data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  if (!response.ok) {
    const code = typeof data.error === "string" ? data.error : "error";
    const message = typeof data.message === "string" ? data.message : typeof data.error === "string" ? data.error : response.statusText;
    throw new ApiError(message, code, response.status);
  }
  return data as T;
}

export const api = {
  me: () => request<Me>("/api/me"),
  rotateToken: () => request<{ ingestToken: string }>("/api/me/ingest-token", { method: "POST", body: "{}" }),
  presets: () => request<{ presets: Array<{ id: string; name: string; protocol: Protocol }> }>("/api/presets"),
  savePreset: (protocol: Protocol) => request<{ id: string }>("/api/presets", { method: "POST", body: JSON.stringify({ protocol }) }),
  deletePreset: (id: string) => request<{ ok: boolean }>(`/api/presets/${id}`, { method: "DELETE" }),
  sessions: () => request<{ sessions: SessionSummary[] }>("/api/sessions"),
  session: (id: string) => request<SessionDetail>(`/api/sessions/${id}`),
  createSession: (body: unknown) => request<{ id: string }>("/api/sessions", { method: "POST", body: JSON.stringify(body) }),
  updateSession: (id: string, body: unknown) => request<{ id: string }>(`/api/sessions/${id}`, { method: "PUT", body: JSON.stringify(body) }),
  deleteSession: (id: string) => request<{ ok: boolean }>(`/api/sessions/${id}`, { method: "DELETE" }),
  sample: () => request<{ loaded: boolean; sessions: number; samples: number }>("/api/sample-data"),
  sampleAction: (action: "load" | "clear") =>
    request<{ loaded: boolean; sessions: number; samples: number }>("/api/sample-data", {
      method: "POST",
      body: JSON.stringify({ action }),
    }),
  trends: (days: number, timeZone: string) =>
    request<Trends>(`/api/trends?days=${days}&timeZone=${encodeURIComponent(timeZone)}`),
  healthSummary: () =>
    request<{ types: Array<{ type: string; count: number; first: string | null; last: string | null }> }>("/api/health/summary"),
  importFile: (file: File, from: string, to: string) => {
    const body = new FormData();
    body.set("file", file);
    if (from) body.set("from", from);
    if (to) body.set("to", to);
    return request<{
      stored: number;
      duplicates: number;
      skipped: number;
      truncated: boolean;
      files: string[];
      read: { heart_rate: number; hrv_sdnn: number; resting_heart_rate: number };
    }>("/api/health/import", { method: "POST", body });
  },
};
