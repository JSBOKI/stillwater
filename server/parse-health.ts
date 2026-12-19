import fs from "node:fs";
import readline from "node:readline";
import type { Readable } from "node:stream";
import { SaxesParser } from "saxes";
import yauzl from "yauzl";

export type SampleType = "heart_rate" | "hrv_sdnn" | "resting_heart_rate";

export type ParsedSample = {
  type: SampleType;
  value: number;
  ts: string;
  source: string;
};

export type DateRange = { from: Date | null; to: Date | null };

export type IngestCounts = {
  heart_rate: number;
  hrv_sdnn: number;
  resting_heart_rate: number;
  skipped: number;
  duplicates: number;
  truncated: boolean;
  files: string[];
};

const RANGES: Record<SampleType, [number, number]> = {
  heart_rate: [25, 230],
  resting_heart_rate: [25, 130],
  hrv_sdnn: [1, 300],
};

export function normalizeType(raw: string): SampleType | null {
  const compact = raw.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!compact) return null;
  if (compact.includes("restingheartrate") || compact === "rhr" || compact === "restinghr") {
    return "resting_heart_rate";
  }
  if (
    compact.includes("heartratevariability") ||
    compact.includes("hrv") ||
    compact.includes("sdnn")
  ) {
    return "hrv_sdnn";
  }
  if (compact.includes("heartrate") || compact === "hr" || compact === "bpm") return "heart_rate";
  return null;
}

