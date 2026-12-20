import { IdentityError, requireIdentity, type VerifiedIdentity } from "./cursor/identity.js";
import type { Store, SqlStatement } from "./store.js";
import { computeSessionMetrics, computeTrends, localDate, type MetricBlock, type MetricSample, type TrendDay } from "../shared/metrics.js";
import { parseProtocol, type Protocol } from "../shared/protocol.js";
import { generateDataset } from "../shared/sample.js";
import {
  countTypes,
  MAX_IMPORT,
  MAX_SAMPLES_PER_REQUEST,
  readRange,
  samplesFromJson,
  type ParsedSample,
} from "../shared/health.js";

const SAMPLE_ROLLING = "sample-rolling";
const SAMPLE_DAILY = "sample-daily";
const SAMPLE_SESSION_HR = "sample-session";
const ROWS_PER_INSERT = 12;
const STATEMENTS_PER_BATCH = 400;
const IDENTITY_HEADERS = ["x-cursor-identity-v2", "x-cursor-identity"];

export type ApiEnv = {
  SINGLE_USER_MODE?: string;
  RENDER?: string;
};

type UserRow = {
  id: string;
  email: string;
  name: string;
  ingest_token: string;
  created_at: string;
  updated_at: string;
};

type SessionRow = {
  id: string;
  user_id: string;
  started_at: string;
  ended_at: string | null;
  status: string;
  protocol_json: string;
  notes: string;
  rpe: number | null;
  is_sample: number;
  created_at: string;
  updated_at: string;
  has_hr?: number | boolean;
};

type BlockRow = {
  id: string;
  session_id: string;
  client_id: string | null;
  kind: string;
  round_index: number;
  started_at: string;
  ended_at: string | null;
  inhale_sec: number | null;
  hold_top_sec: number | null;
  exhale_sec: number | null;
  hold_bottom_sec: number | null;
  planned_sec: number | null;
};

type UrgeRow = {
  id: string;
  session_id: string;
  block_client_id: string | null;
  client_id: string | null;
  kind: string;
  at: string;
};

type CleanSession = {
  startedAt: string;
  endedAt: string | null;
  status: "in_progress" | "completed" | "stopped";
  protocol: Protocol;
  notes: string;
  rpe: number | null;
  blocks: CleanBlock[];
  urges: CleanUrge[];
};

type CleanBlock = {
  clientId: string;
  kind: "breathe" | "hold";
  round: number;
  startedAt: string;
  endedAt: string | null;
  inhaleSec: number;
  holdTopSec: number;
  exhaleSec: number;
  holdBottomSec: number;
  plannedSec: number | null;
};

type CleanUrge = {
  clientId: string;
  blockClientId: string;
  kind: "first" | "strong";
  at: string;
};

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}

/**
 * API routes shared by the Node server and the Cloudflare Worker.
 * Returns null when the request is not an API or health check, so static assets can handle it.
 * This module must not import Node built-ins. The Worker bundle starts here.
 */
export async function handleApi(request: Request, store: Store, env: ApiEnv): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname;
  if (path !== "/healthz" && !path.startsWith("/api/")) return null;
  try {
    const response = await route(request, url, store, env);
    return withSecurity(response);
  } catch (error) {
    if (error instanceof HttpError) return withSecurity(json(error.status, { error: error.message }));
    const message = error instanceof Error ? error.message : "Something went wrong.";
    console.error(JSON.stringify({ level: "error", path, message }));
    return withSecurity(json(500, { error: message }));
  }
}

export async function openAccount(
  request: Request,
  store: Store,
  env: ApiEnv,
): Promise<{ user: UserRow; identity: VerifiedIdentity } | Response> {
  try {
    const identity = useSingleOwner(request, env) ? singleOwner() : await requireIdentity(request, { onFailure: "throw" });
    const user = await ensureUser(store, identity);
    return { user, identity };
  } catch (error) {
    if (error instanceof IdentityError) {
      return json(error.status, {
        error: "sign_in_required",
        message: "Sign in with Grok to open Stillwater.",
      });
    }
    throw error;
  }
}

export async function storeParsedSamples(
  store: Store,
  userId: string,
  samples: ParsedSample[],
  isSample = 0,
  sourceFor?: (sample: ParsedSample) => string,
): Promise<{ inserted: number; duplicates: number }> {
  if (!samples.length) return { inserted: 0, duplicates: 0 };
  const writes = sampleWrites(userId, samples, isSample, sourceFor);
  const inserted = await applyWrites(store, writes);
  return { inserted, duplicates: Math.max(0, samples.length - inserted) };
}

