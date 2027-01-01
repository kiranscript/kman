// Dashboard system and maintenance routes mounted at /ui/api/system/*. Restore uploads stream straight to a private
// staging directory inside the data directory (never held whole in memory), and restore/rekey enforce step-up elevation.
import fs from "node:fs";
import type { IncomingMessage } from "node:http";
import { AdminError } from "../admin/errors.ts";
import { boolean, int, object, string } from "../admin/schema.ts";
import type { Admin } from "../admin/service.ts";
import { GeoIPStatus, GeoIPUpdateRequest, openRestoreStage, RekeyResult, rekeyMasterKey, restoreDatabase, SystemStatus, systemStatus, updateGeoIP } from "../admin/system.ts";
import { liftBodyTimeout } from "../token/http.ts";
import type { Logger } from "../token/log.ts";
import { originURL, type Origin } from "./origin.ts";
import { bodyOf, type Dashboard, type Handler } from "./uiapi.ts";

export const maxRestoreUploadBytes = 512 << 20;
const maxMultipartOverheadBytes = 1 << 20;
const maxPartHeaderBytes = 64 << 10;

const Empty = object("Empty", {});
const Problem = object("SystemProblem", { error: object("SystemProblemError", { code: string, message: string }) });
const UIRestoreResponse = object("UIRestoreResponse", {
  ok: boolean,
  schema_version: int,
  install_id: string,
  data_key_id: string,
  revoked_sessions: int,
  needs_setup: boolean,
  setup_token: string.omitempty,
  setup_path: string.omitempty,
});

class UploadTooLarge extends Error {
  constructor() {
    super(`backup file exceeds maximum size of ${maxRestoreUploadBytes} bytes`);
  }
}

export function systemHandler(dashboard: Dashboard, admin: Admin, log: Logger, origin: Origin): Handler {
  return async (req, res) => {
    const pathname = decoded((req.url ?? "").split("?", 1)[0]);
    const method = req.method === "HEAD" ? "GET" : (req.method ?? "");
    try {
      switch (`${method} ${pathname}`) {
        case "GET /ui/api/system/status": {
          const caller = dashboard.authorize(req, res, { id: "systemStatus" });
          if (!caller) return;
          const status = systemStatus(admin, caller);
          if (admin.options.demo) status.demo = true;
          return dashboard.sendJSON(req, res, SystemStatus, status);
        }
        case "POST /ui/api/system/geoip/update": {
          const caller = dashboard.authorize(req, res, { id: "updateGeoIP" });
          if (!caller) return;
          const body = await bodyOf(GeoIPUpdateRequest, req, false);
          return dashboard.sendJSON(req, res, GeoIPStatus, await updateGeoIP(admin, caller, body));
        }
        case "POST /ui/api/system/restore": {
          const caller = dashboard.authorize(req, res, { id: "restoreDatabase" });
          if (!caller) return;
          liftBodyTimeout(req);
          const { stage, target, cleanup } = openRestoreStage(admin);
          try {
            try {
              await writeUploadedBackup(req, target);
            } catch (err) {
              if (err instanceof UploadTooLarge) {
                return dashboard.sendJSON(req, res, Problem, { error: { code: "too_large", message: err.message } }, {}, 413);
              }
              throw new AdminError("invalid", (err as Error).message);
            }
            const result = await restoreDatabase(admin, caller, stage);
            const setup_path = result.needs_setup && result.setup_token ? `/ui/setup/${result.setup_token}` : "";
            if (setup_path) log.info("dashboard setup required", { url: originURL(origin) + setup_path });
            return dashboard.sendJSON(req, res, UIRestoreResponse, { ...result, setup_path }, dashboard.signedOutHeaders());
          } finally {
            cleanup();
          }
        }
        case "POST /ui/api/system/rekey": {
          const caller = dashboard.authorize(req, res, { id: "rekeyMasterKey" });
          if (!caller) return;
          await bodyOf(Empty, req, false);
          return dashboard.sendJSON(req, res, RekeyResult, await rekeyMasterKey(admin, caller));
        }
        default:
          throw new AdminError("not_found", `no such UI API route: ${req.method} ${pathname}`);
      }
    } catch (err) {
      if (req.destroyed && !req.complete) return;
      dashboard.sendError(req, res, err, pathname);
    }
  };
}

function decoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

