import {
  IMPORT_BATCH,
  normalizeType,
  sampleFromParts,
  samplesFromJson,
  splitCsvLine,
  type DateRange,
  type ParsedSample,
} from "../shared/health.js";

export type ImportProgress = {
  bytesRead: number;
  bytesTotal: number;
  kept: number;
  file: string;
};

const JSON_LIMIT = 80 * 1024 * 1024;

/**
 * Reads an Apple Health export in the browser and emits heart-rate batches.
 * XML, CSV, and zip entries are streamed so a multi-hundred-megabyte export
 * never becomes one Worker request.
 */
export async function importHealthFile(
  file: Blob,
  name: string,
  range: DateRange,
  onBatch: (samples: ParsedSample[]) => Promise<void>,
  shouldStop: () => boolean = () => false,
  onProgress?: (progress: ImportProgress) => void,
): Promise<{ skipped: number; files: string[]; kept: number }> {
  const kind = await detectKind(file, name);
  if (kind === "zip") return parseZip(file, range, onBatch, shouldStop, onProgress);
  if (kind === "json") return parseJson(file, name, range, onBatch, shouldStop, onProgress);
  const skipped =
    kind === "xml"
      ? await parseXml(file.stream(), file.size, name, range, onBatch, shouldStop, onProgress)
      : await parseCsv(file.stream(), file.size, name, range, onBatch, shouldStop, onProgress);
  return { skipped: skipped.skipped, files: [name], kept: skipped.kept };
}

async function detectKind(file: Blob, name: string): Promise<"zip" | "xml" | "csv" | "json"> {
  const lower = name.toLowerCase();
  if (lower.endsWith(".zip")) return "zip";
  if (lower.endsWith(".xml")) return "xml";
  if (lower.endsWith(".json")) return "json";
  if (lower.endsWith(".csv")) return "csv";
  const head = new Uint8Array(await file.slice(0, 8).arrayBuffer());
  if (head[0] === 0x50 && head[1] === 0x4b) return "zip";
  const text = new TextDecoder().decode(head).trimStart();
  if (text.startsWith("<")) return "xml";
  if (text.startsWith("{") || text.startsWith("[")) return "json";
  return "csv";
}

async function parseJson(
  file: Blob,
  name: string,
  range: DateRange,
  onBatch: (samples: ParsedSample[]) => Promise<void>,
  shouldStop: () => boolean,
  onProgress?: (progress: ImportProgress) => void,
): Promise<{ skipped: number; files: string[]; kept: number }> {
  if (file.size > JSON_LIMIT) {
    throw new Error("That JSON file is over 80 MB. Export XML, CSV, or a zip, or narrow the date range.");
  }
  const body = JSON.parse(await file.text()) as unknown;
  const { samples, skipped } = samplesFromJson(body, range);
  let kept = 0;
  for (let i = 0; i < samples.length; i += IMPORT_BATCH) {
    if (shouldStop()) break;
    const slice = samples.slice(i, i + IMPORT_BATCH);
    await onBatch(slice);
    kept += slice.length;
    onProgress?.({ bytesRead: file.size, bytesTotal: file.size, kept, file: name });
  }
  return { skipped, files: [name], kept };
}

type StreamCount = { skipped: number; kept: number };

