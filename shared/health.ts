export type SampleType = "heart_rate" | "hrv_sdnn" | "resting_heart_rate";

export type ParsedSample = {
  type: SampleType;
  value: number;
  ts: string;
  source: string;
};

export type DateRange = { from: Date | null; to: Date | null };

/** Safety cap for one import. The browser stops uploading once this many samples are kept. */
export const MAX_IMPORT = 250_000;

/** Samples per browser upload. Small enough to stay under Worker body limits. */
export const IMPORT_BATCH = 400;

/** Hard cap for one POST /api/health/samples call. */
export const MAX_SAMPLES_PER_REQUEST = 1000;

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
  if (compact.includes("heartratevariability") || compact.includes("hrv") || compact.includes("sdnn")) {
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

export function readRange(fromRaw: unknown, toRaw: unknown): DateRange | { error: string } {
  const from = boundary(fromRaw, false);
  const to = boundary(toRaw, true);
  if (from === "bad" || to === "bad") return { error: "Use dates like 2026-01-01." };
  if (from && to && from > to) return { error: "The start date is after the end date." };
  return { from, to };
}

export function splitCsvLine(line: string): string[] {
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

export function countTypes(samples: ParsedSample[]): Record<SampleType, number> {
  const read: Record<SampleType, number> = { heart_rate: 0, hrv_sdnn: 0, resting_heart_rate: 0 };
  for (const sample of samples) read[sample.type] += 1;
  return read;
}

function boundary(value: unknown, end: boolean): Date | null | "bad" {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") return "bad";
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return new Date(`${value}T${end ? "23:59:59.999" : "00:00:00.000"}Z`);
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "bad" : date;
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
    (typeof record.ts === "string" && record.ts) ||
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