async function route(request: Request, url: URL, store: Store, env: ApiEnv): Promise<Response> {
  const path = url.pathname;
  const method = request.method.toUpperCase();

  if (method === "GET" && path === "/healthz") return text("ok");
  if (method === "GET" && path === "/api/ready") return json(200, { ok: true });
  if (method === "GET" && path === "/api/health") return json(200, { ok: true });

  if (method === "POST" && path === "/api/health/ingest") return ingest(request, store);
  if (method === "POST" && path === "/api/health/import") {
    return json(413, {
      error: "Apple Health files are read in the browser. Choose the export again in Settings so only heart samples are uploaded.",
    });
  }

  const opened = await openAccount(request, store, env);
  if (opened instanceof Response) return opened;
  const { user, identity } = opened;

  if (method === "GET" && path === "/api/me") {
    return json(200, {
      id: user.id,
      email: user.email,
      name: user.name,
      simulated: identity.simulated,
      visibility: identity.appVisibility,
      ingestToken: user.ingest_token,
    });
  }

  if (method === "POST" && path === "/api/me/ingest-token") {
    const ingestToken = randomToken();
    await store.run("UPDATE users SET ingest_token = ?, updated_at = ? WHERE id = ?", [ingestToken, nowIso(), user.id]);
    return json(200, { ingestToken });
  }

  if (path === "/api/presets") {
    if (method === "GET") {
      const rows = await store.all<{ id: string; name: string; protocol_json: string; created_at: string }>(
        "SELECT id, name, protocol_json, created_at FROM presets WHERE user_id = ? ORDER BY created_at DESC",
        [user.id],
      );
      return json(200, {
        presets: rows.map((row) => ({
          id: row.id,
          name: row.name,
          createdAt: row.created_at,
          protocol: JSON.parse(row.protocol_json) as Protocol,
        })),
      });
    }
    if (method === "POST") {
      const body = await readJson(request);
      const record = asRecord(body);
      const parsed = parseProtocol(record?.protocol ?? body);
      if (!parsed.ok) return json(400, { error: parsed.error });
      const id = crypto.randomUUID();
      await store.run("INSERT INTO presets (id, user_id, name, protocol_json, created_at) VALUES (?, ?, ?, ?, ?)", [
        id,
        user.id,
        parsed.protocol.name,
        JSON.stringify(parsed.protocol),
        nowIso(),
      ]);
      return json(201, { id, protocol: parsed.protocol });
    }
  }

  const presetId = match(path, /^\/api\/presets\/([^/]+)$/);
  if (presetId && method === "DELETE") {
    const changes = await store.run("DELETE FROM presets WHERE id = ? AND user_id = ?", [decodeURIComponent(presetId), user.id]);
    if (!changes) return json(404, { error: "That preset is not on this account." });
    return json(200, { ok: true });
  }

  if (path === "/api/sessions" && method === "GET") return listSessions(store, user.id);
  if (path === "/api/sessions" && method === "POST") {
    const parsed = cleanSession(await readJson(request));
    if ("error" in parsed) return json(400, { error: parsed.error });
    const id = crypto.randomUUID();
    await saveSession(store, user.id, id, parsed, false, "insert");
    return json(201, { id });
  }

  const sessionId = match(path, /^\/api\/sessions\/([^/]+)$/);
  if (sessionId && method === "GET") {
    const detail = await loadDetail(store, user.id, decodeURIComponent(sessionId));
    if (!detail) return json(404, { error: "That session is not on this account." });
    return json(200, detail);
  }
  if (sessionId && method === "PUT") {
    const parsed = cleanSession(await readJson(request));
    if ("error" in parsed) return json(400, { error: parsed.error });
    const id = decodeURIComponent(sessionId);
    const existing = await store.get<{ id: string; is_sample: number }>("SELECT id, is_sample FROM sessions WHERE id = ? AND user_id = ?", [
      id,
      user.id,
    ]);
    if (!existing) return json(404, { error: "That session is not on this account." });
    if (existing.is_sample) return json(400, { error: "Sample sessions stay as they were generated. Clear sample data to remove them." });
    await saveSession(store, user.id, id, parsed, false, "update");
    return json(200, { id });
  }
  if (sessionId && method === "DELETE") {
    const id = decodeURIComponent(sessionId);
    const existing = await store.get<{ id: string }>("SELECT id FROM sessions WHERE id = ? AND user_id = ?", [id, user.id]);
    if (!existing) return json(404, { error: "That session is not on this account." });
    await applyStatements(store, [
      { sql: "DELETE FROM urges WHERE session_id = ?", params: [id] },
      { sql: "DELETE FROM blocks WHERE session_id = ?", params: [id] },
      { sql: "DELETE FROM sessions WHERE id = ?", params: [id] },
    ]);
    return json(200, { ok: true });
  }

  if (path === "/api/sample-data" && method === "GET") return json(200, await sampleStatus(store, user.id));
  if (path === "/api/sample-data" && method === "POST") {
    const body = asRecord(await readJson(request));
    const action = body?.action;
    if (action === "clear") {
      await clearSample(store, user.id);
      return json(200, { ...(await sampleStatus(store, user.id)), action: "clear" });
    }
    if (action !== "load") return json(400, { error: "Use action load or clear." });
    await clearSample(store, user.id);
    await storeDataset(store, user.id, generateDataset(new Date()));
    return json(200, { ...(await sampleStatus(store, user.id)), action: "load" });
  }

  if (path === "/api/trends" && method === "GET") return trends(store, user.id, url);
  if (path === "/api/health/summary" && method === "GET") return json(200, await healthSummary(store, user.id));
  if (path === "/api/health/samples" && method === "POST") return receiveSamples(request, store, user.id);

  return json(404, { error: "Not found." });
}

