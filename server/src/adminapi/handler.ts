import fs from "node:fs";
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";
import type { Download } from "../admin/backup.ts";
import { AdminError, type Code } from "../admin/errors.ts";
import { encode, read, type Fields, type ObjectSchema } from "../admin/schema.ts";
import type { Admin, Caller } from "../admin/service.ts";
import { authenticate } from "../admin/tokens.ts";
import { answer, cutOff, readBody } from "../token/http.ts";
import { decodeUTF8, readJSON } from "../token/json.ts";
import type { Logger } from "../token/log.ts";
import { quote } from "../token/text.ts";
import { parseTime } from "../token/time.ts";
import { documentPath, ErrorResponse, openAPI, prefix } from "./openapi.ts";
import type { Route } from "./route.ts";
import { routes as all } from "./routes.ts";
import { serveStream } from "./stream.ts";

const maxBody = 1 << 20;

export type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;

// Finds who calls a route, or answers the request itself and returns undefined.
export type Authorize = (req: IncomingMessage, res: ServerResponse, route: Pick<Route, "id" | "method" | "path">) => Caller | undefined | Promise<Caller | undefined>;

// Serves the API under /admin/v1. Every route but the OpenAPI document needs an admin token as a bearer token. Nothing else
// is taken for one, such as a dashboard's cookie.
export const adminAPI = (admin: Admin, log: Logger): Handler => adminAPIAt(prefix, admin, log, bearer(admin));

// Serves the same routes under another prefix, for callers that authorize recognises.
export function adminAPIAt(prefix: string, admin: Admin, log: Logger, authorize: Authorize, routes: readonly Route[] = all): Handler {
  const find = router(routes);
  const document = openAPI(routes);
  return async (req, res) => {
    const [path, query = ""] = split(req.url ?? "", "?");
    const method = req.method === "HEAD" ? "GET" : (req.method ?? "");
    const below = path.startsWith(`${prefix}/`) ? path.slice(prefix.length) : "";
    if (method === "GET" && below === documentPath) return answerJSON(req, res, 200, document);
    const found = find(method, below);
    if (!found) return refuse(req, res, new AdminError("not_found", `no such admin API route: ${req.method} ${decoded(path) ?? path}`));
    const { route, params } = found;
    let [status, body] = [200, ""];
    try {
      const caller = await authorize(req, res, route);
      if (!caller) return;
      if (route.kind === "download") return serveDownload(req, res, await route.download(admin, caller), route.id, log);
      const request = { params: paramsOf(route.params, params), query: queryOf(route.query, query), body: await bodyOf(route.body, req) };
      if (route.kind === "stream") {
        if (req.method === "HEAD") {
          res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
          res.end();
          return;
        }
        return serveStream(res, (options) => route.open(admin, caller, request, options));
      }
      [status, body] = [route.status ?? 200, `${encode(route.response, await route.run(admin, caller, request))}\n`];
    } catch (err) {
      if (req.destroyed && !req.complete) return; // its client has gone
      if (err instanceof AdminError) return refuse(req, res, err);
      log.error("admin API", { err: err as Error });
      return answerError(req, res, 500, "internal", "internal error: see the kman serve log");
    }
    answerJSON(req, res, status, body);
  };
}

function bearer(admin: Admin): Authorize {
  return (req) => {
    const secret = /^Bearer (.*)$/s.exec(req.headers.authorization ?? "")?.[1];
    if (secret === undefined) throw new AdminError("unauthorized", "send an admin token as Authorization: Bearer kma_...");
    // The address is the one that connected. No proxy is believed here: the admin listener is meant to be reached directly.
    return { actor: authenticate(admin, secret.trim()), clientIP: peerAddress(req) };
  };
}

const peerAddress = (req: IncomingMessage) => (req.socket.remoteAddress ?? "").replace(/^::ffff:(?=\d+\.)/, "");

const statuses: Record<Code, number> = { invalid: 400, not_found: 404, conflict: 409, unauthorized: 401, rate_limited: 429 };

const refuse = (req: IncomingMessage, res: ServerResponse, { code, message }: AdminError) => answerError(req, res, statuses[code], code, message);

function answerError(req: IncomingMessage, res: ServerResponse, status: number, code: string, message: string): void {
  type ErrorCode = "invalid"; // whichever of the document's it is
  answerJSON(req, res, status, `${encode(ErrorResponse, { error: { code: code as ErrorCode, message } })}\n`, status === 401 ? { "WWW-Authenticate": 'Bearer realm="kman admin"' } : {});
}

