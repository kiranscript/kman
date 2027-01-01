// A plain HTTP client. It sends exactly the request it is given: no path is
// tidied, no redirect followed and no proxy from the environment used, which
// fetch would not promise.
import http from "node:http";
import https from "node:https";
import type { Readable } from "node:stream";

/** What the suite calls itself, and the client kman records for that. */
export const testUserAgent = "kman-e2e/1.4";
export const testClient = "kman-e2e/1";

export interface Request {
  method?: string;
  headers?: Record<string, string>;
  /** A string or a buffer is sent with its length, a stream in chunks. */
  body?: string | Buffer | Readable;
  /** Speak TLS, trusting only this certificate (PEM). */
  ca?: string;
  /** Fails a request that is silent for this many milliseconds. */
  timeout?: number;
}

export interface Answer {
  status: number;
  /** Every value of each header, by its name in lower case. */
  headers: NodeJS.Dict<string[]>;
  body: string;
}

/** A header's value, or "" without one. */
export function header(from: { headers: NodeJS.Dict<string[]> }, name: string): string {
  return (from.headers[name.toLowerCase()] ?? []).join(", ");
}

const plain = new http.Agent({ keepAlive: true });

/** How often a request that got no connection, for want of a free local port, is tried again. */
const retries = 5;

/**
 * Sends a request to addr, a host:port or unix:<path>, and returns the response
 * once its headers are in. The caller reads or destroys it.
 */
export function open(addr: string, path: string, req: Request = {}, retry = retries): Promise<http.IncomingMessage> {
  const { promise, resolve, reject } = Promise.withResolvers<http.IncomingMessage>();
  const options: https.RequestOptions = {
    method: req.method ?? "GET",
    path,
    // As most clients do, so that what kman does with it is seen.
    headers: { "User-Agent": testUserAgent, "Accept-Encoding": "gzip", ...req.headers },
    timeout: req.timeout ?? 30_000,
  };
  if (addr.startsWith("unix:")) options.socketPath = addr.slice("unix:".length);
  else {
    const at = new URL(`http://${addr}`);
    options.hostname = at.hostname.replace(/^\[|\]$/g, "");
    options.port = at.port;
  }
  const isStream = !(req.body === undefined || typeof req.body === "string" || Buffer.isBuffer(req.body));
  const out = req.ca === undefined ? http.request({ ...options, agent: plain }) : https.request({ ...options, ca: req.ca, agent: false });
  out.on("response", resolve);
  // A server may answer before it has read the whole body, and stop reading. The
  // answer counts, not the write that failed after it.
  out.on("error", (err: NodeJS.ErrnoException) => {
    // Windows may pick a local port that an earlier connection to addr still holds,
    // mostly when kman is back on the port it had. Nothing was sent, so nothing of
    // kman's is hidden. A stream may have been read from, so it isn't sent again.
    const noPort = err.code === "EADDRINUSE" && err.syscall === "connect";
    if (noPort && retry > 0 && !isStream) setTimeout(() => resolve(open(addr, path, req, retry - 1)), 200);
    else reject(new Error(`${options.method} ${addr}${path}: ${err.message}`, { cause: err }));
  });
  out.on("timeout", () => out.destroy(new Error("timed out")));
  if (isStream) (req.body as Readable).on("error", () => {}).pipe(out);
  else out.end(req.body);
  return promise;
}

/** Sends a request and reads the whole response. A response cut short is an error. */
export async function send(addr: string, path: string, req: Request = {}): Promise<Answer> {
  const res = await open(addr, path, req);
  const chunks: Buffer[] = [];
  for await (const chunk of res) chunks.push(chunk as Buffer);
  return { status: res.statusCode!, headers: res.headersDistinct, body: Buffer.concat(chunks).toString("utf8") };
}

export function bearer(secret: string): Record<string, string> {
  return { Authorization: `Bearer ${secret}` };
}
