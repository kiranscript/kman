// Online DB-IP Lite downloader for Settings -> GeoIP (ADR 0008). Downloads only when an operator asks, streams to
// sibling temp files capped at 512 MiB unpacked, validates each file as an MMDB before replacing either destination, and
// falls back from the current UTC month to the previous month only on 404.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import http, { type ClientRequest, type IncomingMessage } from "node:http";
import https from "node:https";
import path from "node:path";
import { Readable } from "node:stream";
import tls from "node:tls";
import zlib from "node:zlib";
import { GeoIP, readDatabases } from "../policy/geoip.ts";
import { errorCode, errorText } from "../token/text.ts";
import { isLoopbackHost } from "./hostport.ts";
import type { Env } from "./sys.ts";

export const defaultGeoIPSource = "https://download.db-ip.com/free";
export const geoipMaxSize = 512 << 20;
export const geoipTimeoutMs = 10 * 60_000;

const maxRedirects = 10;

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

function openStream(urlText: string, env: Env, timeoutMs: number, signal?: AbortSignal): Promise<OpenedStream> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError(signal));
      return;
    }
    let settled = false;
    let currentReq: ClientRequest | undefined;
    let currentAgent: http.Agent | https.Agent | undefined;
    let activeRes: IncomingMessage | undefined;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const destroy = () => {
      currentReq?.destroy();
      currentAgent?.destroy();
    };
    const fail = (err: Error) => {
      if (settled) {
        activeRes?.destroy(err);
        cleanup();
        destroy();
        return;
      }
      settled = true;
      cleanup();
      destroy();
      reject(err);
    };
    const onAbort = () => fail(abortError(signal!));
    const timer = setTimeout(() => fail(new Error(`downloading ${urlText}: no answer within ${timeoutMs / 1000} seconds`)), timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });

    const ask = (target: URL, redirects: number) => {
      if (target.protocol !== "http:" && target.protocol !== "https:") {
        return fail(new Error(`downloading ${urlText}: unsupported URL scheme ${target.protocol}`));
      }
      currentAgent?.destroy();
      const agent = makeAgent(target, env, timeoutMs);
      currentAgent = agent;
      const client = target.protocol === "https:" ? https : http;
      const req = client.get(target, { agent, headers: { "User-Agent": "kman" } }, (res) => {
        const status = res.statusCode ?? 0;
        if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
          res.resume();
          if (redirects >= maxRedirects) return fail(new Error(`downloading ${urlText}: stopped after ${maxRedirects} redirects`));
          let next: URL;
          try {
            next = new URL(res.headers.location, target);
          } catch (err) {
            return fail(new Error(`downloading ${urlText}: invalid redirect URL: ${errorText(err)}`));
          }
          if (target.protocol === "https:" && next.protocol !== "https:") {
            return fail(new Error(`downloading ${urlText}: redirected to ${next.protocol}, not https:`));
          }
          if (next.protocol !== "http:" && next.protocol !== "https:") {
            return fail(new Error(`downloading ${urlText}: redirected to unsupported scheme ${next.protocol}`));
          }
          return ask(next, redirects + 1);
        }
        if (settled) {
          res.destroy();
          return;
        }
        activeRes = res;
        settled = true;
        resolve({
          res,
          close: () => {
            cleanup();
            res.destroy();
            destroy();
          },
        });
      });
      currentReq = req;
      req.on("error", (err) => fail(new Error(`downloading ${urlText}: ${errorText(err)}`, { cause: err })));
    };

    try {
      ask(new URL(urlText), 0);
    } catch (err) {
      fail(new Error(`downloading ${urlText}: ${errorText(err)}`, { cause: err }));
    }
  });
}

function makeAgent(target: URL, env: Env, timeoutMs: number): http.Agent | https.Agent {
  const host = target.hostname.replace(/^\[(.*)\]$/, "$1");
  const useProxy = !isLoopbackHost(host);
  const normalizeProxy = (raw: string | undefined) => (!raw ? "" : raw.includes("://") ? raw : `http://${raw}`);
  const noProxy = env["NO_PROXY"] || env["no_proxy"] || "";
  if (target.protocol === "https:") {
    const httpsProxy = useProxy ? normalizeProxy(env["HTTPS_PROXY"] || env["https_proxy"]) : "";
    return httpsProxy
      ? new https.Agent({ proxyEnv: { https_proxy: httpsProxy, no_proxy: noProxy }, ca: tls.getCACertificates("system"), timeout: timeoutMs })
      : new https.Agent({ ca: tls.getCACertificates("system"), timeout: timeoutMs });
  }
  const httpProxy = useProxy ? normalizeProxy(env["HTTP_PROXY"] || env["http_proxy"]) : "";
  return httpProxy
    ? new http.Agent({ proxyEnv: { http_proxy: httpProxy, no_proxy: noProxy }, timeout: timeoutMs })
    : new http.Agent({ timeout: timeoutMs });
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