export function parseTimestamp(input: string): Date | null {
  const value = input.trim();
  if (!value) return null;
  const apple = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d+)?)(?:\s*([+-]\d{2})(?::?(\d{2}))?)?$/.exec(value);
  if (apple) {
    const [, day, time, hourOffset, minuteOffset] = apple;
    if (hourOffset) {
      const minutes = minuteOffset ?? "00";
      const parsed = new Date(`${day}T${time}${hourOffset}:${minutes}`);
      return Number.isNaN(parsed.getTime()) ? null : parsed;
    }
    const parsed = new Date(`${day}T${time}Z`);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export function sampleFromParts(
  typeRaw: string,
  valueRaw: unknown,
  timeRaw: string,
  sourceRaw: string,
  range: DateRange,
): { sample: ParsedSample | null; filtered: boolean } {
  const type = normalizeType(typeRaw);
  if (!type) return { sample: null, filtered: false };
  const value = typeof valueRaw === "number" ? valueRaw : Number(String(valueRaw).trim());
  if (!Number.isFinite(value)) return { sample: null, filtered: false };
  const [min, max] = RANGES[type];
  if (value < min || value > max) return { sample: null, filtered: false };
  const when = parseTimestamp(timeRaw);
  if (!when) return { sample: null, filtered: false };
  if ((range.from && when < range.from) || (range.to && when > range.to)) {
    return { sample: null, filtered: true };
  }
  const source = sourceRaw.replace(/\s+/g, " ").trim().slice(0, 160);
  return { sample: { type, value, ts: when.toISOString(), source }, filtered: false };
}

export function samplesFromJson(body: unknown, range: DateRange = { from: null, to: null }): { samples: ParsedSample[]; skipped: number } {
  const samples: ParsedSample[] = [];
  let skipped = 0;
  const push = (result: { sample: ParsedSample | null; filtered: boolean }) => {
    if (result.sample) samples.push(result.sample);
    else if (!result.filtered) skipped += 1;
  };
  collect(body, range, push);
  return { samples, skipped };
}

export async function parseHealthFile(
  filePath: string,
  originalName: string,
  range: DateRange,
  onBatch: (samples: ParsedSample[]) => Promise<void>,
  shouldStop: () => boolean,
): Promise<{ skipped: number; files: string[] }> {
  const kind = await detectKind(filePath, originalName);
  if (kind === "zip") return parseZip(filePath, range, onBatch, shouldStop);
  if (kind === "json") {
    const stat = fs.statSync(filePath);
    if (stat.size > 80 * 1024 * 1024) {
      throw new Error("That JSON file is over 80 MB. Export XML, CSV, or a zip, or narrow the date range in the shortcut.");
    }
    const body = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    const { samples, skipped } = samplesFromJson(body, range);
    for (let i = 0; i < samples.length; i += 500) {
      if (shouldStop()) return { skipped, files: [originalName] };
      await onBatch(samples.slice(i, i + 500));
    }
    return { skipped, files: [originalName] };
  }
  const stream = fs.createReadStream(filePath);
  const skipped =
    kind === "xml"
      ? await parseXmlStream(stream, range, onBatch, shouldStop)
      : await parseCsvStream(stream, range, onBatch, shouldStop);
  return { skipped, files: [originalName] };
}

async function detectKind(filePath: string, originalName: string): Promise<"zip" | "xml" | "csv" | "json"> {
  const lower = originalName.toLowerCase();
  if (lower.endsWith(".zip")) return "zip";
  if (lower.endsWith(".xml")) return "xml";
  if (lower.endsWith(".json")) return "json";
  if (lower.endsWith(".csv")) return "csv";
  const fd = fs.openSync(filePath, "r");
  const buf = Buffer.alloc(8);
  fs.readSync(fd, buf, 0, 8, 0);
  fs.closeSync(fd);
  if (buf[0] === 0x50 && buf[1] === 0x4b) return "zip";
  const text = buf.toString("utf8").trimStart();
  if (text.startsWith("<")) return "xml";
  if (text.startsWith("{") || text.startsWith("[")) return "json";
  return "csv";
}

function parseZip(
  filePath: string,
  range: DateRange,
  onBatch: (samples: ParsedSample[]) => Promise<void>,
  shouldStop: () => boolean,
): Promise<{ skipped: number; files: string[] }> {
  return new Promise((resolve, reject) => {
    yauzl.open(filePath, { lazyEntries: true }, (error, zip) => {
      if (error || !zip) {
        reject(error ?? new Error("Could not open that zip."));
        return;
      }
      let skipped = 0;
      const files: string[] = [];
      let settled = false;
      const fail = (err: unknown) => {
        if (settled) return;
        settled = true;
        zip.close();
        reject(err instanceof Error ? err : new Error("Could not read that zip."));
      };
      const finish = () => {
        if (settled) return;
        settled = true;
        zip.close();
        resolve({ skipped, files });
      };
      zip.on("error", fail);
      zip.on("end", finish);
      zip.on("entry", (entry) => {
        const name = entry.fileName;
        if (name.endsWith("/") || !/\.(xml|csv)$/i.test(name) || shouldStop()) {
          zip.readEntry();
          return;
        }
        zip.openReadStream(entry, (streamError, stream) => {
          if (streamError || !stream) {
            fail(streamError ?? new Error("Could not read a file inside the zip."));
            return;
          }
          files.push(name);
          const parser = /\.xml$/i.test(name) ? parseXmlStream : parseCsvStream;
          parser(stream, range, onBatch, shouldStop).then(
            (count) => {
              skipped += count;
              zip.readEntry();
            },
            fail,
          );
        });
      });
      zip.readEntry();
    });
  });
}

function parseXmlStream(
  stream: Readable,
  range: DateRange,
  onBatch: (samples: ParsedSample[]) => Promise<void>,
  shouldStop: () => boolean,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const parser = new SaxesParser();
    let skipped = 0;
    let batch: ParsedSample[] = [];
    let settled = false;
    let draining: Promise<void> = Promise.resolve();
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      reject(error instanceof Error ? error : new Error("Could not read that XML export."));
    };
    const pump = () => {
      if (!batch.length) return Promise.resolve();
      const copy = batch;
      batch = [];
      return onBatch(copy);
    };
    parser.on("error", fail);
    parser.on("opentag", (tag) => {
      if (!/record$/i.test(tag.name)) return;
      const attrs = tag.attributes as Record<string, string>;
      const type = attrs.type ?? "";
      if (!normalizeType(type)) return;
      const result = sampleFromParts(type, attrs.value, attrs.startDate || attrs.endDate || attrs.creationDate || "", attrs.sourceName || "", range);
      if (result.sample) batch.push(result.sample);
      else if (!result.filtered) skipped += 1;
    });
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => {
      try {
        parser.write(chunk);
      } catch (error) {
        fail(error);
        return;
      }
      if (batch.length >= 500) {
        stream.pause();
        draining = draining.then(pump).then(() => {
          if (shouldStop()) stream.destroy();
          else stream.resume();
        }, fail);
      }
    });
    stream.on("end", () => {
      try {
        parser.close();
      } catch (error) {
        fail(error);
        return;
      }
      draining.then(pump).then(() => {
        if (!settled) {
          settled = true;
          resolve(skipped);
        }
      }, fail);
    });
    stream.on("error", (error) => {
      if ((error as NodeJS.ErrnoException).code === "ERR_STREAM_PREMATURE_CLOSE") {
        draining.then(pump).then(() => {
          if (!settled) {
            settled = true;
            resolve(skipped);
          }
        }, fail);
        return;
      }
      fail(error);
    });
  });
}