async function ingest(request: Request, store: Store): Promise<Response> {
  const token = ingestToken(request);
  if (!token) return json(401, { error: "Missing ingest token." });
  rejectLarge(request, 20 * 1024 * 1024, "That ingest body is too large.");
  const user = await store.get<UserRow>("SELECT * FROM users WHERE ingest_token = ?", [token]);
  if (!user || !(await safeEqual(user.ingest_token, token))) return json(401, { error: "That ingest token is not valid." });
  const body = await readJson(request);
  const record = asRecord(body);
  const range = readRange(record?.from, record?.to);
  if ("error" in range) return json(400, { error: range.error });
  const { samples, skipped } = samplesFromJson(body, range);
  const limited = samples.slice(0, MAX_IMPORT);
  const stored = await storeParsedSamples(store, user.id, limited, 0);
  return json(200, {
    stored: stored.inserted,
    duplicates: stored.duplicates,
    skipped,
    truncated: samples.length > MAX_IMPORT,
    read: countTypes(limited),
  });
}

async function receiveSamples(request: Request, store: Store, userId: string): Promise<Response> {
  rejectLarge(request, 1_500_000, "Send at most 1000 samples per request.");
  const body = await readJson(request);
  const record = asRecord(body);
  const range = readRange(record?.from, record?.to);
  if ("error" in range) return json(400, { error: range.error });
  const { samples, skipped } = samplesFromJson(body, range);
  if (samples.length > MAX_SAMPLES_PER_REQUEST) {
    return json(400, { error: `Send at most ${MAX_SAMPLES_PER_REQUEST} samples per request.` });
  }
  const stored = await storeParsedSamples(store, userId, samples, 0);
  return json(200, {
    stored: stored.inserted,
    duplicates: stored.duplicates,
    skipped,
    truncated: false,
    read: countTypes(samples),
  });
}

async function listSessions(store: Store, userId: string): Promise<Response> {
  const rows = await store.all<SessionRow>(
    `SELECT s.*, EXISTS(
       SELECT 1 FROM health_samples h
       WHERE h.user_id = s.user_id AND h.type = 'heart_rate'
         AND h.ts >= s.started_at
         AND h.ts <= COALESCE(s.ended_at, s.started_at)
     ) AS has_hr
     FROM sessions s
     WHERE s.user_id = ?
     ORDER BY s.started_at DESC
     LIMIT 300`,
    [userId],
  );
  const ids = rows.map((row) => row.id);
  const blocks = ids.length ? await blocksFor(store, ids) : [];
  return json(200, {
    sessions: rows.map((row) => {
      const own = blocks.filter((block) => block.session_id === row.id);
      const holdSec = own.filter((block) => block.kind === "hold").reduce((sum, block) => sum + span(block), 0);
      return {
        ...publicSession(row),
        hasHeartRate: Boolean(row.has_hr),
        holdSec,
        rounds: new Set(own.map((block) => block.round_index)).size,
      };
    }),
  });
}

