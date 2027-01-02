// The dashboard's transport: its pages under /ui, and its own API under /ui/api. That one is for signing in, and for what
// is mounted there for a browser that is signed in, such as the admin API's routes. It is a transport like adminapi, but
// the caller is found by a cookie. A browser sends one by itself, so what a request tells about the page it comes from is
// checked first.
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";
import type { TLSSocket } from "node:tls";
import * as auth from "../admin/browser-auth.ts";
import { AdminError, type Code } from "../admin/errors.ts";
import { boolean, encode, int, object, read, string, type Fields, type Infer, type ObjectSchema } from "../admin/schema.ts";
import type { Admin, Caller } from "../admin/service.ts";
import { answer, readBody } from "../token/http.ts";
import { decodeUTF8, readJSON } from "../token/json.ts";
import type { Logger } from "../token/log.ts";
import { clearSite, headers } from "./headers.ts";
import { cookieName, hostOf, isHostOf, isSameOrigin, type Origin } from "./origin.ts";
import { servePage, type File } from "./pages.ts";
import { Streams, type Browser } from "./stream.ts";

export type Handler = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;

export type DashboardOptions = {
  origin: Origin;
  admin: Admin;
  log: Logger;
  clientIP: (req: IncomingMessage) => string; // empty when there is none
  file: File;
};

const maxBody = 1 << 20;

// The operations of the admin API that ask for the password again: each could lock the operator out, or send a real key
// somewhere else.
const confirmed = new Set([
  "createAdminToken", "rotateAdminToken", "revokeAdminToken", "updateUpstream", "syncUpstream",
  "removeUpstream", "updateCredential", "removeCredential", "createBackup", "pruneData",
  "restoreDatabase", "rekeyMasterKey",
]);

const Status = object("Status", { needs_setup: boolean, authenticated: boolean, demo: boolean.omitempty, session: auth.BrowserSession.optional });
const Session = object("Session", { session: auth.BrowserSession });
const Done = object("Done", { ok: boolean });
const Revoked = object("Revoked", { revoked: int });
const Problem = object("Problem", { error: object("ProblemError", { code: string, message: string }) });
const Password = object("Password", { password: string });
const SignIn = object("SignIn", { password: string, remember: boolean });
const NewPassword = object("NewPassword", { current_password: string, new_password: string });

// A request that is refused before any command runs, with a code of this API's own.
class Refused extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    [this.status, this.code] = [status, code];
  }
}

const statuses: Record<Code, number> = { invalid: 400, not_found: 404, conflict: 409, unauthorized: 401, rate_limited: 429 };

export class Dashboard {
  readonly #options: DashboardOptions;
  readonly #mounts: { prefix: string; handler: Handler }[] = [];
  readonly #signedIn = new WeakMap<IncomingMessage, auth.SignedIn>(); // of requests to what is mounted
  readonly #streams = new Streams();

  constructor(options: DashboardOptions) {
    this.#options = options;
  }

  // Headers that clear the browser's session cookie and cached site data (after logout or restore).
  signedOutHeaders(): OutgoingHttpHeaders {
    return this.#signedOut();
  }

  // Serves handler under a prefix below /ui/api, to browsers that are signed in.
  mount(prefix: string, handler: Handler): void {
    this.#mounts.push({ prefix, handler });
  }

  // Ends the streams that are open, and refuses more. Call it before the listeners close.
  stopStreams(): void {
    this.#streams.stop();
  }

  // Finds the caller of a mounted operation, or answers that the password has to be confirmed first.
  readonly authorize = (req: IncomingMessage, res: ServerResponse, { id }: { id: string }): Caller | undefined => {
    const signedIn = this.#signedIn.get(req)!;
    try {
      if (confirmed.has(id)) this.#checkConfirmed(signedIn);
      return signedIn.caller;
    } catch (err) {
      this.#refuse(req, res, err);
      return undefined;
    }
  };

  // Serves /ui, and leaves every other path to other.
  wrap(other: Handler): Handler {
    return async (req, res) => {
      const path = decoded((req.url ?? "").split("?", 1)[0]);
      const isWorker = /^script$/i.test(String(req.headers["service-worker"]));
      if (!isWorker && !isUnder("/ui", path)) return other(req, res);
      for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
      if (isWorker) return this.#removeWorker(req, res);
      if (!isUnder("/ui/api", path)) return servePage(req, res, path, this.#options.origin, this.#options.file);
      try {
        this.#checkSource(req);
        const mounted = this.#mounts.find(({ prefix }) => isUnder(prefix, path));
        if (!mounted) return await this.#serve(req, res, path);
        this.#signedIn.set(req, this.#session(req));
        return await mounted.handler(req, res);
      } catch (err) {
        if (req.destroyed && !req.complete) return; // its client has gone
        this.#refuse(req, res, err, path);
      }
    };
  }

  // Answers a browser that looks for a new version of a service worker, which another server at this address left. One goes
  // on answering for its address until it is removed.
  #removeWorker(req: IncomingMessage, res: ServerResponse): void {
    this.#options.log.info("dashboard request", { route: "service-worker" });
    answer(req, res, 200, unregister, { "Content-Type": "text/javascript; charset=utf-8", "Service-Worker-Allowed": "/" });
  }

