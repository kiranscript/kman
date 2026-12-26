// The dashboard's own API under /ui/api: signing in, and what is mounted there for a browser that is signed in, such as
// the admin API's routes. It is a transport like adminapi, but the caller is found by a cookie. A browser sends one by
// itself, so what a request tells about the page it comes from is checked first.
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";
import type { TLSSocket } from "node:tls";
import * as auth from "../admin/browser-auth.ts";
import { AdminError, type Code } from "../admin/errors.ts";
import { boolean, encode, object, read, string, type Fields, type Infer, type ObjectSchema } from "../admin/schema.ts";
import type { Admin, Caller } from "../admin/service.ts";
import { answer, readBody } from "../token/http.ts";
import { decodeUTF8, readJSON } from "../token/json.ts";
import type { Logger } from "../token/log.ts";
import { cookieName, isHostOf, isSameOrigin, type Origin } from "./origin.ts";

export type Handler = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;

export type DashboardOptions = {
  origin: Origin;
  admin: Admin;
  log: Logger;
  clientIP: (req: IncomingMessage) => string; // empty when there is none
};

const maxBody = 1 << 20;

// The operations of the admin API that ask for the password again: each could lock the operator out, or send a real key
// somewhere else.
const confirmed = new Set([
  "createAdminToken", "rotateAdminToken", "revokeAdminToken", "updateUpstream", "syncUpstream",
  "removeUpstream", "updateCredential", "removeCredential", "createBackup", "pruneData",
]);

const headers = {
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; form-action 'self'; worker-src 'none'; base-uri 'none'; frame-ancestors 'none'",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "same-origin",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Permissions-Policy": "camera=(), geolocation=(), microphone=(), payment=(), usb=()",
  "Cache-Control": "no-store",
};

