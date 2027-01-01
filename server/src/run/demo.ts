// What `kman demo` runs against its throwaway install: a shared clock starting 9 days back, documentation-range GeoIP,
// a loopback OpenAI-shaped mock upstream, and the story matching cmd/kman/demo_story.go.
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { completeSetup, createSetupToken } from "../admin/browser-auth.ts";
import { createCanary } from "../admin/canaries.ts";
import { listStoredEvents } from "../admin/events.ts";
import { listIncidents } from "../admin/incidents.ts";
import { createKey } from "../admin/keys.ts";
import { Secret } from "../admin/schema.ts";
import type { Admin, Caller } from "../admin/service.ts";
import { addUpstream } from "../admin/upstreams.ts";
import { unknownPlace, type GeoIP } from "../policy/geoip.ts";
import { contains, parseNetwork, plain } from "../token/address.ts";

// How far back the demo's traffic starts: a week of learning plus a day more.
export const demoHistoryMs = 9 * 24 * 60 * 60 * 1000;
export const demoModel = "gpt-5.4";
export const demoHome = "203.0.113";
export const demoAbroad = "198.51.100";

export type GeoLookup = Pick<GeoIP, "hasCountries" | "lookup">;

// Shared clock offset (milliseconds, <= 0) visible across the gateway and control threads. Time only moves forward.
export class DemoClock {
  readonly buffer: SharedArrayBuffer;
  readonly #offset: BigInt64Array;

