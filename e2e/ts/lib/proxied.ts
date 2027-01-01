// kman in front of a mock upstream, and an app's virtual key on it.
import assert from "node:assert/strict";
import { header, bearer, send, type Answer, type Request } from "./http.ts";
import { sentinel, type AdminClient, type Schemas } from "./admin.ts";
import { serveWithAdmin, type Home, type Server } from "./kman.ts";
import { MockUpstream } from "./servers.ts";
import type { T } from "./suite.ts";
import { eventually } from "./wait.ts";

/** Checks that an answer is kman's own error with this status and code. */
export function wantError(answer: Answer, status: number, code: string): void {
  const got = `${answer.status}, X-Kman-Error ${JSON.stringify(header(answer, "X-Kman-Error"))}:\n${answer.body}`;
  assert.deepEqual([answer.status, header(answer, "X-Kman-Error")], [status, code], `the response is ${got}`);
  const { error } = JSON.parse(answer.body) as { error: { message: string; type: string; code: string } };
  assert.equal(error.code, code, `the body is not an OpenAI-shaped error with code ${code}: ${got}`);
  assert.ok(error.message && error.type, `the body is not an OpenAI-shaped error: ${got}`);
}

export const chatRequest = `{"model":"gpt-4o-mini","messages":[{"role":"user","content":"Say hello"}]}`;

/**
 * What a request with this body reserves at the prices setPrices sets: a token for
 * every 4 bytes of it, and the most output a response can run to.
 */
export function reservationFor(body: string): number {
  return Math.ceil(Buffer.byteLength(body) / 4) + 2000;
}

export class Proxied {
  readonly home: Home;
  readonly keyId: string;
  /** The virtual key. */
  readonly secret: string;
  server: Server;
  api: AdminClient;

  constructor(from: { home: Home; server: Server; api: AdminClient }, key: Schemas["CreatedKey"]) {
    this.home = from.home;
    this.server = from.server;
    this.api = from.api;
    this.keyId = key.key.id;
    this.secret = key.secret;
  }

  /** Sends a request to the proxy listener with the virtual key as a bearer token. */
  send(method: string, path: string, body?: Request["body"]): Promise<Answer> {
    return send(this.server.proxy, path, { method, body, headers: bearer(this.secret) });
  }

  /** The request the generic-json transcripts expect, with the key or another secret. */
  thing(secret = this.secret): Promise<Answer> {
    return send(this.server.proxy, "/v1/things", { method: "POST", body: "{}", headers: bearer(secret) });
  }

  chat(body = chatRequest): Promise<Answer> {
    return this.send("POST", "/v1/chat/completions", body);
  }

  async setPolicy(policy: Record<string, unknown>): Promise<void> {
    await this.api.updateKey(this.keyId, { policy });
  }

  /**
   * Prices models so that what a test expects doesn't move with the price data: an
   * input token costs 1 µ$, an output token 2 µ$, and a response can run to 1000 of
   * them.
   */
  async setPrices(...models: string[]): Promise<void> {
    for (const model of models) {
      await this.api.setPriceOverride({ upstream: "mock", model, input_micro: 1_000_000, output_micro: 2_000_000, max_output: 1000 });
    }
  }

  /** The key, with its spend. */
  async key(): Promise<Schemas["Key"] & { spend: Schemas["KeySpend"] }> {
    const key = await this.api.getKey(this.keyId);
    assert.ok(key.spend, `the key shows no spend: ${JSON.stringify(key)}`);
    return { ...key, spend: key.spend };
  }

  /**
   * Waits for this many requests to be settled, which happens as kman finishes with
   * each, a moment after the app has the last of the response.
   */
  async settled(requests: number): Promise<Schemas["Key"] & { spend: Schemas["KeySpend"] }> {
    let key = await this.key();
    return eventually(
      async () => {
        key = await this.key();
        return key.spend.today.requests >= requests && key.spend.today.reserved_micro === 0 ? key : undefined;
      },
      () => `the spend never settled: ${JSON.stringify(key.spend)}`,
      { timeout: 5000 },
    );
  }

  /** Restarts kman on the same install. The running one must have been stopped. */
  async restart(): Promise<void> {
    this.server = await this.home.serve();
    this.api = await this.home.admin(this.server);
  }
}

/**
 * kman in front of a mock upstream, which is named mock, with the key my-app on it.
 * It is a fresh install, unless home is one that a test has set up.
 */
export async function behindKman(
  t: T,
  { transcript, profile, home }: { transcript?: string; profile?: "openai" | "anthropic"; home?: Home } = {},
): Promise<Proxied & { mock: MockUpstream }> {
  const [running, mock] = await Promise.all([serveWithAdmin(t, home), MockUpstream.start(t, transcript)]);
  // Asking a stream for its usage is what the openai preset does.
  await running.api.addPlainUpstream("mock", mock.host, mock.port, { profile, inject_usage: profile === "openai" ? true : undefined });
  const key = await running.api.createKey({ name: "my-app", upstream: "mock" });
  return Object.assign(new Proxied(running, key), { mock });
}

/** Checks that a request reached the upstream with its credential, once, as a bearer token. */
export function wantCredential(req: { headers: NodeJS.Dict<string[]> }, credential = sentinel): void {
  assert.deepEqual(req.headers.authorization, [`Bearer ${credential}`]);
}