async function parseXml(
  stream: ReadableStream<Uint8Array>,
  total: number,
  fileName: string,
  range: DateRange,
  onBatch: (samples: ParsedSample[]) => Promise<void>,
  shouldStop: () => boolean,
  onProgress?: (progress: ImportProgress) => void,
): Promise<StreamCount> {
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let skipped = 0;
  let kept = 0;
  let bytesRead = 0;
  let batch: ParsedSample[] = [];
  let stopped = false;
  const flush = async () => {
    if (!batch.length) return;
    const copy = batch;
    batch = [];
    await onBatch(copy);
    kept += copy.length;
    onProgress?.({ bytesRead, bytesTotal: total, kept, file: fileName });
  };
  const consume = async (incoming: string) => {
    buffer += incoming;
    let cursor = 0;
    while (!stopped) {
      const open = buffer.indexOf("<Record", cursor);
      if (open === -1) {
        buffer = buffer.slice(Math.max(0, buffer.length - 8));
        return;
      }
      if (open + 7 >= buffer.length) {
        buffer = buffer.slice(open);
        return;
      }
      const boundary = buffer[open + 7];
      if (boundary !== " " && boundary !== ">" && boundary !== "/" && boundary !== "\n" && boundary !== "\r" && boundary !== "\t") {
        cursor = open + 7;
        if (cursor > 262_144) {
          buffer = buffer.slice(cursor);
          cursor = 0;
        }
        continue;
      }
      const tagEnd = findTagEnd(buffer, open);
      if (tagEnd === -1) {
        buffer = buffer.slice(open);
        if (buffer.length > 1_000_000) buffer = "";
        return;
      }
      const tag = buffer.slice(open, tagEnd + 1);
      cursor = tagEnd + 1;
      if (cursor > 262_144) {
        buffer = buffer.slice(cursor);
        cursor = 0;
      }
      const attrs = attributes(tag);
      const type = attrs.type ?? "";
      if (!normalizeType(type)) continue;
      const result = sampleFromParts(
        type,
        attrs.value,
        attrs.startDate || attrs.endDate || attrs.creationDate || "",
        attrs.sourceName || "",
        range,
      );
      if (result.sample) {
        batch.push(result.sample);
        if (batch.length >= IMPORT_BATCH) {
          await flush();
          if (shouldStop()) stopped = true;
        }
      } else if (!result.filtered) skipped += 1;
    }
  };
  const reader = stream.getReader();
  try {
    while (!stopped) {
      const { done, value } = await reader.read();
      if (done) {
        await consume(decoder.decode());
        await flush();
        break;
      }
      bytesRead += value.byteLength;
      await consume(decoder.decode(value, { stream: true }));
      onProgress?.({ bytesRead, bytesTotal: total, kept: kept + batch.length, file: fileName });
    }
  } finally {
    reader.releaseLock();
  }
  return { skipped, kept };
}

