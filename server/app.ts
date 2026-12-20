import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express, { type NextFunction, type Request, type Response } from "express";
import multer from "multer";
import { handleApi, openAccount, storeParsedSamples, type ApiEnv } from "./api-handler.js";
import { getStore, initDb } from "./db.js";
import { parseHealthFile, type SampleType } from "./parse-health.js";
import { readRange } from "../shared/health.js";
import type { Store } from "./store.js";

const MAX_IMPORT = 250_000;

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
  const store = getStore();
  const app = express();
  app.disable("x-powered-by");
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "SAMEORIGIN");
    next();
  });

  app.use((req, res, next) => {
    if (req.method === "POST" && req.path === "/api/health/import" && isMultipart(req)) {
      const opened = openAccount(headersRequest(req), store, envFromProcess());
      void opened.then((account) => {
        if (account instanceof Response) {
          void writeWebResponse(res, account);
          return;
        }
        upload.single("file")(req, res, (error) => {
          if (error) {
            res.status(400).json({ error: "That file could not be uploaded. Exports up to 1.5 GB are accepted." });
            return;
          }
          void handleImport(req, res, store, account.user.id);
        });
      }, next);
      return;
    }
    void (async () => {
      try {
        const request = await toWebRequest(req);
        if (request === "too-large") {
          res.status(413).json({ error: "The body was too large." });
          return;
        }
        const response = await handleApi(request, store, envFromProcess());
        if (!response) {
          next();
          return;
        }
        await writeWebResponse(res, response);
      } catch (error) {
        next(error);
      }
    })();
  });

  if (process.env.NODE_ENV !== "production" && process.env.STILLWATER_TEST !== "1") {
    const { createServer: createVite } = await import("vite");
    const vite = await createVite({
      server: { middlewareMode: true },
      appType: "custom",
    });
    app.use(vite.middlewares);
    app.use(async (req, res, next) => {
      if (req.originalUrl.startsWith("/api") || req.originalUrl === "/healthz") return next();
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
      if (req.originalUrl.startsWith("/api") || req.originalUrl === "/healthz") return next();
      res.sendFile(path.join(dist, "index.html"), (error) => {
        if (error) next(error);
      });
    });
  }

  app.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(error);
    if (error instanceof SyntaxError) return res.status(400).json({ error: "The body was not valid JSON." });
    const message = error instanceof Error ? error.message : "Something went wrong.";
    console.error(JSON.stringify({ level: "error", message }));
    res.status(500).json({ error: message });
  });

  return app;
}

function envFromProcess(): ApiEnv {
  return {
    SINGLE_USER_MODE: process.env.SINGLE_USER_MODE,
    RENDER: process.env.RENDER,
  };
}

function isMultipart(req: Request): boolean {
  const type = req.headers["content-type"];
  return typeof type === "string" && type.toLowerCase().includes("multipart/form-data");
}

function headersRequest(req: Request): globalThis.Request {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (typeof value === "string") headers.set(key, value);
    else if (Array.isArray(value)) headers.set(key, value.join(", "));
  }
  const host = req.headers.host ?? "127.0.0.1";
  return new Request(`http://${host}${req.originalUrl}`, { method: "GET", headers });
}

async function toWebRequest(req: Request): Promise<globalThis.Request | "too-large"> {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (typeof value === "string") headers.set(key, value);
    else if (Array.isArray(value)) headers.set(key, value.join(", "));
  }
  headers.delete("content-length");
  headers.delete("transfer-encoding");
  const host = req.headers.host ?? "127.0.0.1";
  const url = `http://${host}${req.originalUrl}`;
  if (req.method === "GET" || req.method === "HEAD") return new Request(url, { method: req.method, headers });
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > 20 * 1024 * 1024) return "too-large";
    chunks.push(buf);
  }
  const body = Buffer.concat(chunks);
  if (!body.length) return new Request(url, { method: req.method, headers });
  return new Request(url, { method: req.method, headers, body });
}

async function writeWebResponse(res: Response, response: globalThis.Response) {
  res.status(response.status);
  response.headers.forEach((value, key) => {
    if (key.toLowerCase() === "transfer-encoding") return;
    res.setHeader(key, value);
  });
  const bytes = Buffer.from(await response.arrayBuffer());
  res.end(bytes);
}

async function handleImport(req: Request, res: Response, store: Store, userId: string) {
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
        const result = await storeParsedSamples(store, userId, slice, 0);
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
