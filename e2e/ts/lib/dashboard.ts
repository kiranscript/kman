// The dashboard's own API, as a browser on this machine uses it.
import assert from "node:assert/strict";
import type { Server } from "./kman.ts";
import { EventStream } from "./events.ts";
import { open, send, type Answer, type Request } from "./http.ts";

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

  /**
   * Opens the setup link kman logged and sets the operator's password, which signs
   * in and confirms it. An admin API on a Unix socket has the dashboard on a port.
   */
  static async setUp(server: Server, password = operatorPassword): Promise<DashboardSession> {
    const [, link] = await server.waitLog(/msg="dashboard setup required" url=(https?:\/\/[^\s"]+\/ui\/setup\/\S+)\r?\n/);
    const addr = server.admin.startsWith("unix:") ? `127.0.0.1:${new URL(link!).port}` : server.admin;
    return DashboardSession.follow(addr, link!, password);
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

  #headers(more: Record<string, string> = {}): Record<string, string> {
    const headers: Record<string, string> = { Host: new URL(this.origin).host, ...more };
    if (this.cookies.size > 0) headers.Cookie = [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
    return headers;
  }

  /** The headers of a request that the dashboard's own page sends to change something. */
  get sameOrigin(): Record<string, string> {
    return { Origin: this.origin, "Sec-Fetch-Site": "same-origin" };
  }

  async request(path: string, req: Request): Promise<Answer> {
    const answer = await send(this.addr, path, { timeout: 15_000, ...req, headers: this.#headers(req.headers) });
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
    const headers = this.sameOrigin;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    return this.request(path, { method: "POST", headers, body: body === undefined ? undefined : JSON.stringify(body) });
  }

  /** post, which must answer 2xx, and its decoded answer. */
  async mustPost<R>(path: string, body?: unknown): Promise<R> {
    const answer = await this.post(path, body);
    assert.ok(answer.status >= 200 && answer.status < 300, `POST ${path} = ${answer.status}: ${answer.body}`);
    return (answer.body === "" ? undefined : JSON.parse(answer.body)) as R;
  }

  /** Follows the dashboard's stream: everything that changes, and with ?feed=1 the request events too. */
  async stream(query = ""): Promise<EventStream> {
    const res = await open(this.addr, `/ui/api/stream${query}`, { headers: this.#headers() });
    assert.equal(res.statusCode, 200, "GET /ui/api/stream");
    return new EventStream(res);
  }

  /** Uploads a backup to be restored, as the dashboard's form does. */
  async restore(backup: Buffer): Promise<Answer> {
    const form = new FormData();
    form.set("file", new Blob([new Uint8Array(backup)]), "kman.backup");
    const upload = new Response(form);
    return this.request("/ui/api/system/restore", {
      method: "POST",
      headers: { ...this.sameOrigin, "Content-Type": upload.headers.get("Content-Type")! },
      body: Buffer.from(await upload.arrayBuffer()),
    });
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
