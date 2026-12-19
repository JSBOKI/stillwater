import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express, { type NextFunction, type Request, type Response } from "express";
import multer from "multer";
import { IdentityError, requireIdentity, type VerifiedIdentity } from "./cursor/identity.js";
import { all, get, initDb, run, transaction } from "./db.js";
import { computeSessionMetrics, computeTrends, localDate, type MetricBlock, type MetricSample, type TrendDay } from "../shared/metrics.js";
import { parseProtocol, type Protocol } from "../shared/protocol.js";
import { generateDataset } from "../shared/sample.js";
import { parseHealthFile, samplesFromJson, type DateRange, type ParsedSample, type SampleType } from "./parse-health.js";

const MAX_IMPORT = 250_000;
const SAMPLE_ROLLING = "sample-rolling";
const SAMPLE_DAILY = "sample-daily";
const SAMPLE_SESSION_HR = "sample-session";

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

const upload = multer({
  storage: multer.diskStorage({
    destination: os.tmpdir(),
    filename: (_req, file, cb) => {
      const safe = file.originalname.replace(/[^\w.]+/g, "_").slice(0, 80);
      cb(null, `stillwater-${Date.now()}-${crypto.randomBytes(4).toString("hex")}-${safe}`);
    },
  }),
  limits: { fileSize: 1536 * 1024 * 1024 },
});

