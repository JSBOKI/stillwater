# Stillwater

A private breathwork and apnea practice log. It times a session, stores every breath block, hold, and urge, and lays Apple Health heart rate, HRV (SDNN), and resting heart rate over the same minutes.

The default protocol is Brian Mackenzie’s 20-minute session: five rounds of two minutes of 5-second inhale / 5-second exhale, then a two-minute breath hold. During the 5/5 blocks, heart rate stays in a low wave and HRV stays high. During a hold, heart rate rises to a plateau and HRV drops flat. Later rounds usually recover into the wave faster, and the last plateau sits lower. Across weeks of practice, the log compares session frequency and apnea time with daily resting heart rate and daily HRV.

Holds do not need to be a maximum. Mark the first urge and the first strong urge, end whenever you want, and start easy. Stop if you feel unwell.

## Run

```bash
npm install
npm test
npm run dev
```

Local development uses the Node server. It listens on `0.0.0.0` and `PORT` (8787 when unset). `npm run build` applies database migrations when `DATABASE_URL` is set, then builds the client. `npm start` serves that build. Node 22 is required (`node:sqlite`).

`npm run dev:worker` runs the same API on the Cloudflare Workers runtime against a local D1 database. Apply the schema once with `npx wrangler d1 migrations apply stillwater --local` before the first local Worker session.

Sessions and samples persist in SQLite at `data/stillwater.sqlite` for the Node server. Set `SQLITE_PATH` (or `DB_PATH`) to move the file; the parent directory is created if it is missing. When `DATABASE_URL` is set, the same schema is applied to Postgres. A Render external URL (`*.render.com`) uses TLS. An internal Render hostname stays on the private network without TLS. `PGSSLMODE=disable` turns TLS off.

Production persistence is Cloudflare D1. The schema lives in `migrations/0001_init.sql`.

`GET /healthz` returns `200` and the text `ok`. `GET /api/health` returns the same check as JSON. Neither touches the database.

## Sign-in

There is no password screen.

On Render, set `SINGLE_USER_MODE=true`. Render also sets `RENDER=true`. Either one, with no `x-cursor-identity` or `x-cursor-identity-v2` header, opens the app as the single owner (`user:owner`) instead of returning 401. A signed Grok header is still verified when `SINGLE_USER_MODE` is off. Locally, with `CURSOR_APP_ID` and `VERCEL` unset, a request with no header is the simulated viewer in `server/cursor/identity.dev.ts`. Leave `server/cursor/identity.ts` as shipped.

`POST /api/health/ingest` does not use that sign-in. It checks the ingest token from Settings, so an iPhone Shortcut can post without opening the app. Send `Authorization: Bearer <token>` or `X-Ingest-Token`. Rotating the token in Settings invalidates the previous one.

## Cloudflare Workers

The live app is a Worker plus Workers Static Assets and a D1 database named `stillwater`. `wrangler.jsonc` serves `dist` with SPA fallback and sends `/api/*` and `/healthz` to the Worker first. `vars.SINGLE_USER_MODE` is `"true"`, so the `*.workers.dev` URL opens on iPhone Safari without a 401. `POST /api/health/ingest` still checks the ingest token stored in D1.

`database_id` in `wrangler.jsonc` is a placeholder (`00000000-0000-0000-0000-000000000000`). Replace it with the id printed by `d1 create` before the first remote deploy. The Worker bundle does not use Node-only modules (`fs`, `node:sqlite`, `pg`, `multer`).

```bash
npx wrangler d1 create stillwater
# Paste the printed database_id over the placeholder in wrangler.jsonc.
npx wrangler d1 migrations apply stillwater --remote
npm run build
npx wrangler deploy
```

`migrations apply` defaults to the local database. `--remote` applies `migrations/0001_init.sql` to the production D1 database. Local checks use `--local` instead.

Apple Health `export.xml`, zip, CSV, and JSON files are parsed in the browser. The page streams the file, keeps heart rate, HRV SDNN, and resting heart rate inside the chosen dates, and posts those samples to `POST /api/health/samples` in batches of a few hundred. A multi-hundred-megabyte export never has to fit in one Worker request.