const Status = object("Status", { needs_setup: boolean, authenticated: boolean, session: auth.BrowserSession.optional });
const Session = object("Session", { session: auth.BrowserSession });
const Done = object("Done", { ok: boolean });
const Problem = object("Problem", { error: object("ProblemError", { code: string, message: string }) });
const Password = object("Password", { password: string });
const SignIn = object("SignIn", { password: string, remember: boolean });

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

  constructor(options: DashboardOptions) {
    this.#options = options;
  }

  // Serves handler under a prefix below /ui/api, to browsers that are signed in.
  mount(prefix: string, handler: Handler): void {
    this.#mounts.push({ prefix, handler });
  }

  // Finds the caller of a mounted operation, or answers that the password has to be confirmed first.
  readonly authorize = (req: IncomingMessage, res: ServerResponse, { id }: { id: string }): Caller | undefined => {
    const { session, caller } = this.#signedIn.get(req)!;
    if (!confirmed.has(id) || this.#options.admin.options.now() < (session.elevated_until ?? 0)) return caller;
    this.#refuse(req, res, new Refused(403, "step_up_required", "step-up password confirmation is required for this action"));
    return undefined;
  };

  // Serves /ui/api, and leaves every other path to other.
  wrap(other: Handler): Handler {
    return async (req, res) => {
      const path = decoded((req.url ?? "").split("?", 1)[0]);
      if (!isUnder("/ui/api", path)) return other(req, res);
      for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
      try {
        this.#checkSource(req);
        const mounted = this.#mounts.find(({ prefix }) => isUnder(prefix, path));
        if (!mounted) return await this.#serve(req, res, path);
        this.#signedIn.set(req, this.#session(req, res));
        return await mounted.handler(req, res);
      } catch (err) {
        if (req.destroyed && !req.complete) return; // its client has gone
        this.#refuse(req, res, err, path);
      }
    };
  }

  // Refuses a request that this dashboard's own page did not make, as another site can have a browser make one.
  #checkSource(req: IncomingMessage): void {
    const { origin } = this.#options;
    const host = req.headers[":authority"] ?? req.headers.host ?? "";
    if (!isHostOf(origin, String(host))) throw new Refused(421, "misdirected", "request host does not match dashboard origin");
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

  async #serve(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    const { admin, clientIP } = this.#options;
    const client = (): auth.Client => ({ userAgent: req.headers["user-agent"] ?? "", clientIP: clientIP(req) });
    const token = /^\/ui\/api\/auth\/setup\/([^/]+)$/.exec(path)?.[1];
    switch (`${req.method === "HEAD" ? "GET" : req.method} ${token === undefined ? path : "/ui/api/auth/setup/{token}"}`) {
      case "GET /ui/api/auth/status":
        return this.#answer(req, res, Status, this.#status(req));
      case "GET /ui/api/auth/setup/{token}":
        return this.#answer(req, res, auth.SetupToken, auth.checkSetupToken(admin, token!));
      case "POST /ui/api/auth/setup/{token}": {
        const { password } = await bodyOf(Password, req);
        return this.#signIn(req, res, await auth.completeSetup(admin, token!, password, client()));
      }
      case "POST /ui/api/auth/login": {
        const { password, remember } = await bodyOf(SignIn, req);
        return this.#signIn(req, res, await auth.signIn(admin, password, remember, client()));
      }
      case "POST /ui/api/auth/logout":
        await auth.signOut(admin, this.#session(req, res));
        return this.#answer(req, res, Done, { ok: true }, { "Clear-Site-Data": clearSite, "Set-Cookie": this.#cookie("", 0) });
      case "POST /ui/api/auth/step-up": {
        const signedIn = this.#session(req, res);
        const { password } = await bodyOf(Password, req);
        return this.#answer(req, res, Session, current(await auth.stepUp(admin, signedIn, password)));
      }
    }
    this.#session(req, res);
    throw new AdminError("not_found", `no such UI API route: ${req.method} ${path}`);
  }

  #status(req: IncomingMessage): Infer<typeof Status> {
    const { admin, clientIP } = this.#options;
    if (auth.needsSetup(admin)) return { needs_setup: true, authenticated: false };
    try {
      return { needs_setup: false, authenticated: true, ...current(auth.peekSession(admin, this.#cookies(req), clientIP(req))) };
    } catch (err) {
      if (err instanceof AdminError && err.code === "unauthorized") return { needs_setup: false, authenticated: false };
      throw err;
    }
  }

  // The session of a browser that must be signed in. The page goes to the sign-in when it is told that there is none.
  #session(req: IncomingMessage, res: ServerResponse): auth.SignedIn {
    try {
      return auth.checkSession(this.#options.admin, this.#cookies(req), this.#options.clientIP(req));
    } catch (err) {
      if (err instanceof AdminError) res.setHeader("Kman-Session", "ended");
      throw err;
    }
  }

  #signIn(req: IncomingMessage, res: ServerResponse, signedIn: auth.NewlySignedIn): void {
    const maxAge = signedIn.session.remembered ? auth.rememberedLife / 1000 : undefined;
    this.#answer(req, res, Session, current(signedIn), { "Clear-Site-Data": clearSite, "Set-Cookie": this.#cookie(signedIn.cookie, maxAge) });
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
    if (err instanceof auth.RateLimited) res.setHeader("Retry-After", Math.max(1, Math.ceil(err.retryAfterMs / 1000)));
    this.#answer(req, res, Problem, { error: { code, message } }, {}, status);
  }

  #answer<F extends Fields>(req: IncomingMessage, res: ServerResponse, type: ObjectSchema<F>, value: Infer<ObjectSchema<F>>, more: OutgoingHttpHeaders = {}, status = 200): void {
    answer(req, res, status, `${encode(type, value)}\n`, { ...more, "Content-Type": "application/json" });
  }
}

const clearSite = '"cache", "storage"';

const current = ({ session }: auth.SignedIn): Infer<typeof Session> => ({ session: { ...session, current: true } });

const isUnder = (prefix: string, path: string) => path === prefix || path.startsWith(`${prefix}/`);

function decoded(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

async function bodyOf<F extends Fields>(type: ObjectSchema<F>, req: IncomingMessage): Promise<Infer<ObjectSchema<F>>> {
  const invalid = (message: string) => new AdminError("invalid", message);
  const bytes = await readBody(req, maxBody);
  if (!bytes) throw invalid(`request body is over ${maxBody} bytes`);
  const text = decodeUTF8(bytes);
  bytes.fill(0); // it holds a password
  if (text.trim() === "") throw invalid("request body is required");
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
