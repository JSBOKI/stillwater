import { useEffect, useState } from "react";
import { api, type Me } from "../api";
import { importHealthFile } from "../import-health";
import { IMPORT_BATCH, MAX_IMPORT, readRange } from "../../shared/health";

export function Settings({ me, onToken }: { me: Me; onToken: (token: string) => void }) {
  const [token, setToken] = useState(me.ingestToken);
  const [summary, setSummary] = useState<Array<{ type: string; count: number; first: string | null; last: string | null }>>([]);
  const [sample, setSample] = useState<{ loaded: boolean; sessions: number; samples: number } | null>(null);
  const [from, setFrom] = useState(() => new Date(Date.now() - 120 * 86400000).toISOString().slice(0, 10));
  const [to, setTo] = useState(() => new Date().toISOString().slice(0, 10));
  const [file, setFile] = useState<File | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const origin = window.location.origin;
  const ingestUrl = `${origin}/api/health/ingest`;

  async function refresh() {
    const [health, sampleState] = await Promise.all([api.healthSummary(), api.sample()]);
    setSummary(health.types);
    setSample(sampleState);
  }

  useEffect(() => {
    void refresh().catch((err: Error) => setError(err.message));
  }, []);

  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setMessage("Copied.");
    } catch {
      setMessage("Select the text and copy it.");
    }
  }

  return (
    <section className="stack">
      <div>
        <p className="phase-kicker">Private</p>
        <h1>Your data stays on this sign-in</h1>
        <p className="lede">
          {me.simulated ? "This install keeps one private log for its owner. " : "You are signed in with Grok. "}
          Sessions and heart samples are stored for {me.name || "this account"} only. There is no separate password.
        </p>
      </div>
      {error ? <p className="error">{error}</p> : null}
      {message ? <p className="muted">{message}</p> : null}

      <article className="card stack">
        <h2>Sample data</h2>
        <p className="muted">
          A simulated eight-week log plus one reference 20-minute session: heart rate waves on 5/5 breathing, flat HRV and a rising plateau on each hold, faster recovery in later rounds, and a drift toward higher HRV and lower resting heart rate.
          {sample?.loaded ? ` ${sample.sessions} sample sessions are loaded.` : ""}
        </p>
        <div className="row">
          <button type="button" className="btn" data-testid="load-sample" disabled={busy} onClick={() => void run(async () => {
            await api.sampleAction("load");
            setMessage("Sample data is loaded. It is labeled everywhere it appears.");
            await refresh();
          })}>Load sample data</button>
          <button type="button" className="btn-ghost" data-testid="clear-sample" disabled={busy} onClick={() => void run(async () => {
            await api.sampleAction("clear");
            setMessage("Sample sessions and sample heart samples were removed.");
            await refresh();
          })}>Clear sample data</button>
        </div>
      </article>

      <article className="card stack">
        <h2>Apple Health export</h2>
        <ol className="steps">
          <li>On iPhone, open Health, tap your picture, then <strong>Export All Health Data</strong>.</li>
          <li>Save the zip in Files. In Safari, choose that zip, an <strong>export.xml</strong>, a CSV, or JSON.</li>
          <li>The file is read on this phone. Only heart rate, HRV, and resting heart rate in the date range are uploaded, in small batches, so a large export does not hit the server limit.</li>
        </ol>
        <div className="grid-2">
          <label className="field"><span>From (UTC date)</span><input type="date" value={from} onChange={(event) => setFrom(event.target.value)} /></label>
          <label className="field"><span>To (UTC date)</span><input type="date" value={to} onChange={(event) => setTo(event.target.value)} /></label>
        </div>
        <label className="field">
          <span>File</span>
          <input data-testid="import-file" type="file" accept=".xml,.zip,.csv,.json,application/zip,text/xml,text/csv,application/json" onChange={(event) => setFile(event.target.files?.[0] ?? null)} />
        </label>
        <button type="button" className="btn-primary" disabled={!file || busy} onClick={() => void run(() => importFile(file))}>{busy ? "Importing…" : "Import"}</button>
        {summary.length ? (
          <div className="stats">
            {summary.map((row) => (
              <div className="stat" key={row.type}><b>{row.count.toLocaleString()}</b><span>{label(row.type)}</span></div>
            ))}
          </div>
        ) : <p className="muted">No heart samples stored yet.</p>}
      </article>

      <article className="card stack">
        <h2>iPhone shortcut</h2>
        <p className="muted">The webhook does not use the Grok sign-in screen. It uses this token, so a Shortcut can post from your phone.</p>
        <label className="field">
          <span>Ingest token</span>
          <input data-testid="ingest-token" readOnly value={token} onFocus={(event) => event.currentTarget.select()} />
        </label>
        <div className="row">
          <button type="button" className="btn" onClick={() => void copy(token)}>Copy token</button>
          <button type="button" className="btn" onClick={() => void copy(ingestUrl)}>Copy URL</button>
          <button type="button" className="btn-danger" onClick={() => void run(async () => {
            const next = await api.rotateToken();
            setToken(next.ingestToken);
            onToken(next.ingestToken);
            setMessage("New token saved. Update the Shortcut. The old token no longer works.");
          })}>Rotate token</button>
        </div>
        <p className="token">{ingestUrl}</p>
        <ol className="steps">
          <li>Open Shortcuts and create <strong>Sync Stillwater</strong>.</li>
          <li>Add <strong>Find Health Samples</strong> for Heart Rate, Heart Rate Variability (SDNN), and Resting Heart Rate, from the start of yesterday.</li>
          <li>Add <strong>Get Contents of URL</strong>. Method POST. URL is the address above.</li>
          <li>Header <strong>Authorization</strong> with value <strong>Bearer</strong> and the token, or header <strong>X-Ingest-Token</strong>.</li>
          <li>Request body JSON, either the simple list or a Health Auto Export payload.</li>
        </ol>
        <pre className="token">{`{
  "samples": [
    { "type": "heart_rate", "value": 72, "timestamp": "2026-12-19T15:30:00Z", "source": "Apple Watch" },
    { "type": "hrv_sdnn", "value": 48, "timestamp": "2026-12-19T13:00:00Z" },
    { "type": "resting_heart_rate", "value": 58, "timestamp": "2026-12-19T13:00:00Z" }
  ]
}`}</pre>
        <p className="muted">Health Auto Export can post its metrics JSON to the same URL. Heart Rate, Heart Rate Variability, and Resting Heart Rate are kept. Other metrics are ignored. Run the Shortcut from the share sheet or an automation.</p>
      </article>
    </section>
  );

  async function importFile(chosen: File | null) {
    if (!chosen) return;
    const range = readRange(from, to);
    if ("error" in range) throw new Error(range.error);
    let stored = 0;
    let duplicates = 0;
    let truncated = false;
    const read = { heart_rate: 0, hrv_sdnn: 0, resting_heart_rate: 0 };
    await importHealthFile(
      chosen,
      chosen.name,
      range,
      async (batch) => {
        if (truncated) return;
        const room = MAX_IMPORT - stored - duplicates;
        const slice = room < batch.length ? batch.slice(0, Math.max(0, room)) : batch;
        if (slice.length < batch.length) truncated = true;
        if (!slice.length) return;
        for (let i = 0; i < slice.length; i += IMPORT_BATCH) {
          const part = slice.slice(i, i + IMPORT_BATCH);
          const result = await api.importSamples(part, from, to);
          stored += result.stored;
          duplicates += result.duplicates;
          for (const sample of part) read[sample.type] += 1;
          setMessage(`Stored ${stored.toLocaleString()} samples so far…`);
        }
      },
      () => truncated,
      (progress) => {
        const mb = (progress.bytesRead / (1024 * 1024)).toFixed(1);
        setMessage(`Reading ${progress.file} (${mb} MB). Kept ${progress.kept.toLocaleString()} heart samples.`);
      },
    );
    setMessage(
      `Stored ${stored.toLocaleString()} samples (${read.heart_rate.toLocaleString()} heart rate, ${read.hrv_sdnn.toLocaleString()} HRV, ${read.resting_heart_rate.toLocaleString()} resting HR). ${duplicates.toLocaleString()} duplicates skipped.${truncated ? " The import stopped at the safety cap." : ""}`,
    );
    await refresh();
  }

  async function run(task: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await task();
    } catch (err) {
      setError(err instanceof Error ? err.message : "That did not work.");
    } finally {
      setBusy(false);
    }
  }
}

function label(type: string): string {
  if (type === "heart_rate") return "Heart rate samples";
  if (type === "hrv_sdnn") return "HRV SDNN samples";
  if (type === "resting_heart_rate") return "Resting heart rate";
  return type;
}