## Render

Web service, Node 22.

| Setting | Value |
| --- | --- |
| Build command | `npm install --include=dev && npm run build` |
| Start command | `npm start` |
| Health check path | `/healthz` |

`npm start` runs `NODE_ENV=production tsx server/index.ts` and binds `0.0.0.0:$PORT`. `tsx` is a runtime dependency so a production install can still start the server. The build command reinstalls dev dependencies because Vite is only needed to compile the client.

Recommended environment variables:

- `SINGLE_USER_MODE=true`
- `DATABASE_URL` from a Render Postgres instance in the same region, using the internal connection string. The filesystem on a web service is ephemeral, so SQLite data disappears on the next deploy.
- `SQLITE_PATH` only when a persistent disk is mounted, for example `/var/data/stillwater.sqlite`.

`render.yaml` records the same build, start, and health check. Attach `DATABASE_URL` in the dashboard when you add Postgres.

## Practice timer

Presets:

- Mackenzie 5×(2m 5/5 + 2m Hold)
- Easy start, three rounds, open-ended holds
- CO2 table with descending recovery
- Box breathing 4-4-4-4
- 4-7-8 calm
- Button check, 20 seconds plus a 15-second hold

The builder sets rounds, inhale, top hold, exhale, bottom hold, breathing-block length, a fixed or open hold, and optional per-round breathing or hold lengths. The pacer expands on the inhale and settles on the exhale. During a hold, First Urge, Strong Urge, and End Hold Early write the real time. Sound cues start after you tap Start (Web Audio, including iOS Safari). The screen stays awake when the browser allows a wake lock. If Safari suspends the page, the clock catches up from the wall time stored on the phone.

A finished or stopped session keeps ISO timestamps for the session, each breathing block, each hold, and each urge, plus the protocol, an optional note, and an optional RPE from 1 to 10.

## Apple Health

Browsers cannot read HealthKit. Settings explains three ways in:

1. Choose an Apple Health `export.xml`, the `.zip` export, a CSV, or a JSON file. The browser reads it as a stream, keeps heart rate, HRV SDNN, and resting heart rate inside the date range, and uploads those samples in small JSON batches. The import stops at 250,000 samples. The Node server can still accept a multipart upload at `POST /api/health/import` for local tests. The Worker refuses that upload so a huge file is not parsed at the edge.
2. Post JSON to `/api/health/ingest`. A simple list and a Health Auto Export metrics payload both work. Copy the URL and token from Settings into a Shortcut. `examples/shortcut.json` and `examples/health-auto-export.json` show the two shapes. `examples/heart.csv` and `examples/export-snippet.xml` are small files you can import by hand.
3. Load sample data. It is labeled everywhere it appears, and Clear sample data removes only those rows.

Apple Health HRV is usually a few SDNN readings a day, not a continuous line. The chart draws whatever overlaps the session. Sample data adds a dense in-session HRV trace for the overlay and separate morning readings for the weekly trend, so the in-session wave does not become the daily HRV number.

## What the charts measure

On a session with overlapping samples:

- Hold plateau is the median heart rate over the last 40% of the hold.
- Recovery is the seconds after the hold until smoothed heart rate stays within 6 bpm of the breathing-block baseline (the median after the first 40 seconds of that block). The last hold has no following block, so it has no recovery time.
- HRV rebound is the mean HRV in the first 45 seconds of the next breathing block, minus the mean HRV during the hold.
- Exhale low is the 5th percentile of heart rate in the breathing block.

The weeks view uses a 7-day rolling session count, apnea minutes, and average hold, set next to that day’s resting heart rate and HRV. Pearson’s r needs at least three overlapping days before it is shown. The sentence under the chart says the series move together. It is not, by itself, evidence that the sessions caused the change.

## Checks

`npm test` covers the protocol, the timer, the reference trace, the weekly correlation, XML/CSV/JSON/zip parsing (server and browser), session save, the ingest token, sample data, the trend summary, and the Worker routes on local D1. `npm run typecheck` is `tsc --noEmit` for the Node app and `tsc -p tsconfig.worker.json` for the Worker.
