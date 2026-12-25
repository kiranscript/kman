// The dashboard's own API, as a browser on this machine uses it.
import assert from "node:assert/strict";
import type { Server } from "./kman.ts";
import { send, type Answer, type Request } from "./http.ts";

export const operatorPassword = "e2e-owner-password-2026";

/** A browser's session: its cookies, and the origin its requests come from. */
export class DashboardSession {
  /** Where it connects: the name in origin need not resolve. */
  readonly addr: string;
  /** Such as http://kman.localhost:<port>. */
  readonly origin: string;
  readonly cookies = new Map<string, string>();

  constructor(addr: string, origin: string) {
    this.addr = addr;
    this.origin = origin;
  }

  /** Opens the setup link kman logged and sets the operator's password, which signs in and confirms it. */
  static async setUp(server: Server, password = operatorPassword): Promise<DashboardSession> {
    const [, link] = await server.waitLog(/msg="dashboard setup required" url=(https?:\/\/[^\s"]+\/ui\/setup\/\S+)\r?\n/);
    return DashboardSession.follow(server.admin, link!, password);
  }

  /** Sets the operator's password through a setup link, connecting to addr, which signs in and confirms it. */
  static async follow(addr: string, link: string, password = operatorPassword): Promise<DashboardSession> {
    const url = new URL(link);
    const session = new DashboardSession(addr, url.origin);
    await session.mustPost(`/ui/api/auth/setup/${url.pathname.slice("/ui/setup/".length)}`, { password });
    assert.ok(session.sessionCookie, "setup set no dashboard session cookie");
    await session.stepUp(password);
    return session;
  }

  /** Signs in, or sets up an install that nobody has yet, and confirms the password. */
  static async signIn(server: Server, password = operatorPassword): Promise<DashboardSession> {
    const port = server.admin.slice(server.admin.lastIndexOf(":") + 1);
    const session = new DashboardSession(server.admin, `http://kman.localhost:${port}`);
    const status = await session.get("/ui/api/auth/status");
    assert.equal(status.status, 200, status.body);
    if ((JSON.parse(status.body) as { needs_setup: boolean }).needs_setup) return DashboardSession.setUp(server, password);
    await session.mustPost("/ui/api/auth/login", { password });
    await session.stepUp(password);
    return session;
  }

  /** The session cookie's name and value, once signed in. */
  get sessionCookie(): [name: string, value: string] | undefined {
    return [...this.cookies].find(([name]) => /^(__Host-)?kman_session_/.test(name));
  }

  async request(path: string, req: Request): Promise<Answer> {
    const headers: Record<string, string> = { Host: new URL(this.origin).host, ...req.headers };
    if (this.cookies.size > 0) headers.Cookie = [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
    const answer = await send(this.addr, path, { timeout: 15_000, ...req, headers });
    for (const line of answer.headers["set-cookie"] ?? []) {
      const [pair = "", ...attributes] = line.split(/; */);
      const at = pair.indexOf("=");
      if (attributes.some((a) => /^max-age=(0|-.*)$/i.test(a))) this.cookies.delete(pair.slice(0, at));
      else this.cookies.set(pair.slice(0, at), pair.slice(at + 1));
    }
    return answer;
  }

  get(path: string): Promise<Answer> {
    return this.request(path, {});
  }

  /** Posts body as JSON, the way the dashboard's own page does. */
  post(path: string, body?: unknown): Promise<Answer> {
    const headers: Record<string, string> = { Origin: this.origin, "Sec-Fetch-Site": "same-origin" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    return this.request(path, { method: "POST", headers, body: body === undefined ? undefined : JSON.stringify(body) });
  }

  /** post, which must answer 2xx, and its decoded answer. */
  async mustPost<R>(path: string, body?: unknown): Promise<R> {
    const answer = await this.post(path, body);
    assert.ok(answer.status >= 200 && answer.status < 300, `POST ${path} = ${answer.status}: ${answer.body}`);
    return (answer.body === "" ? undefined : JSON.parse(answer.body)) as R;
  }

  /** Confirms the password, as changes that need it ask for. */
  async stepUp(password: string): Promise<void> {
    await this.mustPost("/ui/api/auth/step-up", { password });
  }

  /** Makes an admin token and returns its secret. */
  async mintAdminToken(name: string): Promise<string> {
    const { secret } = await this.mustPost<{ secret: string }>("/ui/api/v1/admin-tokens", { name });
    assert.ok(secret, "the new admin token has no secret");
    return secret;
  }
}