export async function createApp() {
  await initDb();
  const app = express();
  app.disable("x-powered-by");
  app.get("/healthz", (_req, res) => {
    res.status(200).type("text/plain").send("ok");
  });
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "SAMEORIGIN");
    next();
  });

  const api = express.Router();
  api.use(express.json({ limit: "20mb" }));
  api.use((_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });

  api.get("/ready", (_req, res) => {
    res.json({ ok: true });
  });

  api.get("/health", (_req, res) => {
    res.status(200).json({ ok: true });
  });

  api.get("/me", requireUser, async (_req, res) => {
    const user = currentUser(res);
    const identity = res.locals.identity as VerifiedIdentity;
    res.json({
      id: user.id,
      email: user.email,
      name: user.name,
      simulated: identity.simulated,
      visibility: identity.appVisibility,
      ingestToken: user.ingest_token,
    });
  });

  api.post("/me/ingest-token", requireUser, async (_req, res) => {
    const user = currentUser(res);
    const ingestToken = crypto.randomBytes(32).toString("hex");
    await run("UPDATE users SET ingest_token = ?, updated_at = ? WHERE id = ?", [ingestToken, nowIso(), user.id]);
    res.json({ ingestToken });
  });

  api.get("/presets", requireUser, async (_req, res) => {
    const user = currentUser(res);
    const rows = await all<{ id: string; name: string; protocol_json: string; created_at: string }>(
      "SELECT id, name, protocol_json, created_at FROM presets WHERE user_id = ? ORDER BY created_at DESC",
      [user.id],
    );
    res.json({
      presets: rows.map((row) => ({
        id: row.id,
        name: row.name,
        createdAt: row.created_at,
        protocol: JSON.parse(row.protocol_json) as Protocol,
      })),
    });
  });

  api.post("/presets", requireUser, async (req, res) => {
    const parsed = parseProtocol(req.body?.protocol ?? req.body);
    if (!parsed.ok) return res.status(400).json({ error: parsed.error });
    const user = currentUser(res);
    const id = crypto.randomUUID();
    await run("INSERT INTO presets (id, user_id, name, protocol_json, created_at) VALUES (?, ?, ?, ?, ?)", [
      id,
      user.id,
      parsed.protocol.name,
      JSON.stringify(parsed.protocol),
      nowIso(),
    ]);
    res.status(201).json({ id, protocol: parsed.protocol });
  });

  api.delete("/presets/:id", requireUser, async (req, res) => {
    const user = currentUser(res);
    const changes = await run("DELETE FROM presets WHERE id = ? AND user_id = ?", [req.params.id, user.id]);
    if (!changes) return res.status(404).json({ error: "That preset is not on this account." });
    res.json({ ok: true });
  });

  api.get("/sessions", requireUser, async (_req, res) => {
    const user = currentUser(res);
    const rows = await all<SessionRow>(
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
      [user.id],
    );
    const ids = rows.map((row) => row.id);
    const blocks = ids.length ? await blocksFor(ids) : [];
    res.json({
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
  });

  api.post("/sessions", requireUser, async (req, res) => {
    const parsed = cleanSession(req.body);
    if ("error" in parsed) return res.status(400).json({ error: parsed.error });
    const user = currentUser(res);
    const id = crypto.randomUUID();
    await saveSession(user.id, id, parsed, false);
    res.status(201).json({ id });
  });

  api.get("/sessions/:id", requireUser, async (req, res) => {
    const user = currentUser(res);
    const detail = await loadDetail(user.id, req.params.id);
    if (!detail) return res.status(404).json({ error: "That session is not on this account." });
    res.json(detail);
  });

  api.put("/sessions/:id", requireUser, async (req, res) => {
    const parsed = cleanSession(req.body);
    if ("error" in parsed) return res.status(400).json({ error: parsed.error });
    const user = currentUser(res);
    const existing = await get<{ id: string; is_sample: number }>("SELECT id, is_sample FROM sessions WHERE id = ? AND user_id = ?", [
      req.params.id,
      user.id,
    ]);
    if (!existing) return res.status(404).json({ error: "That session is not on this account." });
    if (existing.is_sample) return res.status(400).json({ error: "Sample sessions stay as they were generated. Clear sample data to remove them." });
    await saveSession(user.id, req.params.id, parsed, false);
    res.json({ id: req.params.id });
  });

  api.delete("/sessions/:id", requireUser, async (req, res) => {
    const user = currentUser(res);
    const existing = await get<{ id: string }>("SELECT id FROM sessions WHERE id = ? AND user_id = ?", [req.params.id, user.id]);
    if (!existing) return res.status(404).json({ error: "That session is not on this account." });
    await deleteSession(req.params.id);
    res.json({ ok: true });
  });

  api.get("/sample-data", requireUser, async (_req, res) => {
    const user = currentUser(res);
    res.json(await sampleStatus(user.id));
  });

  api.post("/sample-data", requireUser, async (req, res) => {
    const user = currentUser(res);
    const action = req.body?.action;
    if (action === "clear") {
      await clearSample(user.id);
      return res.json({ ...(await sampleStatus(user.id)), action: "clear" });
    }
    if (action !== "load") return res.status(400).json({ error: "Use action load or clear." });
    await clearSample(user.id);
    await storeDataset(user.id, generateDataset(new Date()));
    res.json({ ...(await sampleStatus(user.id)), action: "load" });
  });

  api.get("/trends", requireUser, async (req, res) => {
    const user = currentUser(res);
    const days = Math.min(180, Math.max(14, Number(req.query.days) || 56));
    const timeZone = typeof req.query.timeZone === "string" && req.query.timeZone.length < 80 ? req.query.timeZone : "UTC";
    const from = new Date(Date.now() - days * 86_400_000).toISOString();
    const sessions = await all<SessionRow>(
      "SELECT * FROM sessions WHERE user_id = ? AND started_at >= ? AND status != 'in_progress' ORDER BY started_at ASC",
      [user.id, from],
    );
    const holds = sessions.length
      ? await all<BlockRow>(
          `SELECT b.* FROM blocks b
           WHERE b.user_id = ? AND b.kind = 'hold' AND b.started_at >= ?`,
          [user.id, from],
        )
      : [];
    const dailies = await all<{ type: string; value: number; ts: string; source: string; is_sample: number }>(
      `SELECT type, value, ts, source, is_sample FROM health_samples
       WHERE user_id = ? AND ts >= ? AND type IN ('resting_heart_rate', 'hrv_sdnn') AND source != ?`,
      [user.id, from, SAMPLE_ROLLING],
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
    res.json({
      days: ordered,
      correlations: math.correlations,
      summary,
      sampleOnly,
      timeZone,
    });
  });

  api.get("/health/summary", requireUser, async (_req, res) => {
    const user = currentUser(res);
    res.json(await healthSummary(user.id));
  });

  api.post("/health/import", requireUser, (req, res) => {
    upload.single("file")(req, res, (error) => {
      if (error) {
        res.status(400).json({ error: "That file could not be uploaded. Exports up to 1.5 GB are accepted." });
        return;
      }
      void handleImport(req, res);
    });
  });

  api.post("/health/ingest", async (req, res) => {
    const token = ingestToken(req);
    if (!token) return res.status(401).json({ error: "Missing ingest token." });
    const user = await get<UserRow>("SELECT * FROM users WHERE ingest_token = ?", [token]);
    if (!user || !safeEqual(user.ingest_token, token)) return res.status(401).json({ error: "That ingest token is not valid." });
    const range = readRange(req.body?.from, req.body?.to);
    if ("error" in range) return res.status(400).json({ error: range.error });
    const { samples, skipped } = samplesFromJson(req.body, range);
    const limited = samples.slice(0, MAX_IMPORT);
    const stored = await insertSamples(user.id, limited, 0);
    res.json({
      stored: stored.inserted,
      duplicates: stored.duplicates,
      skipped,
      truncated: samples.length > MAX_IMPORT,
      read: countTypes(limited),
    });
  });

  api.use((_req, res) => {
    res.status(404).json({ error: "Not found." });
  });

  app.use("/api", api);

  if (process.env.NODE_ENV !== "production" && process.env.STILLWATER_TEST !== "1") {
    const { createServer: createVite } = await import("vite");
    const vite = await createVite({
      server: { middlewareMode: true },
      appType: "custom",
    });
    app.use(vite.middlewares);
    app.use(async (req, res, next) => {
      if (req.originalUrl.startsWith("/api")) return next();
      try {
        const template = fs.readFileSync(path.resolve("index.html"), "utf8");
        const html = await vite.transformIndexHtml(req.originalUrl, template);
        res.status(200).set({ "Content-Type": "text/html" }).end(html);
      } catch (error) {
        vite.ssrFixStacktrace(error as Error);
        next(error);
      }
    });
  } else if (process.env.STILLWATER_TEST !== "1") {
    const dist = path.resolve("dist");
    app.use(express.static(dist, { index: false, maxAge: "1h" }));
    app.use((req, res, next) => {
      if (req.originalUrl.startsWith("/api")) return next();
      res.sendFile(path.join(dist, "index.html"), (error) => {
        if (error) next(error);
      });
    });
  }

  app.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(error);
    if (error instanceof SyntaxError) return res.status(400).json({ error: "The body was not valid JSON." });
    const message = error instanceof Error ? error.message : "Something went wrong.";
    console.error(error);
    res.status(500).json({ error: message });
  });

  return app;
}