function serveDownload(req: IncomingMessage, res: ServerResponse, download: Download, routeId: string, log: Logger): void {
  res.writeHead(200, {
    "Cache-Control": "no-store",
    "Content-Type": "application/octet-stream",
    "Content-Disposition": `attachment; filename="${download.name}"`,
    "Content-Length": String(download.size),
  });
  if (req.method === "HEAD") {
    res.end();
    download.cleanup();
    return;
  }
  const stream = fs.createReadStream(download.file);
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    download.cleanup();
  };
  stream.once("close", cleanup);
  stream.once("error", (err) => {
    log.warn("admin API: a download was cut short", { route: routeId, err });
    cutOff(res);
  });
  res.once("close", () => {
    if (!res.writableEnded) stream.destroy();
  });
  stream.pipe(res);
}

// Answers hold secrets and the state of the install, so nothing may keep one.
const answerJSON = (req: IncomingMessage, res: ServerResponse, status: number, body: string, headers: OutgoingHttpHeaders = {}) =>
  answer(req, res, status, body, { ...headers, "Cache-Control": "no-store", "Content-Type": "application/json" });

// Finds the route for a method and a path as it was sent, with what the path's parameters hold.
function router(routes: readonly Route[]): (method: string, path: string) => { route: Route; params: Record<string, string> } | undefined {
  const patterns = routes.map((route) => ({ route, segments: route.path.split("/") }));
  return (method, path) => {
    const given = path.split("/").map(decoded);
    for (const { route, segments } of patterns) {
      if (route.method !== method || segments.length !== given.length) continue;
      const params: Record<string, string> = {};
      const matches = segments.every((segment, i) => {
        const text = given[i];
        if (!segment.startsWith("{")) return segment === text;
        if (!text) return false;
        params[segment.slice(1, -1)] = text;
        return true;
      });
      if (matches) return { route, params };
    }
    return undefined;
  };
}

function decoded(text: string): string | undefined {
  try {
    return decodeURIComponent(text);
  } catch {
    return undefined;
  }
}

function split(text: string, at: string): string[] {
  const i = text.indexOf(at);
  return i < 0 ? [text] : [text.slice(0, i), text.slice(i + 1)];
}

const invalid = (message: string) => new AdminError("invalid", message);

function paramsOf(type: ObjectSchema<Fields> | undefined, raw: Record<string, string>): object {
  const out: Record<string, unknown> = type?.codec.zero() ?? {};
  for (const [name, { codec }] of Object.entries(type?.fields ?? {})) {
    if (Object.hasOwn(raw, name)) out[name] = parameter(codec.kind, raw[name], `path parameter ${name}: ${quote(raw[name])}`);
  }
  return out;
}

function queryOf(type: ObjectSchema<Fields> | undefined, text: string): object {
  const query: Record<string, unknown> = type?.codec.zero() ?? {};
  const given = new URLSearchParams(text);
  for (const [name, { codec }] of Object.entries(type?.fields ?? {})) {
    const value = given.get(name);
    if (value !== null) query[name] = parameter(codec.kind, value, `query parameter ${name}: ${quote(value)}`);
  }
  return query;
}

function parameter(kind: string, text: string, what: string): string | number | boolean {
  switch (kind) {
    case "string":
      return text;
    case "integer": {
      const n = /^[+-]?[0-9]+$/.test(text) ? Number(text) : NaN;
      if (!Number.isSafeInteger(n)) throw invalid(`${what} is not an integer`);
      return n;
    }
    case "boolean":
      if (/^(1|t|T|TRUE|true|True)$/.test(text)) return true;
      if (/^(0|f|F|FALSE|false|False)$/.test(text)) return false;
      throw invalid(`${what} is not true or false`);
    case "time": {
      const ms = parseTime(text);
      if (ms === undefined) throw invalid(`${what} is not a time in RFC 3339 form, such as 2026-11-24T09:30:00Z`);
      return ms;
    }
  }
  throw new Error(`adminapi: a URL can't hold a ${kind}`);
}

// The JSON object that a request holds. An empty body is one with no fields.
async function bodyOf(type: ObjectSchema<Fields> | undefined, req: IncomingMessage): Promise<object> {
  if (!type) return {};
  const bytes = await readBody(req, maxBody);
  if (!bytes) throw invalid(`the request body is over ${maxBody} bytes`);
  const text = decodeUTF8(bytes);
  bytes.fill(0); // it may hold a secret
  if (/^[ \t\r\n]*$/.test(text)) return type.codec.zero();
  let body: object;
  let rest: string;
  try {
    const { value, end } = readJSON(text);
    body = read(type, value);
    rest = text.slice(end);
  } catch (err) {
    throw invalid(`the request body: ${(err as Error).message}`);
  }
  if (/[^ \t\r\n]/.test(rest)) throw invalid("the request body holds more than one JSON value");
  return body;
}
