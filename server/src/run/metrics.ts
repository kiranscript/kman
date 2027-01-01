// Serves what was counted as Prometheus reads it.
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";
import { AdminError } from "../admin/errors.ts";
import type { Admin } from "../admin/service.ts";
import { authenticate } from "../admin/tokens.ts";
import { answer } from "../token/http.ts";
import type { Logger } from "../token/log.ts";
import type { Handler } from "./listeners.ts";

const answerMetrics = (req: IncomingMessage, res: ServerResponse, text: string, headers: OutgoingHttpHeaders = {}) =>
  answer(req, res, 200, text, { ...headers, "Content-Type": "text/plain; version=0.0.4; charset=utf-8" });

const refuse = (req: IncomingMessage, res: ServerResponse, status: number, message: string, headers: OutgoingHttpHeaders = {}) =>
  answer(req, res, status, `${message}\n`, { ...headers, "Content-Type": "text/plain; charset=utf-8", "X-Content-Type-Options": "nosniff" });

export const isRead = ({ method }: IncomingMessage) => method === "GET" || method === "HEAD";
export const pathOf = ({ url = "" }: IncomingMessage) => url.split("?", 1)[0];

// Serves them to who sends an admin token, as the admin API takes one: from no cookie, and from no query parameter.
export const metricsToAdmins =
  (admin: Admin, log: Logger, metrics: () => string): Handler =>
  (req, res) => {
    const secret = /^Bearer (.*)$/s.exec(req.headers.authorization ?? "")?.[1];
    try {
      if (secret !== undefined) {
        authenticate(admin, secret.trim());
        return answerMetrics(req, res, metrics(), { "Cache-Control": "no-store" });
      }
    } catch (err) {
      if (!(err instanceof AdminError)) {
        log.error("metrics: could not check an admin token", { err: err as Error });
        return refuse(req, res, 500, "internal error: see the kman serve log");
      }
    }
    refuse(req, res, 401, "send an admin token as Authorization: Bearer kma_...", { "WWW-Authenticate": 'Bearer realm="kman admin"' });
  };

// Serves them to anyone, and nothing else, for the listener that an operator opts into.
export const metricsToAll =
  (metrics: () => string): Handler =>
  (req, res) => {
    if (pathOf(req) !== "/metrics") return refuse(req, res, 404, "404 page not found");
    if (!isRead(req)) return refuse(req, res, 405, "Method Not Allowed", { Allow: "GET, HEAD" });
    answerMetrics(req, res, metrics());
  };