async function trends(store: Store, userId: string, url: URL): Promise<Response> {
  const days = Math.min(180, Math.max(14, Number(url.searchParams.get("days")) || 56));
  const timeZoneRaw = url.searchParams.get("timeZone") ?? "UTC";
  const timeZone = timeZoneRaw.length < 80 ? timeZoneRaw : "UTC";
  const from = new Date(Date.now() - days * 86_400_000).toISOString();
  const sessions = await store.all<SessionRow>(
    "SELECT * FROM sessions WHERE user_id = ? AND started_at >= ? AND status != 'in_progress' ORDER BY started_at ASC",
    [userId, from],
  );
  const holds = sessions.length
    ? await store.all<BlockRow>(
        `SELECT b.* FROM blocks b
         WHERE b.user_id = ? AND b.kind = 'hold' AND b.started_at >= ?`,
        [userId, from],
      )
    : [];
  const dailies = await store.all<{ type: string; value: number; ts: string; source: string; is_sample: number }>(
    `SELECT type, value, ts, source, is_sample FROM health_samples
     WHERE user_id = ? AND ts >= ? AND type IN ('resting_heart_rate', 'hrv_sdnn') AND source != ?`,
    [userId, from, SAMPLE_ROLLING],
  );
  const byDate = new Map<string, TrendDay>();
  const start = new Date();
  start.setUTCHours(0, 0, 0, 0);
  start.setUTCDate(start.getUTCDate() - (days - 1));
  for (let i = 0; i < days; i += 1) {
    const date = new Date(start.getTime() + i * 86_400_000);
    const key = localDate(date.toISOString(), timeZone);
    if (!byDate.has(key)) byDate.set(key, { date: key, sessions: 0, apneaSec: 0, holdCount: 0, rhr: null, hrv: null });
  }
  for (const session of sessions) {
    const bucket = ensureDay(byDate, localDate(session.started_at, timeZone));
    bucket.sessions += 1;
  }
  for (const hold of holds) {
    const seconds = span(hold);
    if (seconds <= 0) continue;
    const bucket = ensureDay(byDate, localDate(hold.started_at, timeZone));
    bucket.apneaSec += seconds;
    bucket.holdCount += 1;
  }
  const rhrBins = new Map<string, number[]>();
  const hrvBins = new Map<string, number[]>();
  for (const sample of dailies) {
    const key = localDate(sample.ts, timeZone);
    const bin = sample.type === "resting_heart_rate" ? rhrBins : hrvBins;
    const list = bin.get(key) ?? [];
    list.push(sample.value);
    bin.set(key, list);
  }
  for (const [key, values] of rhrBins) ensureDay(byDate, key).rhr = avg(values);
  for (const [key, values] of hrvBins) ensureDay(byDate, key).hrv = avg(values);
  const ordered = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date)).slice(-days);
  const math = computeTrends(ordered);
  const sampleSessions = sessions.some((session) => session.is_sample);
  const sampleDailies = dailies.some((sample) => sample.is_sample);
  const realSessions = sessions.some((session) => !session.is_sample);
  const realDailies = dailies.some((sample) => !sample.is_sample);
  const sampleOnly = (sampleSessions || sampleDailies) && !realSessions && !realDailies;
  const mixed = (sampleSessions || sampleDailies) && (realSessions || realDailies);
  const summary = sampleOnly
    ? `Sample data. ${math.summary}`
    : mixed
      ? `Sample data is mixed into this window. ${math.summary}`
      : math.summary;
  return json(200, {
    days: ordered,
    correlations: math.correlations,
    summary,
    sampleOnly,
    timeZone,
  });
}

function useSingleOwner(request: Request, env: ApiEnv): boolean {
  if (envFlag(env.SINGLE_USER_MODE)) return true;
  if (!envFlag(env.RENDER)) return false;
  return !IDENTITY_HEADERS.some((name) => {
    const value = request.headers.get(name);
    return typeof value === "string" && value.trim() !== "";
  });
}

function envFlag(value: string | undefined): boolean {
  const flag = value?.trim().toLowerCase();
  return flag === "1" || flag === "true" || flag === "yes";
}

function singleOwner(): VerifiedIdentity {
  return {
    verified: true,
    simulated: true,
    token: "",
    sub: "user:owner",
    kind: "person",
    userId: 0,
    email: "",
    emailVerified: false,
    name: "Owner",
    idp: { provider: "cursor", sub: "owner" },
    stage: "production",
    expiresAt: new Date(Date.now() + 86_400_000),
    claims: { app_visibility: "private", kind: "person" },
    appVisibility: "private",
  };
}

async function ensureUser(store: Store, identity: VerifiedIdentity): Promise<UserRow> {
  const id = identity.kind === "person" ? identity.sub : identity.ownerUserId ? `user:${identity.ownerUserId}` : identity.sub;
  const email = identity.email ?? "";
  const name = identity.name ?? "";
  const existing = await store.get<UserRow>("SELECT * FROM users WHERE id = ?", [id]);
  if (existing) {
    if (existing.email !== email || existing.name !== name) {
      const updatedAt = nowIso();
      await store.run("UPDATE users SET email = ?, name = ?, updated_at = ? WHERE id = ?", [email, name, updatedAt, id]);
      return { ...existing, email, name, updated_at: updatedAt };
    }
    return existing;
  }
  const created: UserRow = {
    id,
    email,
    name,
    ingest_token: randomToken(),
    created_at: nowIso(),
    updated_at: nowIso(),
  };
  try {
    await store.run(
      "INSERT INTO users (id, email, name, ingest_token, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      [created.id, created.email, created.name, created.ingest_token, created.created_at, created.updated_at],
    );
  } catch (error) {
    const again = await store.get<UserRow>("SELECT * FROM users WHERE id = ?", [id]);
    if (again) return again;
    console.error(JSON.stringify({ level: "error", message: error instanceof Error ? error.message : "account" }));
    throw new Error("Could not open your account.");
  }
  return created;
}