async function parseCsv(
  stream: ReadableStream<Uint8Array>,
  total: number,
  fileName: string,
  range: DateRange,
  onBatch: (samples: ParsedSample[]) => Promise<void>,
  shouldStop: () => boolean,
  onProgress?: (progress: ImportProgress) => void,
): Promise<StreamCount> {
  const decoder = new TextDecoder("utf-8");
  let header: string[] | null = null;
  let pending = "";
  let partial = "";
  let skipped = 0;
  let kept = 0;
  let bytesRead = 0;
  let batch: ParsedSample[] = [];
  let stopped = false;
  const flush = async () => {
    if (!batch.length) return;
    const copy = batch;
    batch = [];
    await onBatch(copy);
    kept += copy.length;
    onProgress?.({ bytesRead, bytesTotal: total, kept, file: fileName });
  };
  const take = async (line: string) => {
    pending = pending ? `${pending}\n${line}` : line;
    if ((pending.match(/"/g) ?? []).length % 2 === 1) return;
    const cells = splitCsvLine(pending);
    pending = "";
    if (!header) {
      header = cells.map((cell) => cell.trim().toLowerCase().replace(/^\uFEFF/, ""));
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
    if (batch.length >= IMPORT_BATCH) {
      await flush();
      if (shouldStop()) stopped = true;
    }
  };
  const pushText = async (text: string, end: boolean) => {
    partial += text;
    let start = 0;
    while (!stopped) {
      const nl = partial.indexOf("\n", start);
      if (nl === -1) break;
      let line = partial.slice(start, nl);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      start = nl + 1;
      await take(line);
    }
    partial = partial.slice(start);
    if (end && !stopped) {
      if (partial) {
        const line = partial.endsWith("\r") ? partial.slice(0, -1) : partial;
        partial = "";
        await take(line);
      }
      if (pending) await take(pending);
      await flush();
    }
  };
  const reader = stream.getReader();
  try {
    while (!stopped) {
      const { done, value } = await reader.read();
      if (done) {
        await pushText(decoder.decode(), true);
        break;
      }
      bytesRead += value.byteLength;
      await pushText(decoder.decode(value, { stream: true }), false);
      onProgress?.({ bytesRead, bytesTotal: total, kept: kept + batch.length, file: fileName });
    }
  } finally {
    reader.releaseLock();
  }
  return { skipped, kept };
}

type ZipEntry = {
  name: string;
  method: number;
  compressedSize: number;
  localOffset: number;
};

async function parseZip(
  file: Blob,
  range: DateRange,
  onBatch: (samples: ParsedSample[]) => Promise<void>,
  shouldStop: () => boolean,
  onProgress?: (progress: ImportProgress) => void,
): Promise<{ skipped: number; files: string[]; kept: number }> {
  const entries = (await readZipEntries(file)).filter((entry) => wantZipEntry(entry.name));
  entries.sort((a, b) => rank(a.name) - rank(b.name));
  if (!entries.length) throw new Error("That zip has no Apple Health export.xml or CSV.");
  let skipped = 0;
  let kept = 0;
  const files: string[] = [];
  for (const entry of entries) {
    if (shouldStop()) break;
    files.push(entry.name);
    const stream = await entryStream(file, entry);
    const parsed =
      /\.xml$/i.test(entry.name)
        ? await parseXml(stream, file.size, entry.name, range, onBatch, shouldStop, onProgress)
        : await parseCsv(stream, file.size, entry.name, range, onBatch, shouldStop, onProgress);
    skipped += parsed.skipped;
    kept += parsed.kept;
  }
  return { skipped, files, kept };
}

function wantZipEntry(name: string): boolean {
  if (name.endsWith("/")) return false;
  const base = name.split("/").pop()?.toLowerCase() ?? "";
  if (base === "export_cda.xml") return false;
  return base.endsWith(".xml") || base.endsWith(".csv");
}

function rank(name: string): number {
  const base = name.split("/").pop()?.toLowerCase() ?? "";
  if (base === "export.xml") return 0;
  if (base.endsWith(".xml")) return 1;
  return 2;
}

async function entryStream(file: Blob, entry: ZipEntry): Promise<ReadableStream<Uint8Array>> {
  const header = new Uint8Array(await file.slice(entry.localOffset, entry.localOffset + 30).arrayBuffer());
  if (readU32(header, 0) !== 0x04034b50) throw new Error("Could not read a file inside the zip.");
  const nameLen = readU16(header, 26);
  const extraLen = readU16(header, 28);
  const start = entry.localOffset + 30 + nameLen + extraLen;
  const end = start + entry.compressedSize;
  const raw = file.slice(start, end).stream();
  if (entry.method === 0) return raw;
  if (entry.method === 8) {
    if (typeof DecompressionStream === "undefined") {
      throw new Error("This browser cannot unpack the zip. Unzip it and choose export.xml.");
    }
    return raw.pipeThrough(new DecompressionStream("deflate-raw"));
  }
  throw new Error("That zip uses a compression method this browser cannot read. Unzip it and choose export.xml.");
}

async function readZipEntries(file: Blob): Promise<ZipEntry[]> {
  const tailSize = Math.min(file.size, 65_557 + 22);
  const tail = new Uint8Array(await file.slice(file.size - tailSize).arrayBuffer());
  let eocd = -1;
  for (let i = tail.length - 22; i >= 0; i -= 1) {
    if (readU32(tail, i) !== 0x06054b50) continue;
    const commentLen = readU16(tail, i + 20);
    if (i + 22 + commentLen === tail.length) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("Could not open that zip.");
  let entryCount = readU16(tail, eocd + 10);
  let cdSize = readU32(tail, eocd + 12);
  let cdOffset = readU32(tail, eocd + 16);
  if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    const zip64 = await readZip64(file, tail, eocd);
    entryCount = zip64.entryCount;
    cdSize = zip64.cdSize;
    cdOffset = zip64.cdOffset;
  }
  if (cdSize > 64 * 1024 * 1024) throw new Error("That zip directory is too large to read here.");
  const directory = new Uint8Array(await file.slice(cdOffset, cdOffset + cdSize).arrayBuffer());
  const entries: ZipEntry[] = [];
  let cursor = 0;
  while (cursor + 46 <= directory.length && entries.length < entryCount) {
    if (readU32(directory, cursor) !== 0x02014b50) break;
    const method = readU16(directory, cursor + 10);
    let compressedSize = readU32(directory, cursor + 20);
    const uncompressedSize = readU32(directory, cursor + 24);
    const nameLen = readU16(directory, cursor + 28);
    const extraLen = readU16(directory, cursor + 30);
    const commentLen = readU16(directory, cursor + 32);
    let localOffset = readU32(directory, cursor + 42);
    const name = new TextDecoder().decode(directory.subarray(cursor + 46, cursor + 46 + nameLen));
    const extra = directory.subarray(cursor + 46 + nameLen, cursor + 46 + nameLen + extraLen);
    if (uncompressedSize === 0xffffffff || compressedSize === 0xffffffff || localOffset === 0xffffffff) {
      const extended = zip64Extra(extra, {
        uncompressed: uncompressedSize === 0xffffffff,
        compressed: compressedSize === 0xffffffff,
        offset: localOffset === 0xffffffff,
      });
      if (extended.compressed !== null) compressedSize = extended.compressed;
      if (extended.offset !== null) localOffset = extended.offset;
    }
    entries.push({ name, method, compressedSize, localOffset });
    cursor += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

async function readZip64(file: Blob, tail: Uint8Array, eocd: number): Promise<{ entryCount: number; cdSize: number; cdOffset: number }> {
  const locator = eocd >= 20 ? eocd - 20 : -1;
  if (locator < 0 || readU32(tail, locator) !== 0x07064b50) throw new Error("Could not open that zip.");
  const offset = readU64(tail, locator + 8);
  const record = new Uint8Array(await file.slice(offset, offset + 56).arrayBuffer());
  if (readU32(record, 0) !== 0x06064b50) throw new Error("Could not open that zip.");
  return {
    entryCount: readU64(record, 32),
    cdSize: readU64(record, 40),
    cdOffset: readU64(record, 48),
  };
}

function zip64Extra(
  extra: Uint8Array,
  flags: { uncompressed: boolean; compressed: boolean; offset: boolean },
): { compressed: number | null; offset: number | null } {
  let cursor = 0;
  while (cursor + 4 <= extra.length) {
    const id = readU16(extra, cursor);
    const size = readU16(extra, cursor + 2);
    const start = cursor + 4;
    if (id === 1) {
      let at = start;
      if (flags.uncompressed) at += 8;
      const compressed = flags.compressed ? readU64(extra, at) : null;
      if (flags.compressed) at += 8;
      const offset = flags.offset ? readU64(extra, at) : null;
      return { compressed, offset };
    }
    cursor = start + size;
  }
  throw new Error("Could not read a file inside the zip.");
}

function findTagEnd(buffer: string, open: number): number {
  let quote = "";
  for (let i = open; i < buffer.length; i += 1) {
    const char = buffer[i];
    if (quote) {
      if (char === quote) quote = "";
    } else if (char === '"' || char === "'") quote = char;
    else if (char === ">") return i;
  }
  return -1;
}

function attributes(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const pattern = /([A-Za-z_:][\w:.-]*)\s*=\s*("([^"]*)"|'([^']*)')/g;
  let found: RegExpExecArray | null;
  while ((found = pattern.exec(tag))) {
    attrs[found[1]] = decodeXml(found[3] ?? found[4] ?? "");
  }
  return attrs;
}

function decodeXml(value: string): string {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function readU16(bytes: Uint8Array, offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

function readU32(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;
}

function readU64(bytes: Uint8Array, offset: number): number {
  const low = readU32(bytes, offset);
  const high = readU32(bytes, offset + 4);
  return high * 0x100000000 + low;
}