async function writeUploadedBackup(req: IncomingMessage, target: string): Promise<void> {
  const { mediaType, params } = parseContentType(String(req.headers["content-type"] ?? ""));
  const fd = fs.openSync(target, "wx", 0o600);
  try {
    const written = mediaType.startsWith("multipart/") ? await streamMultipartFile(req, params.get("boundary") ?? "", fd) : await streamRawFile(req, fd);
    if (written === 0) throw new Error("backup file is empty");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function writeAll(fd: number, data: Uint8Array): void {
  for (let at = 0; at < data.length; ) at += fs.writeSync(fd, data, at, data.length - at);
}

async function streamRawFile(req: IncomingMessage, fd: number): Promise<number> {
  let written = 0;
  for await (const raw of req) {
    const chunk = raw as Buffer;
    written += chunk.length;
    if (written > maxRestoreUploadBytes) throw new UploadTooLarge();
    writeAll(fd, chunk);
  }
  return written;
}

// Streams the selected multipart part ("file", "backup", or first part with a filename) directly to fd while keeping only
// a sliding tail buffer of boundary length so boundaries split across chunks are matched reliably.
async function streamMultipartFile(req: IncomingMessage, boundary: string, fd: number): Promise<number> {
  if (boundary === "" || boundary.length > 200) throw new Error("invalid multipart upload: missing or invalid boundary");
  const totalLimit = maxRestoreUploadBytes + maxMultipartOverheadBytes;
  const open = Buffer.from(`--${boundary}`, "latin1");
  const sep = Buffer.from(`\r\n--${boundary}`, "latin1");
  const headerEnd = Buffer.from("\r\n\r\n", "latin1");

  let totalRead = 0;
  let written = 0;
  let buf: Buffer = Buffer.alloc(0);
  let state: "preamble" | "headers" | "body" | "skip" | "done" = "preamble";
  let found = false;

  const appendBody = (slice: Buffer) => {
    written += slice.length;
    if (written > maxRestoreUploadBytes) throw new UploadTooLarge();
    if (slice.length > 0) writeAll(fd, slice);
  };

  for await (const raw of req) {
    const chunk = raw as Buffer;
    totalRead += chunk.length;
    if (totalRead > totalLimit) throw new UploadTooLarge();
    if (state === "done") continue;
    buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);

    for (;;) {
      if (state === "preamble") {
        const at = buf.indexOf(open);
        if (at < 0) {
          if (buf.length > open.length + 2) buf = buf.subarray(buf.length - (open.length + 2));
          break;
        }
        const after = at + open.length;
        if (buf.length < after + 2) break;
        if (buf[after] === 0x2d && buf[after + 1] === 0x2d) {
          state = "done";
          buf = Buffer.alloc(0);
          break;
        }
        if (buf[after] !== 0x0d || buf[after + 1] !== 0x0a) throw new Error("invalid multipart upload: malformed boundary");
        buf = buf.subarray(after + 2);
        state = "headers";
      } else if (state === "headers") {
        const end = buf.indexOf(headerEnd);
        if (end < 0) {
          if (buf.length > maxPartHeaderBytes) throw new Error("invalid multipart upload: headers too large");
          break;
        }
        const headerText = buf.subarray(0, end).toString("latin1");
        buf = buf.subarray(end + 4);
        const { name, filename } = parsePartDisposition(headerText);
        if (!found && (name === "file" || name === "backup" || filename !== "")) {
          found = true;
          state = "body";
        } else {
          state = "skip";
        }
      } else {
        const at = buf.indexOf(sep);
        if (at < 0) {
          const keep = sep.length + 2;
          if (buf.length > keep) {
            if (state === "body") appendBody(buf.subarray(0, buf.length - keep));
            buf = buf.subarray(buf.length - keep);
          }
          break;
        }
        if (state === "body") appendBody(buf.subarray(0, at));
        const after = at + sep.length;
        if (buf.length < after + 2) {
          buf = buf.subarray(at);
          break;
        }
        if (buf[after] === 0x2d && buf[after + 1] === 0x2d) {
          state = "done";
          buf = Buffer.alloc(0);
          break;
        }
        if (buf[after] !== 0x0d || buf[after + 1] !== 0x0a) throw new Error("invalid multipart upload: malformed boundary");
        buf = buf.subarray(after + 2);
        state = found ? "done" : "headers";
      }
      if (state === "done") break;
    }
  }
  if (state === "preamble" || state === "headers" || state === "body" || state === "skip") {
    throw new Error("read multipart upload: unexpected EOF");
  }
  if (!found) throw new Error("multipart upload must include a backup file part");
  return written;
}

function parseContentType(raw: string): { mediaType: string; params: Map<string, string> } {
  const [first = "", ...rest] = raw.split(";");
  return { mediaType: first.trim().toLowerCase(), params: parseParams(rest.join(";")) };
}

function parsePartDisposition(headers: string): { name: string; filename: string } {
  for (const line of headers.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    if (line.slice(0, colon).trim().toLowerCase() !== "content-disposition") continue;
    const params = parseParams(line.slice(colon + 1));
    return { name: params.get("name") ?? "", filename: params.get("filename") ?? "" };
  }
  return { name: "", filename: "" };
}

function parseParams(text: string): Map<string, string> {
  const params = new Map<string, string>();
  const pattern = /;\s*([!#$%&'*+\-.^_`|~0-9A-Za-z]+)\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^;\s]*))/g;
  for (const match of `;${text}`.matchAll(pattern)) {
    const value = match[2] !== undefined ? match[2].replace(/\\(.)/g, "$1") : (match[3] ?? "");
    params.set(match[1].toLowerCase(), value);
  }
  return params;
}