  // Refuses a request that this dashboard's own page did not make, as another site can have a browser make one.
  #checkSource(req: IncomingMessage): void {
    const { origin } = this.#options;
    if (!isHostOf(origin, hostOf(req))) throw new Refused(421, "misdirected", "request host does not match dashboard origin");
    const foreign = () => new Refused(403, "forbidden", "cross-origin request refused");
    const site = req.headers["sec-fetch-site"] ?? "";
    if (!["", "same-origin", "none"].includes(String(site))) throw foreign();
    const from = req.headers.origin ?? "";
    if (from !== "") {
      if (!isSameOrigin(origin, from)) throw foreign();
    } else if (!["GET", "HEAD", "OPTIONS"].includes(req.method!) && origin.scheme === "https" && !(req.socket as TLSSocket).encrypted) {
      // Only the header could tell that the browser came to the proxy by HTTPS.
      throw foreign();
    }
  }

  #checkConfirmed({ session }: auth.SignedIn): void {
    if (this.#options.admin.options.now() < (session.elevated_until ?? 0)) return;
    throw new Refused(403, "step_up_required", "step-up password confirmation is required for this action");
  }

  async #serve(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    const { admin, log, clientIP } = this.#options;
    const client = (): auth.Client => ({ userAgent: req.headers["user-agent"] ?? "", clientIP: clientIP(req) });
    const [, area, last = ""] = /^\/ui\/api\/auth\/(setup|sessions)\/([^/]+)$/.exec(path) ?? [];
    const method = req.method === "HEAD" ? "GET" : req.method;
    switch (`${method} ${area === "setup" || (area === "sessions" && method === "DELETE") ? `/ui/api/auth/${area}/{}` : path}`) {
      case "GET /ui/api/auth/status":
        return this.#answer(req, res, Status, this.#status(req));
      case "GET /ui/api/auth/setup/{}":
        return this.#answer(req, res, auth.SetupToken, auth.checkSetupToken(admin, last));
      case "POST /ui/api/auth/setup/{}": {
        const { password } = await bodyOf(Password, req);
        return this.#signIn(req, res, await auth.completeSetup(admin, last, password, client()));
      }
      case "POST /ui/api/auth/login": {
        const { password, remember } = await bodyOf(SignIn, req);
        return this.#signIn(req, res, await auth.signIn(admin, password, remember, client()));
      }
      case "POST /ui/api/auth/demo":
        return this.#signIn(req, res, await auth.demoSession(admin, client()));
      case "POST /ui/api/auth/logout":
        await auth.signOut(admin, this.#session(req));
        return this.#answer(req, res, Done, { ok: true }, this.#signedOut());
      case "GET /ui/api/auth/sessions":
        return this.#answer(req, res, auth.BrowserSessionList, auth.listSessions(admin, this.#session(req)));
      case "DELETE /ui/api/auth/sessions/{}": {
        const { session, caller } = this.#session(req);
        return this.#answer(req, res, auth.BrowserSession, await auth.revokeSession(admin, caller, last), last === session.id ? this.#signedOut() : {});
      }
      case "POST /ui/api/auth/sessions/revoke-all":
        return this.#answer(req, res, Revoked, { revoked: await auth.revokeAllSessions(admin, this.#session(req).caller) }, this.#signedOut());
      case "POST /ui/api/auth/step-up": {
        const signedIn = this.#session(req);
        const { password } = await bodyOf(Password, req);
        return this.#answer(req, res, Session, current(await auth.stepUp(admin, signedIn, password)));
      }
      case "POST /ui/api/auth/password": {
        const signedIn = this.#session(req);
        this.#checkConfirmed(signedIn);
        const { current_password, new_password } = await bodyOf(NewPassword, req);
        await auth.changePassword(admin, signedIn, current_password, new_password);
        return this.#answer(req, res, Done, { ok: true });
      }
      case "GET /ui/api/stream": {
        const browser = this.#browser(req);
        if (req.method === "HEAD") {
          auth.peekSession(admin, browser.cookies, browser.clientIP);
          res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
          res.end();
          return;
        }
        return this.#streams.serve(res, admin, log, browser, new URLSearchParams((req.url ?? "").replace(/^[^?]*/, "")));
      }
    }
    this.#session(req);
    throw new AdminError("not_found", `no such UI API route: ${req.method} ${path}`);
  }

  #status(req: IncomingMessage): Infer<typeof Status> {
    const { admin } = this.#options;
    const [needs_setup, demo] = [auth.needsSetup(admin), admin.options.demo ?? false];
    if (needs_setup && !demo) return { needs_setup, authenticated: false, demo };
    try {
      const { cookies, clientIP } = this.#browser(req);
      return { needs_setup, authenticated: true, demo, ...current(auth.peekSession(admin, cookies, clientIP)) };
    } catch (err) {
      if (err instanceof auth.SessionEnded) return { needs_setup, authenticated: false, demo };
      throw err;
    }
  }

  // The session of a browser that must be signed in.
  #session(req: IncomingMessage): auth.SignedIn {
    const { cookies, clientIP } = this.#browser(req);
    return auth.checkSession(this.#options.admin, cookies, clientIP);
  }

  #browser(req: IncomingMessage): Browser {
    return { cookies: this.#cookies(req), clientIP: this.#options.clientIP(req) };
  }

  #signIn(req: IncomingMessage, res: ServerResponse, signedIn: auth.NewlySignedIn): void {
    const maxAge = signedIn.session.remembered ? auth.rememberedLife / 1000 : undefined;
    this.#answer(req, res, Session, current(signedIn), { ...clearSite, "Set-Cookie": this.#cookie(signedIn.cookie, maxAge) });
  }

  #signedOut(): OutgoingHttpHeaders {
    return { ...clearSite, "Set-Cookie": this.#cookie("", 0) };
  }

  // Every value sent under the session cookie's name: another install's page may have set one too.
  #cookies(req: IncomingMessage): string[] {
    const name = `${cookieName(this.#options.origin)}=`;
    const pairs = (req.headers.cookie ?? "").split(";").map((pair) => pair.trim());
    return pairs.filter((pair) => pair.startsWith(name)).map((pair) => pair.slice(name.length));
  }

  #cookie(value: string, maxAge: number | undefined): string {
    const { origin } = this.#options;
    return `${cookieName(origin)}=${value}; Path=/${maxAge === undefined ? "" : `; Max-Age=${maxAge}`}; HttpOnly${origin.scheme === "https" ? "; Secure" : ""}; SameSite=Strict`;
  }

  #refuse(req: IncomingMessage, res: ServerResponse, err: unknown, route = ""): void {
    const { log } = this.#options;
    let [status, code, message] = [500, "internal", "internal error"];
    if (err instanceof Refused) [status, code, message] = [err.status, err.code, err.message];
    else if (err instanceof AdminError) [status, code, message] = [statuses[err.code], err.code, err.message];
    else log.error("ui api request failed", { route: route.replace(/(?<=\/auth\/setup\/).+/, "{token}"), err: err as Error });
    if (err instanceof auth.SessionEnded) res.setHeader("Kman-Session", "ended"); // the page goes to the sign-in
    if (err instanceof auth.RateLimited) res.setHeader("Retry-After", Math.max(1, Math.ceil(err.retryAfterMs / 1000)));
    this.#answer(req, res, Problem, { error: { code, message } }, {}, status);
  }

  // Answers a request with JSON, using the dashboard's standard error formatting on failure.
  sendJSON<F extends Fields>(req: IncomingMessage, res: ServerResponse, type: ObjectSchema<F>, value: Infer<ObjectSchema<F>>, more: OutgoingHttpHeaders = {}, status = 200): void {
    this.#answer(req, res, type, value, more, status);
  }

  sendError(req: IncomingMessage, res: ServerResponse, err: unknown, route = ""): void {
    this.#refuse(req, res, err, route);
  }

  #answer<F extends Fields>(req: IncomingMessage, res: ServerResponse, type: ObjectSchema<F>, value: Infer<ObjectSchema<F>>, more: OutgoingHttpHeaders = {}, status = 200): void {
    answer(req, res, status, `${encode(type, value)}\n`, { ...more, "Content-Type": "application/json" });
  }
}

const unregister = `self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(self.registration.unregister()));
`;

const current = ({ session }: auth.SignedIn): Infer<typeof Session> => ({ session: { ...session, current: true } });

const isUnder = (prefix: string, path: string) => path === prefix || path.startsWith(`${prefix}/`);

function decoded(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

export async function bodyOf<F extends Fields>(type: ObjectSchema<F>, req: IncomingMessage, required = true): Promise<Infer<ObjectSchema<F>>> {
  const invalid = (message: string) => new AdminError("invalid", message);
  const bytes = await readBody(req, maxBody);
  if (!bytes) throw invalid(`request body is over ${maxBody} bytes`);
  const text = decodeUTF8(bytes);
  bytes.fill(0); // it holds a password
  if (text.trim() === "") {
    if (!required) return type.codec.zero();
    throw invalid("request body is required");
  }
  let body: Infer<ObjectSchema<F>>;
  let rest: string;
  try {
    const { value, end } = readJSON(text);
    body = read(type, value);
    rest = text.slice(end);
  } catch (err) {
    throw invalid(`invalid request body: ${(err as Error).message}`);
  }
  if (rest.trim() !== "") throw invalid("request body holds more than one JSON value");
  return body;
}
