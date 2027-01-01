// What the built executable charges and refuses, and what it keeps of that however it ends.
import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, test, type TestContext } from "node:test";
import { adminToken, request } from "../../testing/dashboard.ts";
import type { Answering } from "../../testing/gateway.ts";
import { adoptOpenAI, install, serve, type Install } from "../../testing/install.ts";
import type { Serving } from "../../testing/kman.ts";
import { parse } from "../token/token.ts";

// By the override below, a token in costs a microdollar and one out 2, and at most 1000 come out: a body of 400 bytes
// reserves 100 + 2000.
const body = JSON.stringify({ model: "m", input: "x".repeat(376) });
const reservation = 2100;
const cost = 70; // of 50 tokens in and 10 out
const usage = '{"model":"m","usage":{"prompt_tokens":50,"completion_tokens":10}}';
const answered: Answering = (_req, res) => void res.writeHead(200, { "Content-Type": "application/json", "Content-Length": usage.length }).end(usage);

type Spend = { cost_micro: number; estimated_micro: number; requests: number };

// An install whose keys have these policies, on an upstream that answers this way.
async function metered(t: TestContext, answer: Answering, ...policies: string[]) {
  const server = http.createServer((req, res) => void req.resume().on("end", () => void answer(req, res)));
  await once(server.listen(0, "127.0.0.1", 1024), "listening");
  t.after(() => server.close().closeAllConnections());
  const home = install(t, "v0.4.0.db");
  const secrets = adoptOpenAI(home, { host: "127.0.0.1", port: (server.address() as AddressInfo).port, tls: false }, ...policies);
  inStore(home, (db) => db.exec("INSERT INTO price_overrides VALUES ('install', 'm', 1000000, 2000000, 1000, '{}', 'owner', 1, 1)"));
  return { home, secrets, ids: secrets.map(idOf) };
}

function idOf(secret: string): string {
  const key = parse(secret);
  return "id" in key ? key.id : assert.fail(key.kind);
}

function inStore<T>({ data }: Install, use: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(path.join(data, "kman.db"), { timeout: 5000 });
  try {
    return use(db);
  } finally {
    db.close();
  }
}

const stored = (home: Install, id: string): Spend =>
  inStore(home, (db) => ({ ...db.prepare("SELECT total(cost_micro) AS cost_micro, total(estimated_micro) AS estimated_micro, total(requests) AS requests FROM spend_daily WHERE key_id = ?").get(id) })) as Spend;

// Waits until kman has saved this many of a key's requests, which it does every 5 seconds. Only Windows needs it, before
// kman stops: elsewhere a kman that is asked to stop saves the rest itself, and there it can only be killed.
async function saved(home: Install, id: string, requests: number): Promise<void> {
  while (process.platform === "win32" && stored(home, id).requests < requests) await new Promise((resolve) => setTimeout(resolve, 50));
}

const agent = new http.Agent({ keepAlive: true, maxSockets: 128 });

// Sends a request, and returns its status, or the code kman refuses it with, once the answer has ended. It is "cut" when the
// answer was broken off.
function use(address: string, secret: string, onHead = () => {}): Promise<number | string> {
  const [host, port] = address.split(":");
  return new Promise((resolve) => {
    const headers = { Authorization: `Bearer ${secret}`, "Content-Length": body.length };
    const req = http.request({ host, port, method: "POST", path: "/v1/chat/completions", headers, agent }, (res) => {
      onHead();
      res.resume().on("error", () => {});
      res.on("close", () => resolve(res.complete ? ((res.headers["x-kman-error"] as string) ?? res.statusCode!) : "cut"));
    });
    req.on("error", () => resolve("cut")).end(body);
  });
}

const shown = async (kman: Serving, token: string, id: string) => {
  const reply = await request(await kman.address("admin"), `/admin/v1/keys/${id}`, { headers: { Authorization: `Bearer ${token}` } });
  return (JSON.parse(reply.body) as { spend: { today: Spend & { reserved_micro?: number; cap_micro?: number } } }).spend.today;
};