  constructor(buffer = new SharedArrayBuffer(8), initialOffsetMs?: number) {
    this.buffer = buffer;
    this.#offset = new BigInt64Array(buffer);
    if (initialOffsetMs !== undefined) Atomics.store(this.#offset, 0, BigInt(Math.min(0, Math.trunc(initialOffsetMs))));
  }

  readonly now = (): number => Date.now() + Number(Atomics.load(this.#offset, 0));

  at(atMs: number): void {
    const off = BigInt(Math.min(0, Math.trunc(atMs - Date.now())));
    for (;;) {
      const cur = Atomics.load(this.#offset, 0);
      if (off <= cur || Atomics.compareExchange(this.#offset, 0, cur, off) === cur) return;
    }
  }

  reset(): void {
    Atomics.store(this.#offset, 0, 0n);
  }
}

const demoNetworks = [
  { network: parseNetwork(`${demoHome}.0/24`)!, info: { country: "US", asn: 64500, asOrg: "Example Cloud Inc" } },
  { network: parseNetwork(`${demoAbroad}.0/24`)!, info: { country: "NL", asn: 64510, asOrg: "Example Hosting BV" } },
] as const;

export const demoGeo: GeoLookup = {
  hasCountries: true,
  lookup(address) {
    if (!address) return unknownPlace;
    const bytes = plain(address);
    for (const entry of demoNetworks) {
      if (contains(entry.network, bytes)) return entry.info;
    }
    return unknownPlace;
  },
};

export type DemoUpstream = { readonly port: number; close(): Promise<void> };

const maxMockBodyBytes = 1 << 20;
const mockResponse = JSON.stringify({
  id: "chatcmpl-demo",
  object: "chat.completion",
  model: demoModel,
  choices: [{ index: 0, message: { role: "assistant", content: "This answer comes from kman demo's mock upstream." }, finish_reason: "stop" }],
  usage: { prompt_tokens: 420, completion_tokens: 180, total_tokens: 600 },
});

export async function startDemoUpstream(): Promise<DemoUpstream> {
  const server = http.createServer({ headersTimeout: 10_000 }, (req, res) => {
    let seen = 0;
    req.on("data", (chunk: Buffer) => {
      seen += chunk.length;
      if (seen >= maxMockBodyBytes) req.pause();
    });
    const finish = (close = false) => {
      if (res.writableEnded) return;
      res.writeHead(200, { "Content-Type": "application/json", ...(close && { Connection: "close" }) }).end(mockResponse);
    };
    req.on("end", () => finish(false));
    req.on("error", () => {});
    // If body exceeds the limit we still respond once drained up to the cap and close the connection.
    req.on("pause", () => finish(true));
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  return {
    port: (server.address() as AddressInfo).port,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export type StoryOptions = {
  admin: Admin;
  proxyURL: string;
  mockPort: number;
  clock: DemoClock;
  stop: AbortSignal;
};

type DemoCall = { at: number; secret: string; from: string; client: string };

export async function tellTheStory({ admin, proxyURL, mockPort, clock, stop }: StoryOptions): Promise<void> {
  const owner: Caller = { actor: "owner", clientIP: "127.0.0.1" };
  const end = Date.now();
  clock.at(end - demoHistoryMs);

  try {
    await addUpstream(admin, owner, {
      name: "demo-openai",
      preset: "openai",
      host: "127.0.0.1",
      port: mockPort,
      tls: false,
      credential: { name: "demo-openai", secret: new Secret("sk-demo-this-is-not-a-real-credential-0123456789") },
    });
  } catch (err) {
    throw new Error(`add the demo upstream: ${(err as Error).message}`, { cause: err });
  }

  const keys: Record<string, string> = {};
  for (const name of ["support-bot", "report-job"]) {
    try {
      const created = await createKey(admin, owner, { name, upstream: "demo-openai", credential: "", note: "made by kman demo", tags: [], policy: "" });
      keys[name] = created.secret;
    } catch (err) {
      throw new Error(`create the demo key ${name}: ${(err as Error).message}`, { cause: err });
    }
  }

  let decoySecret: string;
  try {
    const decoy = await createCanary(admin, owner, {
      name: "decoy-env",
      planted: "the .env file of the billing-service repository",
      format: "",
      var: "",
      base_url: `${proxyURL}/v1`,
      tags: [],
      ignore: [],
    });
    decoySecret = decoy.secret;
  } catch (err) {
    throw new Error(`create the demo canary: ${(err as Error).message}`, { cause: err });
  }

  const hours = (h: number) => end - h * 60 * 60 * 1000;
  const baseline: DemoCall[] = [];
  for (let day = 9; day >= 2; day--) {
    const start = day * 24;
    for (let i = 0; i < 6; i++) {
      baseline.push({ at: hours(start - 9 - 2.5 * i), secret: keys["support-bot"], from: `${demoHome}.${10 + (i % 2)}`, client: "openai-python/1.54.3" });
    }
    for (let i = 0; i < 2; i++) {
      baseline.push({ at: hours(start - 1 - i), secret: keys["report-job"], from: `${demoHome}.20`, client: "report-job/2.1.0" });
    }
  }
  baseline.sort((a, b) => a.at - b.at);

  const agent = new http.Agent({ keepAlive: true });
  try {
    await sendCalls(proxyURL, baseline, clock, agent, stop);
    if (stop.aborted) return;
    await waitFor(stop, "the demo's traffic to be stored", () => listStoredEvents(admin, owner, { key: "", kind: "", code: "", before: 0, limit: 1000 }).events.length >= baseline.length);
    if (stop.aborted) return;

    const story: DemoCall[] = [
      { at: hours(23), secret: keys["report-job"], from: `${demoHome}.20`, client: "report-job/2.1.0" },
      { at: hours(22), secret: keys["report-job"], from: `${demoHome}.20`, client: "report-job/2.1.0" },
      { at: hours(20), secret: keys["support-bot"], from: `${demoAbroad}.7`, client: "openai-python/1.54.3" },
      { at: hours(16), secret: keys["support-bot"], from: `${demoHome}.10`, client: "openai-python/1.54.3" },
      { at: hours(12), secret: keys["support-bot"], from: `${demoHome}.11`, client: "openai-python/1.54.3" },
      { at: hours(8), secret: keys["support-bot"], from: `${demoHome}.10`, client: "openai-python/1.54.3" },
      { at: hours(5), secret: keys["support-bot"], from: `${demoHome}.11`, client: "openai-python/1.54.3" },
      { at: hours(3), secret: keys["report-job"], from: `${demoHome}.20`, client: "curl/8.5.0" },
      { at: hours(2), secret: keys["support-bot"], from: `${demoHome}.10`, client: "openai-python/1.54.3" },
      { at: hours(1), secret: keys["support-bot"], from: `${demoHome}.11`, client: "openai-python/1.54.3" },
    ];
    await sendCalls(proxyURL, story, clock, agent, stop);
    if (stop.aborted) return;
    await waitFor(
      stop,
      "the demo's traffic to be stored",
      () => listStoredEvents(admin, owner, { key: "", kind: "", code: "", before: 0, limit: 1000 }).events.length >= baseline.length + story.length,
    );
    if (stop.aborted) return;

    clock.at(end);
    clock.reset();
    await sendCalls(proxyURL, [{ at: Date.now(), secret: decoySecret, from: `${demoAbroad}.77`, client: "curl/8.5.0" }], clock, agent, stop);
    if (stop.aborted) return;
    await waitFor(stop, "the demo's incidents to open", () => listIncidents(admin, owner, { open: true, key: "", before: 0, limit: 50 }).incidents.length >= 3);
    if (stop.aborted) return;
  } finally {
    agent.destroy();
  }

  let setupToken: string;
  try {
    setupToken = (await createSetupToken(admin, owner, "setup")).token;
  } catch (err) {
    throw new Error(`create the demo setup token: ${(err as Error).message}`, { cause: err });
  }
  try {
    await completeSetup(admin, setupToken, randomBytes(32).toString("base64url"), { userAgent: "kman-demo", clientIP: "127.0.0.1" });
  } catch (err) {
    throw new Error(`complete the demo setup: ${(err as Error).message}`, { cause: err });
  }
}

async function sendCalls(proxyURL: string, calls: readonly DemoCall[], clock: DemoClock, agent: http.Agent, stop: AbortSignal): Promise<void> {
  const target = new URL("/v1/chat/completions", proxyURL);
  const body = Buffer.from(JSON.stringify({ model: demoModel, messages: [{ role: "user", content: "Hello from the demo" }] }));
  for (const call of calls) {
    if (stop.aborted) return;
    clock.at(call.at);
    try {
      await postOne(target, call, body, agent, stop);
    } catch (err) {
      if (stop.aborted) return;
      throw new Error(`the demo's request to the proxy: ${(err as Error).message}`, { cause: err });
    }
  }
}

function postOne(target: URL, call: DemoCall, body: Buffer, agent: http.Agent, stop: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      target,
      {
        method: "POST",
        agent,
        timeout: 15_000,
        signal: stop,
        headers: {
          Authorization: `Bearer ${call.secret}`,
          "Content-Type": "application/json",
          "Content-Length": body.length,
          "X-Forwarded-For": call.from,
          "User-Agent": call.client,
        },
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve());
        res.on("error", reject);
      },
    );
    req.on("timeout", () => req.destroy(new Error("request timed out")));
    req.on("error", reject);
    req.end(body);
  });
}

async function waitFor(stop: AbortSignal, what: string, done: () => boolean): Promise<void> {
  const deadline = performance.now() + 30_000;
  for (;;) {
    if (stop.aborted || done()) return;
    if (performance.now() >= deadline) throw new Error(`gave up waiting for ${what}`);
    await new Promise<void>((resolve) => {
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        stop.removeEventListener("abort", onAbort);
        resolve();
      }, 50);
      stop.addEventListener("abort", onAbort, { once: true });
    });
  }
}
