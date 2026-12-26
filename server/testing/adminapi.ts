// The admin API over a bench, called over HTTP as its clients do.
import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { TestContext } from "node:test";
import type { Options } from "../src/admin/service.ts";
import { createAdminToken } from "../src/admin/tokens.ts";
import { adminAPI } from "../src/adminapi/handler.ts";
import type { Handler } from "../src/run/listeners.ts";
import { textLogger, type Logger } from "../src/token/log.ts";
import { bench, owner, type Bench } from "./admin.ts";

export type Reply = { status: number; headers: http.IncomingHttpHeaders; text: string; json: () => unknown };

type Call = (method: string, path: string, body?: string, headers?: http.OutgoingHttpHeaders) => Promise<Reply>;

export const served = async (t: TestContext, handler: Handler): Promise<Call> => caller(await listening(t, handler));

async function listening(t: TestContext, handler: Handler): Promise<number> {
  const answers: Promise<unknown>[] = [];
  const server = http.createServer((req, res) => {
    answers.push(once(res, "close"));
    void handler(req, res);
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  // It waits for each answer to be over, so that what one leaves running, such as a timer, is not left to the next test.
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    await Promise.all(answers);
  });
  return (server.address() as AddressInfo).port;
}

const caller =
  (port: number): Call =>
  async (method, path, body, headers = {}) => {
    const req = http.request({ host: "127.0.0.1", port, method, path, headers, agent: false });
    req.end(body);
    const [res] = (await once(req, "response")) as [http.IncomingMessage];
    let text = "";
    for await (const chunk of res.setEncoding("utf8")) text += chunk;
    return { status: res.statusCode!, headers: res.headers, text, json: () => JSON.parse(text) as unknown };
  };

export type Served = Bench & { call: Call; port: number; secret: string; bearer: http.OutgoingHttpHeaders; logged: string[]; log: Logger };

export async function api(t: TestContext, options?: Partial<Options>): Promise<Served> {
  const b = await bench(t, options);
  const { secret } = await createAdminToken(b.admin, owner, { name: "owner" });
  const logged: string[] = [];
  const log = textLogger((line) => logged.push(line), () => 0);
  const port = await listening(t, adminAPI(b.admin, log));
  return { ...b, secret, bearer: { Authorization: `Bearer ${secret}` }, logged, log, port, call: caller(port) };
}

// The same with a key, which starts working at the bench's first moment, and what names it.
export async function apiWithKey(t: TestContext, options?: Partial<Options>): Promise<Served & { keyId: string; get: (path: string) => Promise<Reply> }> {
  const served = await api(t, options);
  const make = (path: string, body: object) => served.call("POST", `/admin/v1${path}`, JSON.stringify(body), served.bearer);
  await make("/upstreams", { preset: "openai" });
  await make("/credentials", { name: "main", upstream: "openai", secret: "sk-real-secret-12345" });
  const { key } = (await make("/keys", { upstream: "openai", name: "app" })).json() as { key: { id: string } };
  return { ...served, keyId: key.id, get: (path) => served.call("GET", `/admin/v1${path}`, undefined, served.bearer) };
}