async function saveSession(
  store: Store,
  userId: string,
  id: string,
  session: CleanSession,
  isSample: boolean,
  mode: "insert" | "update",
) {
  await applyStatements(store, sessionStatements(userId, id, session, isSample, mode));
}

function sessionStatements(userId: string, id: string, session: CleanSession, isSample: boolean, mode: "insert" | "update"): SqlStatement[] {
  const timestamp = nowIso();
  const statements: SqlStatement[] = [];
  if (mode === "update") {
    statements.push({
      sql: `UPDATE sessions
         SET started_at = ?, ended_at = ?, status = ?, protocol_json = ?, notes = ?, rpe = ?, updated_at = ?
         WHERE id = ? AND user_id = ?`,
      params: [
        session.startedAt,
        session.endedAt,
        session.status,
        JSON.stringify(session.protocol),
        session.notes,
        session.rpe,
        timestamp,
        id,
        userId,
      ],
    });
    statements.push({ sql: "DELETE FROM urges WHERE session_id = ?", params: [id] });
    statements.push({ sql: "DELETE FROM blocks WHERE session_id = ?", params: [id] });
  } else {
    statements.push({
      sql: `INSERT INTO sessions (id, user_id, started_at, ended_at, status, protocol_json, notes, rpe, is_sample, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [
        id,
        userId,
        session.startedAt,
        session.endedAt,
        session.status,
        JSON.stringify(session.protocol),
        session.notes,
        session.rpe,
        isSample ? 1 : 0,
        timestamp,
        timestamp,
      ],
    });
  }
  for (const block of session.blocks) {
    statements.push({
      sql: `INSERT INTO blocks (id, session_id, user_id, client_id, kind, round_index, started_at, ended_at, inhale_sec, hold_top_sec, exhale_sec, hold_bottom_sec, planned_sec)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [
        crypto.randomUUID(),
        id,
        userId,
        block.clientId,
        block.kind,
        block.round,
        block.startedAt,
        block.endedAt,
        block.inhaleSec,
        block.holdTopSec,
        block.exhaleSec,
        block.holdBottomSec,
        block.plannedSec,
      ],
    });
  }
  for (const urge of session.urges) {
    statements.push({
      sql: `INSERT INTO urges (id, session_id, user_id, block_client_id, client_id, kind, at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      params: [crypto.randomUUID(), id, userId, urge.blockClientId, urge.clientId, urge.kind, urge.at],
    });
  }
  return statements;
}

async function loadDetail(store: Store, userId: string, id: string) {
  const session = await store.get<SessionRow>("SELECT * FROM sessions WHERE id = ? AND user_id = ?", [id, userId]);
  if (!session) return null;
  const blocks = await store.all<BlockRow>("SELECT * FROM blocks WHERE session_id = ? ORDER BY started_at ASC", [id]);
  const urges = await store.all<UrgeRow>("SELECT * FROM urges WHERE session_id = ? ORDER BY at ASC", [id]);
  const end = session.ended_at ?? nowIso();
  const startBuffer = new Date(Date.parse(session.started_at) - 2000).toISOString();
  const endBuffer = new Date(Date.parse(end) + 2000).toISOString();
  const heart = await store.all<{ ts: string; value: number }>(
    `SELECT ts, value FROM health_samples
     WHERE user_id = ? AND type = 'heart_rate' AND ts >= ? AND ts <= ?
     ORDER BY ts ASC LIMIT 20000`,
    [userId, startBuffer, endBuffer],
  );
  const hrv = await store.all<{ ts: string; value: number }>(
    `SELECT ts, value FROM health_samples
     WHERE user_id = ? AND type = 'hrv_sdnn' AND ts >= ? AND ts <= ?
     ORDER BY ts ASC LIMIT 20000`,
    [userId, startBuffer, endBuffer],
  );
  const metricBlocks: MetricBlock[] = blocks.map((block) => ({
    kind: block.kind === "hold" ? "hold" : "breathe",
    round: block.round_index,
    startedAt: block.started_at,
    endedAt: block.ended_at,
  }));
  const metrics = computeSessionMetrics(
    metricBlocks,
    urges.map((urge) => ({ kind: urge.kind === "strong" ? "strong" : "first", at: urge.at })),
    heart,
    hrv,
  );
  return {
    ...publicSession(session),
    blocks: blocks.map(publicBlock),
    urges: urges.map((urge) => ({
      id: urge.id,
      clientId: urge.client_id,
      blockClientId: urge.block_client_id,
      kind: urge.kind,
      at: urge.at,
    })),
    heartRate: downsample(heart, 900),
    hrv: downsample(hrv, 900),
    metrics,
  };
}

function publicSession(row: SessionRow) {
  let protocol: Protocol | null = null;
  try {
    protocol = JSON.parse(row.protocol_json) as Protocol;
  } catch {
    protocol = null;
  }
  return {
    id: row.id,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    status: row.status,
    notes: row.notes,
    rpe: row.rpe,
    isSample: Boolean(row.is_sample),
    protocol,
  };
}

function publicBlock(block: BlockRow) {
  return {
    id: block.id,
    clientId: block.client_id,
    kind: block.kind,
    round: block.round_index,
    startedAt: block.started_at,
    endedAt: block.ended_at,
    inhaleSec: block.inhale_sec,
    holdTopSec: block.hold_top_sec,
    exhaleSec: block.exhale_sec,
    holdBottomSec: block.hold_bottom_sec,
    plannedSec: block.planned_sec,
  };
}

async function blocksFor(store: Store, ids: string[]) {
  const rows: BlockRow[] = [];
  for (let i = 0; i < ids.length; i += 50) {
    const slice = ids.slice(i, i + 50);
    const marks = slice.map(() => "?").join(", ");
    const part = await store.all<BlockRow>(`SELECT * FROM blocks WHERE session_id IN (${marks})`, slice);
    rows.push(...part);
  }
  return rows;
}

async function clearSample(store: Store, userId: string) {
  const sessions = await store.all<{ id: string }>("SELECT id FROM sessions WHERE user_id = ? AND is_sample = 1", [userId]);
  const statements: SqlStatement[] = [];
  for (const session of sessions) {
    statements.push({ sql: "DELETE FROM urges WHERE session_id = ?", params: [session.id] });
    statements.push({ sql: "DELETE FROM blocks WHERE session_id = ?", params: [session.id] });
  }
  statements.push({ sql: "DELETE FROM sessions WHERE user_id = ? AND is_sample = 1", params: [userId] });
  statements.push({ sql: "DELETE FROM health_samples WHERE user_id = ? AND is_sample = 1", params: [userId] });
  await applyStatements(store, statements);
}

async function storeDataset(store: Store, userId: string, dataset: ReturnType<typeof generateDataset>) {
  const statements: SqlStatement[] = [];
  for (const session of dataset.sessions) {
    statements.push(
      ...sessionStatements(
        userId,
        crypto.randomUUID(),
        {
          startedAt: session.startedAt,
          endedAt: session.endedAt,
          status: "completed",
          protocol: session.protocol,
          notes: session.notes,
          rpe: session.rpe,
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
        },
        true,
        "insert",
      ),
    );
  }
  await applyStatements(store, statements);
  const points: ParsedSample[] = [];
  for (const session of dataset.sessions) {
    for (const point of session.heartRate) points.push({ type: "heart_rate", value: point.value, ts: point.ts, source: SAMPLE_SESSION_HR });
    for (const point of session.hrv) points.push({ type: "hrv_sdnn", value: point.value, ts: point.ts, source: SAMPLE_ROLLING });
  }
  for (const day of dataset.daily) {
    points.push({ type: "resting_heart_rate", value: day.rhr, ts: day.ts, source: SAMPLE_DAILY });
    points.push({ type: "hrv_sdnn", value: day.hrv, ts: day.ts, source: SAMPLE_DAILY });
  }
  await storeParsedSamples(store, userId, points, 1);
}

async function sampleStatus(store: Store, userId: string) {
  const sessions = await store.get<{ n: number }>("SELECT COUNT(*) AS n FROM sessions WHERE user_id = ? AND is_sample = 1", [userId]);
  const samples = await store.get<{ n: number }>("SELECT COUNT(*) AS n FROM health_samples WHERE user_id = ? AND is_sample = 1", [userId]);
  return { sessions: Number(sessions?.n ?? 0), samples: Number(samples?.n ?? 0), loaded: Number(sessions?.n ?? 0) > 0 };
}

async function healthSummary(store: Store, userId: string) {
  const rows = await store.all<{ type: string; n: number; first: string | null; last: string | null }>(
    `SELECT type, COUNT(*) AS n, MIN(ts) AS first, MAX(ts) AS last
     FROM health_samples WHERE user_id = ? GROUP BY type`,
    [userId],
  );
  return {
    types: rows.map((row) => ({ type: row.type, count: Number(row.n), first: row.first, last: row.last })),
  };
}

function sampleWrites(userId: string, samples: ParsedSample[], isSample: number, sourceFor?: (sample: ParsedSample) => string): SqlStatement[] {
  const writes: SqlStatement[] = [];
  for (let i = 0; i < samples.length; i += ROWS_PER_INSERT) {
    const slice = samples.slice(i, i + ROWS_PER_INSERT);
    const params: unknown[] = [];
    for (const sample of slice) {
      params.push(
        crypto.randomUUID(),
        userId,
        sample.type,
        sample.value,
        sample.ts,
        sourceFor ? sourceFor(sample) : sample.source || "import",
        isSample,
      );
    }
    const tuples = slice.map(() => "(?, ?, ?, ?, ?, ?, ?)").join(", ");
    writes.push({
      sql: `INSERT INTO health_samples (id, user_id, type, value, ts, source, is_sample) VALUES ${tuples} ON CONFLICT (user_id, type, ts, source) DO NOTHING`,
      params,
    });
  }
  return writes;
}

async function applyStatements(store: Store, statements: SqlStatement[]) {
  for (let i = 0; i < statements.length; i += STATEMENTS_PER_BATCH) {
    await store.batch(statements.slice(i, i + STATEMENTS_PER_BATCH));
  }
}

async function applyWrites(store: Store, statements: SqlStatement[]): Promise<number> {
  let inserted = 0;
  for (let i = 0; i < statements.length; i += STATEMENTS_PER_BATCH) {
    const slice = statements.slice(i, i + STATEMENTS_PER_BATCH);
    const counts = await store.batch(slice);
    inserted += counts.reduce((sum, count) => sum + count, 0);
  }
  return inserted;
}

function cleanSession(body: unknown): CleanSession | { error: string } {
  if (!body || typeof body !== "object") return { error: "Session body is missing." };
  const raw = body as Record<string, unknown>;
  const parsed = parseProtocol(raw.protocol);
  if (!parsed.ok) return { error: parsed.error };
  const startedAt = iso(raw.startedAt);
  if (!startedAt) return { error: "Session start needs an ISO timestamp." };
  const status = raw.status === "in_progress" || raw.status === "stopped" || raw.status === "completed" ? raw.status : null;
  if (!status) return { error: "Status must be in_progress, completed, or stopped." };
  let endedAt = raw.endedAt == null || raw.endedAt === "" ? null : iso(raw.endedAt);
  if (raw.endedAt && !endedAt) return { error: "Session end needs an ISO timestamp." };
  if (status !== "in_progress" && !endedAt) endedAt = nowIso();
  if (endedAt && Date.parse(endedAt) + 60_000 < Date.parse(startedAt)) return { error: "Session end is before it started." };
  if (endedAt && Date.parse(endedAt) - Date.parse(startedAt) > 6 * 3600 * 1000) {
    return { error: "Sessions are limited to 6 hours." };
  }
  const notes = typeof raw.notes === "string" ? raw.notes.slice(0, 4000) : "";
  const rpe = raw.rpe == null || raw.rpe === "" ? null : Number(raw.rpe);
  if (rpe !== null && (!Number.isInteger(rpe) || rpe < 1 || rpe > 10)) return { error: "RPE is a whole number from 1 to 10." };
  if (!Array.isArray(raw.blocks) || raw.blocks.length > 2000) return { error: "A session needs its blocks, up to 2000." };
  if (raw.urges !== undefined && !Array.isArray(raw.urges)) return { error: "Urges need to be a list." };
  const urgesRaw = Array.isArray(raw.urges) ? raw.urges : [];
  if (urgesRaw.length > 200) return { error: "Too many urge marks." };
  const blocks: CleanBlock[] = [];
  for (const item of raw.blocks) {
    const block = cleanBlock(item);
    if ("error" in block) return block;
    blocks.push(block);
  }
  const urges: CleanUrge[] = [];
  for (const item of urgesRaw) {
    const urge = cleanUrge(item);
    if ("error" in urge) return urge;
    urges.push(urge);
  }
  return { startedAt, endedAt, status, protocol: parsed.protocol, notes, rpe, blocks, urges };
}

function cleanBlock(item: unknown): CleanBlock | { error: string } {
  if (!item || typeof item !== "object") return { error: "A block is malformed." };
  const raw = item as Record<string, unknown>;
  const kind = raw.kind === "hold" || raw.kind === "breathe" ? raw.kind : null;
  if (!kind) return { error: "Each block is breathe or hold." };
  const round = Number(raw.round);
  if (!Number.isInteger(round) || round < 1 || round > 30) return { error: "Block round is out of range." };
  const startedAt = iso(raw.startedAt);
  if (!startedAt) return { error: "Each block needs a start time." };
  const endedAt = raw.endedAt == null || raw.endedAt === "" ? null : iso(raw.endedAt);
  if (raw.endedAt && !endedAt) return { error: "A block end time is not a timestamp." };
  if (endedAt && Date.parse(endedAt) + 1000 < Date.parse(startedAt)) return { error: "A block ends before it starts." };
  const num = (value: unknown, fallback = 0) => {
    const n = Number(value ?? fallback);
    return Number.isFinite(n) ? n : fallback;
  };
  return {
    clientId: typeof raw.clientId === "string" && raw.clientId.length < 80 ? raw.clientId : crypto.randomUUID(),
    kind,
    round,
    startedAt,
    endedAt,
    inhaleSec: num(raw.inhaleSec),
    holdTopSec: num(raw.holdTopSec),
    exhaleSec: num(raw.exhaleSec),
    holdBottomSec: num(raw.holdBottomSec),
    plannedSec: raw.plannedSec == null ? null : num(raw.plannedSec),
  };
}

function cleanUrge(item: unknown): CleanUrge | { error: string } {
  if (!item || typeof item !== "object") return { error: "An urge mark is malformed." };
  const raw = item as Record<string, unknown>;
  const kind = raw.kind === "first" || raw.kind === "strong" ? raw.kind : null;
  if (!kind) return { error: "Urge kind is first or strong." };
  const at = iso(raw.at);
  if (!at) return { error: "Each urge needs a timestamp." };
  const blockClientId = typeof raw.blockClientId === "string" ? raw.blockClientId.slice(0, 80) : "";
  return {
    clientId: typeof raw.clientId === "string" && raw.clientId.length < 80 ? raw.clientId : crypto.randomUUID(),
    blockClientId,
    kind,
    at,
  };
}

function ingestToken(request: Request): string {
  const header = request.headers.get("authorization") ?? "";
  const found = /^Bearer\s+(\S+)\s*$/i.exec(header);
  if (found) return found[1];
  return (request.headers.get("x-ingest-token") ?? "").trim();
}

async function safeEqual(stored: string, given: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [left, right] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(stored)),
    crypto.subtle.digest("SHA-256", encoder.encode(given)),
  ]);
  const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: (a: BufferSource, b: BufferSource) => boolean };
  if (typeof subtle.timingSafeEqual === "function") return subtle.timingSafeEqual(left, right);
  const a = new Uint8Array(left);
  const b = new Uint8Array(right);
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a[i] ^ b[i];
  return diff === 0;
}

function downsample(samples: MetricSample[], max: number): MetricSample[] {
  if (samples.length <= max) return samples;
  const bucket = Math.ceil(samples.length / max);
  const out: MetricSample[] = [];
  for (let i = 0; i < samples.length; i += bucket) {
    const slice = samples.slice(i, i + bucket);
    const value = slice.reduce((sum, sample) => sum + sample.value, 0) / slice.length;
    out.push({ ts: slice[Math.floor(slice.length / 2)].ts, value });
  }
  return out;
}

function span(block: BlockRow): number {
  if (!block.ended_at) return 0;
  const ms = Date.parse(block.ended_at) - Date.parse(block.started_at);
  return ms > 0 ? ms / 1000 : 0;
}

function ensureDay(map: Map<string, TrendDay>, date: string): TrendDay {
  const existing = map.get(date);
  if (existing) return existing;
  const created: TrendDay = { date, sessions: 0, apneaSec: 0, holdCount: 0, rhr: null, hrv: null };
  map.set(date, created);
  return created;
}

function avg(values: number[]): number | null {
  if (!values.length) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function iso(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString();
}

function nowIso(): string {
  return new Date().toISOString();
}

function randomToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

function match(path: string, pattern: RegExp): string | null {
  const found = pattern.exec(path);
  return found ? found[1] : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

async function readJson(request: Request): Promise<unknown> {
  const body = await request.text();
  if (!body) return {};
  try {
    return JSON.parse(body) as unknown;
  } catch {
    throw new HttpError(400, "The body was not valid JSON.");
  }
}

function rejectLarge(request: Request, limit: number, message: string) {
  const length = Number(request.headers.get("content-length") ?? 0);
  if (Number.isFinite(length) && length > limit) throw new HttpError(413, message);
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function text(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  });
}

function withSecurity(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-Frame-Options", "SAMEORIGIN");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