test("under many requests at once, a key's spend and reservations never pass its cap", { timeout: 60_000 }, async (t) => {
  const cap = 300_000;
  const crowd = 100; // what the first requests wait for, so that this many are in flight at once on any machine
  let [arrived, inFlight, done, worst] = [0, 0, 0, 0];
  let crowded = Promise.withResolvers<void>();
  // The upstream knows what kman must hold: a reservation for each request it has not ended, and what the others cost.
  const answer: Answering = async (req, res) => {
    const n = ++arrived;
    inFlight++;
    worst = Math.max(worst, done + inFlight * reservation);
    if (inFlight === crowd) crowded.resolve();
    await crowded.promise;
    setTimeout(() => {
      inFlight--;
      if (n % 10 === 0) {
        done += reservation; // broken off, with an unknown cost
        res.writeHead(200, { "Content-Type": "text/event-stream" }).write("data: {}\n\n", () => res.destroy());
      } else if (n % 10 === 1) res.writeHead(429).end("{}");
      else {
        done += cost;
        void answered(req, res);
      }
    }, n % 7);
  };
  const { home, secrets, ids } = await metered(t, answer, `{"daily_cap_micro":${cap}}`, `{"monthly_cap_micro":${cap}}`);
  const kman = serve(t, home);
  const [address, token] = [await kman.address("proxy"), await adminToken(kman, await kman.address("admin"))];
  for (const [i, secret] of secrets.entries()) {
    [arrived, done, worst] = [0, 0, 0];
    crowded = Promise.withResolvers();
    const ends = new Map<number | string, number>();
    let over = false;
    const app = async () => {
      for (let refused = 0; refused < 10; ) {
        const end = await use(address, secret);
        ends.set(end, (ends.get(end) ?? 0) + 1);
        if (end === "spend_cap_reached") refused++;
      }
    };
    const watching = (async () => {
      while (!over) {
        const { cost_micro, reserved_micro = 0 } = await shown(kman, token, ids[i]);
        assert.ok(cost_micro + reserved_micro <= cap, `${cost_micro} spent and ${reserved_micro} held`);
      }
    })();
    await Promise.all(Array.from({ length: 128 }, app));
    over = true;
    await watching;
    const { cost_micro, reserved_micro = 0, requests } = await shown(kman, token, ids[i]);
    t.diagnostic(`${arrived} requests reached the upstream, ${JSON.stringify([...ends])}; ${cost_micro} of ${cap} spent`);
    assert.ok(worst <= cap && cost_micro > cap - reservation, `${worst} spent and held at worst`);
    assert.deepEqual([cost_micro, reserved_micro, requests], [done, 0, arrived]);
    await saved(home, ids[i], arrived);
  }
  assert.equal(await kman.stop(), 0);
  for (const id of ids) assert.ok(stored(home, id).cost_micro > cap - reservation);
});

// These two wait on kman's own times, so they do it together.
describe("however kman ends", { concurrency: true }, () => {
  test("a kman that is killed loses only what it had not saved, and what it had counts when it is back", { timeout: 60_000 }, async (t) => {
    const { home, secrets: [secret], ids: [id] } = await metered(t, answered, `{"daily_cap_micro":${reservation + 10 * cost}}`);
    const first = serve(t, home);
    const address = await first.address("proxy");
    for (let i = 0; i < 6; i++) assert.equal(await use(address, secret), 200);
    while (stored(home, id).requests < 6) await new Promise((resolve) => setTimeout(resolve, 50)); // within 5 seconds
    for (let i = 0; i < 3; i++) assert.equal(await use(address, secret), 200);
    first.child.kill("SIGKILL");
    await first.exited;
    const kept = stored(home, id);
    assert.ok(kept.requests === 6 || kept.requests === 9, `${kept.requests} requests are kept`); // a save may have come between
    assert.equal(kept.cost_micro, kept.requests * cost);
    const second = serve(t, home);
    const again = await second.address("proxy");
    for (let i = kept.requests; i <= 10; i++) assert.equal(await use(again, secret), 200);
    assert.equal(await use(again, secret), "spend_cap_reached");
    await saved(home, id, 11);
    assert.equal(await second.stop(), 0);
    assert.deepEqual(stored(home, id), { cost_micro: 11 * cost, estimated_micro: 0, requests: 11 });
  });

  test("a kman that stops charges and saves the requests it lets end, and those it cuts off", { timeout: 60_000, skip: process.platform === "win32" && "it can only be killed there" }, async (t) => {
    const open: http.ServerResponse[] = [];
    const { home, secrets: [ends, cut], ids } = await metered(t, (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" }).write(" ");
      open.push(res);
    }, "{}", "{}");
    const kman = serve(t, home);
    const address = await kman.address("proxy");
    const begun = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const one = use(address, ends, begun[0].resolve);
    await begun[0].promise;
    const other = use(address, cut, begun[1].resolve);
    await begun[1].promise;
    const stopped = kman.stop();
    await kman.logged(/shutting down/);
    open[0].end(usage);
    assert.equal(await one, 200);
    assert.deepEqual([await other, await stopped], ["cut", 0]); // after 10 seconds
    assert.doesNotMatch(kman.log, /could not be saved/);
    assert.deepEqual(stored(home, ids[0]), { cost_micro: cost, estimated_micro: 0, requests: 1 });
    assert.deepEqual(stored(home, ids[1]), { cost_micro: reservation, estimated_micro: reservation, requests: 1 });
  });
});