function requireUser(req: Request, res: Response, next: NextFunction) {
  void (async () => {
    try {
      const identity = useSingleOwner(req) ? singleOwner() : await requireIdentity(req, { onFailure: "throw" });
      const user = await ensureUser(identity);
      res.locals.identity = identity;
      res.locals.user = user;
      next();
    } catch (error) {
      if (error instanceof IdentityError) {
        res.status(error.status).json({
          error: "sign_in_required",
          message: "Sign in with Grok to open Stillwater.",
        });
        return;
      }
      next(error);
    }
  })();
}

const IDENTITY_HEADERS = ["x-cursor-identity-v2", "x-cursor-identity"];

function envFlag(name: string): boolean {
  const value = process.env[name]?.trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes";
}

/** Render has no Grok identity proxy. A single owner is the whole account unless a signed header arrives. */
function useSingleOwner(req: Request): boolean {
  if (envFlag("SINGLE_USER_MODE")) return true;
  if (!envFlag("RENDER")) return false;
  return !IDENTITY_HEADERS.some((name) => {
    const value = req.get(name);
    return typeof value === "string" && value.trim() !== "";
  });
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

async function ensureUser(identity: VerifiedIdentity): Promise<UserRow> {
  const id = identity.kind === "person" ? identity.sub : identity.ownerUserId ? `user:${identity.ownerUserId}` : identity.sub;
  const email = identity.email ?? "";
  const name = identity.name ?? "";
  const existing = await get<UserRow>("SELECT * FROM users WHERE id = ?", [id]);
  if (existing) {
    if (existing.email !== email || existing.name !== name) {
      const updatedAt = nowIso();
      await run("UPDATE users SET email = ?, name = ?, updated_at = ? WHERE id = ?", [email, name, updatedAt, id]);
      return { ...existing, email, name, updated_at: updatedAt };
    }
    return existing;
  }
  const created: UserRow = {
    id,
    email,
    name,
    ingest_token: crypto.randomBytes(32).toString("hex"),
    created_at: nowIso(),
    updated_at: nowIso(),
  };
  try {
    await run(
      "INSERT INTO users (id, email, name, ingest_token, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      [created.id, created.email, created.name, created.ingest_token, created.created_at, created.updated_at],
    );
  } catch {
    const again = await get<UserRow>("SELECT * FROM users WHERE id = ?", [id]);
    if (again) return again;
    throw new Error("Could not open your account.");
  }
  return created;
}

function currentUser(res: Response): UserRow {
  return res.locals.user as UserRow;
}

async function handleImport(req: Request, res: Response) {
  const file = req.file;
  if (!file) {
    res.status(400).json({ error: "Choose an Apple Health export, zip, XML, CSV, or JSON file." });
    return;
  }
  const range = readRange(req.body?.from, req.body?.to);
  if ("error" in range) {
    fs.rmSync(file.path, { force: true });
    res.status(400).json({ error: range.error });
    return;
  }
  const user = currentUser(res);
  let truncated = false;
  let stored = 0;
  let duplicates = 0;
  const read: Record<SampleType, number> = { heart_rate: 0, hrv_sdnn: 0, resting_heart_rate: 0 };
  try {
    const parsed = await parseHealthFile(
      file.path,
      file.originalname,
      range,
      async (batch) => {
        if (truncated) return;
        const room = MAX_IMPORT - stored - duplicates;
        const slice = room < batch.length ? batch.slice(0, Math.max(0, room)) : batch;
        if (slice.length < batch.length) truncated = true;
        if (!slice.length) return;
        const result = await insertSamples(user.id, slice, 0);
        stored += result.inserted;
        duplicates += result.duplicates;
        for (const sample of slice) read[sample.type] += 1;
      },
      () => truncated,
    );
    res.json({
      stored,
      duplicates,
      skipped: parsed.skipped,
      truncated,
      files: parsed.files,
      read,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not read that export.";
    res.status(400).json({ error: message });
  } finally {
    fs.rmSync(file.path, { force: true });
  }
}

async function insertSamples(userId: string, samples: ParsedSample[], isSample: number, sourceFor?: (sample: ParsedSample) => string) {
  let inserted = 0;
  let duplicates = 0;
  await transaction(async () => {
    for (const sample of samples) {
      const changes = await run(
        `INSERT INTO health_samples (id, user_id, type, value, ts, source, is_sample)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (user_id, type, ts, source) DO NOTHING`,
        [crypto.randomUUID(), userId, sample.type, sample.value, sample.ts, sourceFor ? sourceFor(sample) : sample.source || "import", isSample],
      );
      if (changes > 0) inserted += 1;
      else duplicates += 1;
    }
  });
  return { inserted, duplicates };
}

async function saveSession(userId: string, id: string, session: CleanSession, isSample: boolean) {
  const timestamp = nowIso();
  await transaction(async () => {
    const existing = await get("SELECT id FROM sessions WHERE id = ?", [id]);
    if (existing) {
      await run(
        `UPDATE sessions
         SET started_at = ?, ended_at = ?, status = ?, protocol_json = ?, notes = ?, rpe = ?, updated_at = ?
         WHERE id = ? AND user_id = ?`,
        [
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
      );
      await run("DELETE FROM urges WHERE session_id = ?", [id]);
      await run("DELETE FROM blocks WHERE session_id = ?", [id]);
    } else {
      await run(
        `INSERT INTO sessions (id, user_id, started_at, ended_at, status, protocol_json, notes, rpe, is_sample, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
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
      );
    }
    for (const block of session.blocks) {
      await run(
        `INSERT INTO blocks (id, session_id, user_id, client_id, kind, round_index, started_at, ended_at, inhale_sec, hold_top_sec, exhale_sec, hold_bottom_sec, planned_sec)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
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
      );
    }
    for (const urge of session.urges) {
      await run(
        `INSERT INTO urges (id, session_id, user_id, block_client_id, client_id, kind, at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [crypto.randomUUID(), id, userId, urge.blockClientId, urge.clientId, urge.kind, urge.at],
      );
    }
  });
}

async function deleteSession(id: string) {
  await transaction(async () => {
    await run("DELETE FROM urges WHERE session_id = ?", [id]);
    await run("DELETE FROM blocks WHERE session_id = ?", [id]);
    await run("DELETE FROM sessions WHERE id = ?", [id]);
  });
}

async function loadDetail(userId: string, id: string) {
  const session = await get<SessionRow>("SELECT * FROM sessions WHERE id = ? AND user_id = ?", [id, userId]);
  if (!session) return null;
  const blocks = await all<BlockRow>("SELECT * FROM blocks WHERE session_id = ? ORDER BY started_at ASC", [id]);
  const urges = await all<UrgeRow>("SELECT * FROM urges WHERE session_id = ? ORDER BY at ASC", [id]);
  const end = session.ended_at ?? nowIso();
  const startBuffer = new Date(Date.parse(session.started_at) - 2000).toISOString();
  const endBuffer = new Date(Date.parse(end) + 2000).toISOString();
  const heart = await all<{ ts: string; value: number }>(
    `SELECT ts, value FROM health_samples
     WHERE user_id = ? AND type = 'heart_rate' AND ts >= ? AND ts <= ?
     ORDER BY ts ASC LIMIT 20000`,
    [userId, startBuffer, endBuffer],
  );
  const hrv = await all<{ ts: string; value: number }>(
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

async function blocksFor(ids: string[]) {
  const marks = ids.map(() => "?").join(", ");
  return all<BlockRow>(`SELECT * FROM blocks WHERE session_id IN (${marks})`, ids);
}

async function clearSample(userId: string) {
  await transaction(async () => {
    const sessions = await all<{ id: string }>("SELECT id FROM sessions WHERE user_id = ? AND is_sample = 1", [userId]);
    for (const session of sessions) {
      await run("DELETE FROM urges WHERE session_id = ?", [session.id]);
      await run("DELETE FROM blocks WHERE session_id = ?", [session.id]);
    }
    await run("DELETE FROM sessions WHERE user_id = ? AND is_sample = 1", [userId]);
    await run("DELETE FROM health_samples WHERE user_id = ? AND is_sample = 1", [userId]);
  });
}

async function storeDataset(userId: string, dataset: ReturnType<typeof generateDataset>) {
  for (const session of dataset.sessions) {
    await saveSession(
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
    );
  }
  const points: ParsedSample[] = [];
  for (const session of dataset.sessions) {
    for (const point of session.heartRate) points.push({ type: "heart_rate", value: point.value, ts: point.ts, source: SAMPLE_SESSION_HR });
    for (const point of session.hrv) points.push({ type: "hrv_sdnn", value: point.value, ts: point.ts, source: SAMPLE_ROLLING });
  }
  for (const day of dataset.daily) {
    points.push({ type: "resting_heart_rate", value: day.rhr, ts: day.ts, source: SAMPLE_DAILY });
    points.push({ type: "hrv_sdnn", value: day.hrv, ts: day.ts, source: SAMPLE_DAILY });
  }
  for (let i = 0; i < points.length; i += 500) {
    await insertSamples(userId, points.slice(i, i + 500), 1);
  }
}

async function sampleStatus(userId: string) {
  const sessions = await get<{ n: number }>("SELECT COUNT(*) AS n FROM sessions WHERE user_id = ? AND is_sample = 1", [userId]);
  const samples = await get<{ n: number }>("SELECT COUNT(*) AS n FROM health_samples WHERE user_id = ? AND is_sample = 1", [userId]);
  return { sessions: Number(sessions?.n ?? 0), samples: Number(samples?.n ?? 0), loaded: Number(sessions?.n ?? 0) > 0 };
}

async function healthSummary(userId: string) {
  const rows = await all<{ type: string; n: number; first: string | null; last: string | null }>(
    `SELECT type, COUNT(*) AS n, MIN(ts) AS first, MAX(ts) AS last
     FROM health_samples WHERE user_id = ? GROUP BY type`,
    [userId],
  );
  return {
    types: rows.map((row) => ({ type: row.type, count: Number(row.n), first: row.first, last: row.last })),
  };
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

function readRange(fromRaw: unknown, toRaw: unknown): DateRange | { error: string } {
  const from = boundary(fromRaw, false);
  const to = boundary(toRaw, true);
  if (from === "bad" || to === "bad") return { error: "Use dates like 2026-01-01." };
  if (from && to && from > to) return { error: "The start date is after the end date." };
  return { from, to };
}

function boundary(value: unknown, end: boolean): Date | null | "bad" {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") return "bad";
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return new Date(`${value}T${end ? "23:59:59.999" : "00:00:00.000"}Z`);
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "bad" : date;
}

function ingestToken(req: Request): string {
  const header = req.get("authorization") ?? "";
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  if (match) return match[1];
  return (req.get("x-ingest-token") ?? "").trim();
}

function safeEqual(stored: string, given: string): boolean {
  const a = Buffer.from(stored);
  const b = Buffer.from(given);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function countTypes(samples: ParsedSample[]): Record<SampleType, number> {
  const read: Record<SampleType, number> = { heart_rate: 0, hrv_sdnn: 0, resting_heart_rate: 0 };
  for (const sample of samples) read[sample.type] += 1;
  return read;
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
