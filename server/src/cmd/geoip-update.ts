// Online DB-IP Lite downloader for Settings -> GeoIP (ADR 0008). Downloads only when an operator asks, streams to
// sibling temp files capped at 512 MiB unpacked, validates each file as an MMDB before replacing either destination, and
// falls back from the current UTC month to the previous month only on 404.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import type { IncomingMessage } from "node:http";
import path from "node:path";
import { Readable } from "node:stream";
import zlib from "node:zlib";
import { GeoIP, readDatabases } from "../policy/geoip.ts";
import { errorCode, errorText } from "../token/text.ts";
import { openHTTPStream } from "./http-client.ts";
import type { Env } from "./sys.ts";

export const defaultGeoIPSource = "https://download.db-ip.com/free";
export const geoipMaxSize = 512 << 20;
export const geoipTimeoutMs = 10 * 60_000;

export type DownloadOptions = {
  source: string;
  countryDest: string;
  asnDest: string;
  now: number;
  env?: Env;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxSize?: number;
};

class NotPublishedError extends Error {
  constructor(url: string) {
    super(`${url} is not published (404)`);
  }
}

type DownloadItem = {
  name: string;
  dest: string;
  tmp: string;
};

export async function downloadGeoIP({
  source,
  countryDest,
  asnDest,
  now,
  env = {},
  signal,
  timeoutMs = geoipTimeoutMs,
  maxSize = geoipMaxSize,
}: DownloadOptions): Promise<void> {
  const downloads: DownloadItem[] = [
    { name: "dbip-country-lite", dest: countryDest, tmp: "" },
    { name: "dbip-asn-lite", dest: asnDest, tmp: "" },
  ];
  const base = source.replace(/\/+$/, "");
  const months = [formatMonthUTC(now), formatPreviousMonthUTC(now)];
  try {
    for (const item of downloads) {
      await fetchItem(item, base, months, { env, signal, timeoutMs, maxSize });
    }
    for (const item of downloads) {
      try {
        fs.renameSync(item.tmp, item.dest);
      } catch (err) {
        const hint = process.platform === "win32" ? " (on Windows, stop kman serve first: it holds the file open)" : "";
        throw new Error(`replacing ${item.dest}: ${errorText(err)}${hint}`, { cause: err });
      }
      item.tmp = "";
      try {
        const sec = now / 1000;
        fs.utimesSync(item.dest, sec, sec);
      } catch {
        // Best-effort timestamp update; age display still falls back to mtime.
      }
    }
  } finally {
    for (const item of downloads) {
      if (item.tmp !== "") fs.rmSync(item.tmp, { force: true });
    }
  }
}

async function fetchItem(
  item: DownloadItem,
  base: string,
  months: readonly string[],
  opts: { env: Env; signal?: AbortSignal; timeoutMs: number; maxSize: number },
): Promise<void> {
  let lastErr: Error | undefined;
  for (const month of months) {
    const url = `${base}/${item.name}-${month}.mmdb.gz`;
    try {
      await downloadOne(item, url, opts);
      return;
    } catch (err) {
      if (!(err instanceof NotPublishedError)) throw err;
      lastErr = err;
    }
  }
  throw lastErr!;
}

async function downloadOne(
  item: DownloadItem,
  urlText: string,
  opts: { env: Env; signal?: AbortSignal; timeoutMs: number; maxSize: number },
): Promise<void> {
  const response = await openStream(urlText, opts.env, opts.timeoutMs, opts.signal);
  try {
    const { statusCode: status = 0, statusMessage: statusText = "" } = response.res;
    if (status === 404) {
      response.res.resume();
      throw new NotPublishedError(urlText);
    }
    if (status !== 200) {
      response.res.resume();
      throw new Error(`downloading ${urlText}: ${status} ${statusText}`.trimEnd());
    }
    const dir = path.dirname(item.dest);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `${path.basename(item.dest)}.tmp-${randomBytes(8).toString("hex")}`);
    const fd = fs.openSync(tmp, "wx", 0o600);
    item.tmp = tmp;
    let closed = false;
    try {
      await unpackToFd(response.res, fd, opts.maxSize);
      if (process.platform !== "win32") {
        try {
          fs.fchmodSync(fd, 0o644);
        } catch (err) {
          const code = errorCode(err);
          if (code !== "EPERM" && code !== "EACCES") throw err;
        }
      }
      fs.closeSync(fd);
      closed = true;
    } catch (err) {
      if (!closed) fs.closeSync(fd);
      throw new Error(`downloading ${urlText}: ${errorText(err)}`, { cause: err });
    }
    // Validate the file before it can replace either active database.
    try {
      new GeoIP(readDatabases(tmp, ""));
    } catch (err) {
      throw new Error(`downloading ${urlText}: ${errorText(err)}`, { cause: err });
    }
  } finally {
    response.close();
  }
}

type OpenedStream = { res: IncomingMessage; close: () => void };

async function openStream(urlText: string, env: Env, timeoutMs: number, signal?: AbortSignal): Promise<OpenedStream> {
  if (signal?.aborted) throw abortError(signal);
  try {
    const stream = await openHTTPStream(urlText, {
      env,
      proxy: "non-loopback",
      allowHTTP: true,
      allowDowngrade: false,
      headers: { "User-Agent": "kman" },
      timeoutMs,
      signal,
    });
    return { res: stream.res, close: stream.close };
  } catch (err) {
    if (signal?.aborted) throw err;
    throw new Error(`downloading ${urlText}: ${errorText(err)}`, { cause: err });
  }
}

async function unpackToFd(res: IncomingMessage, fd: number, maxSize: number): Promise<void> {
  const iter = res[Symbol.asyncIterator]();
  const lead: Buffer[] = [];
  let leadBytes = 0;
  while (leadBytes < 2) {
    const step = await iter.next();
    if (step.done) break;
    const chunk = Buffer.from(step.value as Uint8Array);
    if (chunk.length === 0) continue;
    lead.push(chunk);
    leadBytes += chunk.length;
  }
  if (leadBytes === 0) return;

  const prefix = Buffer.concat(lead);
  const isGzip = prefix.length >= 2 && prefix[0] === 0x1f && prefix[1] === 0x8b;
  const body = Readable.from(replay(prefix, iter));
  const src: Readable = isGzip ? body.pipe(zlib.createGunzip()) : body;
  if (isGzip) body.on("error", (err) => src.destroy(err));
  try {
    let written = 0;
    for await (const raw of src) {
      const chunk = raw as Buffer;
      written += chunk.length;
      if (written > maxSize) throw new Error(`the file is over ${maxSize >> 20} MiB, which no GeoIP database is`);
      for (let at = 0; at < chunk.length; ) at += fs.writeSync(fd, chunk, at, chunk.length - at);
    }
  } finally {
    body.destroy();
    src.destroy();
  }
}

async function* replay(prefix: Buffer, rest: AsyncIterator<unknown>): AsyncGenerator<Buffer> {
  yield prefix;
  for (;;) {
    const step = await rest.next();
    if (step.done) return;
    yield Buffer.from(step.value as Uint8Array);
  }
}

function formatMonthUTC(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

function formatPreviousMonthUTC(ms: number): string {
  const d = new Date(ms);
  const prev = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1));
  return `${prev.getUTCFullYear()}-${String(prev.getUTCMonth() + 1).padStart(2, "0")}`;
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error("download aborted");
}