function parseCsvStream(
  stream: Readable,
  range: DateRange,
  onBatch: (samples: ParsedSample[]) => Promise<void>,
  shouldStop: () => boolean,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
    let header: string[] | null = null;
    let skipped = 0;
    let batch: ParsedSample[] = [];
    let pending = "";
    let draining: Promise<void> = Promise.resolve();
    const pump = () => {
      if (!batch.length) return Promise.resolve();
      const copy = batch;
      batch = [];
      return onBatch(copy);
    };
    const take = (line: string) => {
      pending = pending ? `${pending}\n${line}` : line;
      if ((pending.match(/"/g) ?? []).length % 2 === 1) return;
      const cells = splitCsvLine(pending);
      pending = "";
      if (!header) {
        header = cells.map((cell) => cell.trim().toLowerCase().replace(/^\uFEff/, ""));
        return;
      }
      const record = Object.fromEntries(header.map((key, index) => [key, cells[index] ?? ""]));
      const type = record.type ?? record.metric ?? record.name ?? record.hkquantitytype ?? "";
      const value = record.value ?? record.qty ?? record.avg ?? record.average ?? "";
      const time = record.timestamp ?? record.startdate ?? record.date ?? record.start ?? record.time ?? "";
      const source = record.source ?? record.sourcename ?? record.source_name ?? "";
      const result = sampleFromParts(type, value, time, source, range);
      if (result.sample) batch.push(result.sample);
      else if (!result.filtered && (type || value || time)) skipped += 1;
    };
    lines.on("line", (line) => {
      take(line);
      if (batch.length >= 500) {
        lines.pause();
        draining = draining.then(pump).then(() => {
          if (shouldStop()) lines.close();
          else lines.resume();
        }, reject);
      }
    });
    lines.on("close", () => {
      if (pending) take(pending);
      draining.then(pump).then(() => resolve(skipped), reject);
    });
    lines.on("error", reject);
  });
}

function splitCsvLine(line: string): string[] {
  const cells: string[] = [];
  let current = "";
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i];
    if (quoted) {
      if (char === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i += 1;
        } else quoted = false;
      } else current += char;
    } else if (char === '"') quoted = true;
    else if (char === ",") {
      cells.push(current.trim());
      current = "";
    } else current += char;
  }
  cells.push(current.trim());
  return cells;
}

function collect(body: unknown, range: DateRange, push: (result: { sample: ParsedSample | null; filtered: boolean }) => void): void {
  if (Array.isArray(body)) {
    if (body.length && typeof body[0] === "object" && body[0] && "samples" in (body[0] as object)) {
      for (const item of body) collect(item, range, push);
      return;
    }
    for (const item of body) push(sampleFromUnknown(item, null, range));
    return;
  }
  if (!body || typeof body !== "object") return;
  const record = body as Record<string, unknown>;
  if (Array.isArray(record.samples)) {
    for (const item of record.samples) push(sampleFromUnknown(item, null, range));
    return;
  }
  if (Array.isArray(record.metrics)) {
    for (const metric of record.metrics) collectMetric(metric, range, push);
    return;
  }
  if (record.data && typeof record.data === "object") {
    collect(record.data, range, push);
    return;
  }
  if (typeof record.name === "string" && Array.isArray(record.data)) {
    collectMetric(record, range, push);
    return;
  }
  if (typeof record.metric === "string" && Array.isArray(record.data)) {
    collectMetric({ name: record.metric, data: record.data }, range, push);
    return;
  }
  let matched = false;
  for (const [key, value] of Object.entries(record)) {
    if (!normalizeType(key) || !Array.isArray(value)) continue;
    matched = true;
    for (const item of value) push(sampleFromUnknown(item, key, range));
  }
  if (!matched && (record.type || record.value || record.qty)) push(sampleFromUnknown(record, null, range));
}

function collectMetric(metric: unknown, range: DateRange, push: (result: { sample: ParsedSample | null; filtered: boolean }) => void): void {
  if (!metric || typeof metric !== "object") return;
  const record = metric as Record<string, unknown>;
  const name = typeof record.name === "string" ? record.name : typeof record.metric === "string" ? record.metric : "";
  const rows = Array.isArray(record.data) ? record.data : [];
  for (const row of rows) push(sampleFromUnknown(row, name, range));
}

function sampleFromUnknown(
  item: unknown,
  typeHint: string | null,
  range: DateRange,
): { sample: ParsedSample | null; filtered: boolean } {
  if (!item || typeof item !== "object") return { sample: null, filtered: false };
  const record = item as Record<string, unknown>;
  const typeRaw =
    (typeof record.type === "string" && record.type) ||
    (typeof record.metric === "string" && record.metric) ||
    (typeof record.name === "string" && record.name) ||
    typeHint ||
    "";
  const value = record.value ?? record.qty ?? record.Avg ?? record.avg ?? record.average;
  const time =
    (typeof record.timestamp === "string" && record.timestamp) ||
    (typeof record.date === "string" && record.date) ||
    (typeof record.startDate === "string" && record.startDate) ||
    (typeof record.start === "string" && record.start) ||
    (typeof record.time === "string" && record.time) ||
    "";
  const source =
    (typeof record.source === "string" && record.source) ||
    (typeof record.sourceName === "string" && record.sourceName) ||
    "";
  if (!typeRaw && value === undefined && !time) return { sample: null, filtered: true };
  return sampleFromParts(typeRaw, value, time, source, range);
}
