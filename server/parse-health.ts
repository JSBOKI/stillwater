import fs from "node:fs";
import readline from "node:readline";
import type { Readable } from "node:stream";
import { SaxesParser } from "saxes";
import yauzl from "yauzl";
import {
  normalizeType,
  sampleFromParts,
  samplesFromJson,
  splitCsvLine,
  type DateRange,
  type ParsedSample,
} from "../shared/health.js";

export {
  normalizeType,
  parseTimestamp,
  sampleFromParts,
  samplesFromJson,
  type DateRange,
  type ParsedSample,
  type SampleType,
} from "../shared/health.js";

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
