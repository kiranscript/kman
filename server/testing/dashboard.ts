// The operator, who follows the setup link of a kman that runs and makes an admin token.
import assert from "node:assert/strict";
import http from "node:http";
import type { Serving } from "./kman.ts";

export type Reply = { status: number; headers: http.IncomingHttpHeaders; body: string };
export type Request = { method?: string; headers?: http.OutgoingHttpHeaders; body?: unknown };

// Connects to address, whatever host the request is for. A body is sent as JSON.
export function request(address: string, path: string, { method = "GET", headers = {}, body }: Request = {}): Promise<Reply> {
  const [host, port] = [address.slice(0, address.lastIndexOf(":")), address.slice(address.lastIndexOf(":") + 1)];
  return new Promise((resolve, reject) => {
    const req = http.request({ host, port, path, method, headers: { "Content-Type": "application/json", ...headers }, agent: false }, (res) => {
      let text = "";
      res.setEncoding("utf8").on("data", (chunk: string) => (text += chunk));
      res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: text }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body));
  });
}

export const password = "correct-horse-battery";

// Sets the operator's password, and returns the secret of a new admin token.
export async function adminToken(kman: Serving, address: string): Promise<string> {
  const [, origin, path] = await kman.logged(/msg="dashboard setup required" url=(http:\/\/[^/]+)\/ui(\/setup\/\S+)\n/);
  const headers: http.OutgoingHttpHeaders = { Host: new URL(origin).host, Origin: origin };
  const post = async (path: string, body?: unknown) => {
    const reply = await request(address, `/ui/api${path}`, { method: "POST", headers, body });
    assert.ok(reply.status < 300, `${path}: ${reply.status} ${reply.body}`);
    return reply;
  };
  headers["Cookie"] = (await post(`/auth${path}`, { password })).headers["set-cookie"]![0].split(";")[0];
  await post("/auth/step-up", { password });
  return (JSON.parse((await post("/v1/admin-tokens", { name: "tester" })).body) as { secret: string }).secret;
}

export type Api = (method: string, path: string, body?: unknown) => Promise<Reply>;

// Calls the admin API of a kman that runs as the token "tester".
export async function administered(kman: Serving): Promise<Api> {
  const address = await kman.address("admin");
  const headers = { Authorization: `Bearer ${await adminToken(kman, address)}` };
  return (method, path, body) => request(address, `/admin/v1${path}`, { method, headers, body });
}

// What an answer holds, which must be a success.
export const json = <T>({ status, body }: Reply): T => {
  assert.ok(status < 300, `${status} ${body}`);
  return JSON.parse(body) as T;
};

// A browser at the dashboard: it is on a page of the origin's, and keeps the cookie it is given.
export class Browser {
  cookie = "";
  readonly origin: string;
  readonly address: string; // where the origin's name leads

  constructor(address: string, origin: string) {
    this.address = address;
    this.origin = origin;
  }

  async ask(method: string, path: string, body?: unknown, more: http.OutgoingHttpHeaders = {}): Promise<Reply> {
    const from: http.OutgoingHttpHeaders = method === "GET" ? {} : { Origin: this.origin };
    const reply = await request(this.address, path, { method, body, headers: { Host: new URL(this.origin).host, "User-Agent": "Test/1", Cookie: this.cookie, ...from, ...more } });
    const set = reply.headers["set-cookie"]?.[0].split(";")[0];
    if (set) this.cookie = set;
    return reply;
  }
}