test("a price override holds from the next request, and after a restart", { timeout: 60_000 }, async (t) => {
  let during = async () => {};
  const { home, secrets: [secret], ids: [id] } = await metered(t, async (req, res) => {
    await during();
    await answered(req, res);
  }, "{}");
  let kman = serve(t, home);
  const token = await adminToken(kman, await kman.address("admin"));
  const api = async (method: string, path: string, change?: object) => {
    const reply = await request(await kman.address("admin"), `/admin/v1${path}`, { method, headers: { Authorization: `Bearer ${token}` }, body: change });
    assert.equal(reply.status, 200, reply.body);
  };
  const spends = async () => {
    const before = (await shown(kman, token, id)).cost_micro;
    assert.equal(await use(await kman.address("proxy"), secret), 200);
    return (await shown(kman, token, id)).cost_micro - before;
  };
  const price = { model: "m", input_micro: 10_000_000, output_micro: 20_000_000, max_output: 1000 };
  during = () => api("PUT", "/price-overrides", price);
  assert.equal(await spends(), cost); // the price when it began
  during = async () => {};
  assert.equal(await spends(), 10 * cost);
  await api("PUT", "/price-overrides", { ...price, upstream: "openai", input_micro: 0 });
  assert.equal(await spends(), 200);
  await kman.stop();
  kman = serve(t, home);
  assert.equal(await spends(), 200);
  await api("DELETE", "/price-overrides?upstream=openai&model=m");
  assert.equal(await spends(), 10 * cost);
});

const go = process.env["KMAN_GO_BIN"];

test("spend goes on from what a Go kman recorded, and back", { skip: !go && "set KMAN_GO_BIN to kman built from cmd/kman", timeout: 60_000 }, async (t) => {
  const { home, secrets: [secret], ids: [id] } = await metered(t, answered, `{"monthly_cap_micro":${reservation + 9 * cost}}`);
  let token = "";
  for (const [i, file] of [go, undefined, go].entries()) {
    const kman = serve(t, home, [], file);
    const address = await kman.address("proxy");
    token ||= await adminToken(kman, await kman.address("admin"));
    const spent = async () => {
      const { cost_micro, requests } = await shown(kman, token, id);
      return [cost_micro, requests];
    };
    assert.deepEqual(await spent(), [3 * i * cost, 3 * i]);
    for (let n = 0; n < 3; n++) assert.equal(await use(address, secret), 200);
    assert.deepEqual(await spent(), [3 * (i + 1) * cost, 3 * (i + 1)]);
    if (i === 2) {
      assert.equal(await use(address, secret), 200);
      assert.equal(await use(address, secret), "spend_cap_reached");
    }
    await saved(home, id, i === 2 ? 10 : 3 * (i + 1));
    assert.equal(await kman.stop(), 0);
  }
  assert.deepEqual(stored(home, id), { cost_micro: 10 * cost, estimated_micro: 0, requests: 10 });
});
