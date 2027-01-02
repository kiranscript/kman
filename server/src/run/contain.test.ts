// Stopping a leaked key, through the built executable while many apps use it. Nothing here waits for a change to arrive:
// each request that begins once the change is answered must already see it.
import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { administered, json, type Api } from "../../testing/dashboard.ts";
import { install, serve, type Install } from "../../testing/install.ts";
import { exe, type Serving } from "../../testing/kman.ts";

const go = process.env["KMAN_GO_BIN"];
const apps = 64;

type Upstream = { seen: Map<string, number>; port: number; streams: http.ServerResponse[] };

// An upstream that counts its requests by credential, and leaves what asks for a stream open for the test to end.
async function upstream(t: TestContext): Promise<Upstream> {
  const seen = new Map<string, number>();
  const streams: http.ServerResponse[] = [];
  const server = http.createServer((req, res) => {
    const credential = req.headers.authorization ?? "";
    seen.set(credential, (seen.get(credential) ?? 0) + 1);
    if (req.headers["x-stream"] === undefined) return void res.end("ok");
    streams.push(res);
    res.write("first ");
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  t.after(() => server.close().closeAllConnections());
  return { seen, streams, port: (server.address() as AddressInfo).port };
}

type Kman = { home: Install; kman: Serving; api: Api; proxy: string; up: Upstream; create: () => Promise<{ id: string; secret: string }> };

async function start(t: TestContext, file: string): Promise<Kman> {
  const up = await upstream(t);
  const home = install(t, "v0.4.0.db");
  const kman = serve(t, home, [], file);
  const [proxy, api] = [await kman.address("proxy"), await administered(kman)];
  await api("POST", "/upstreams", { name: "local", preset: "openai", host: "127.0.0.1", port: up.port, tls: false, credential: { name: "main", secret: "sk-first-0123456789" } }).then(json);
  json(await api("PATCH", "/settings", { trusted_proxies: ["127.0.0.1"] }));
  const create = async () => {
    const { key, secret } = json<{ key: { id: string }; secret: string }>(await api("POST", "/keys", { upstream: "local" }));
    return { id: key.id, secret };
  };
  return { home, kman, api, proxy, up, create };
}

type Outcome = { began: number; ended: number; at: number; asOf: number; got: string }; // at is ended, by a clock that nobody sets

// An address of its own for each request, as kman slows down one that keeps sending bad keys.
let requests = 0;
const from = () => ({ "X-Forwarded-For": `10.${(++requests >> 16) & 255}.${(requests >> 8) & 255}.${requests & 255}` });

// Many apps that use a secret without a pause. asOf is how many changes had been answered when the request began.
function load(t: TestContext, proxy: string, secret: () => string) {
  const agent = new http.Agent({ keepAlive: true, maxSockets: apps });
  t.after(() => agent.destroy());
  const outcomes: Outcome[] = [];
  let waiting: { upTo: number; resolve: () => void }[] = [];
  let [running, changes] = [true, 0];
  const [host, port] = proxy.split(":");
  const ask = () =>
    new Promise<string>((resolve, reject) => {
      const req = http.get({ host, port, path: "/v1/models", agent, headers: { Authorization: `Bearer ${secret()}`, ...from() } }, (res) => {
        res.resume().on("end", () => resolve(res.statusCode === 200 ? "ok" : `${res.statusCode} ${String(res.headers["x-kman-error"])}`));
      });
      req.on("error", reject);
    });
  const app = async () => {
    while (running) {
      const [asOf, began] = [changes, Date.now()];
      const got = await ask();
      outcomes.push({ began, ended: Date.now(), at: performance.now(), asOf, got });
      for (const { upTo, resolve } of waiting) if (outcomes.length >= upTo) resolve();
      waiting = waiting.filter(({ upTo }) => outcomes.length < upTo);
    }
  };
  const all = Promise.all(Array.from({ length: apps }, app));
  all.catch(() => {});
  // Returns once this many more requests have been answered.
  const more = async (n: number) => {
    const { promise, resolve } = Promise.withResolvers<void>();
    waiting.push({ upTo: outcomes.length + n, resolve });
    await Promise.race([promise, all]);
  };
  return {
    outcomes,
    more,
    changed: () => ++changes,
    stop: async () => {
      running = false;
      await all;
    },
  };
}

const kinds = (outcomes: Outcome[], asOf: number) => [...new Set(outcomes.filter((o) => o.asOf === asOf).map(({ got }) => got))].sort();
const apart = 50; // kman reads a clock of its own, which on Windows is some milliseconds off this one

for (const [name, file] of [["kman", exe], ["the Go kman", go]] as const) {
  const skip = !file && "set KMAN_GO_BIN to kman built from cmd/kman";

  test(`with ${apps} apps at work, each change of a key's state holds from the next request in ${name}`, { skip }, async (t) => {
    const { kman, api, proxy, up, create } = await start(t, file!);
    const { id, secret } = await create();
    const apps = load(t, proxy, () => secret);
    await apps.more(200);
    const after = ["ok"];
    for (let round = 0; round < 10; round++) {
      json(await api("POST", `/keys/${id}/disable`));
      after[apps.changed()] = "403 key_disabled";
      await apps.more(200);
      json(await api("POST", `/keys/${id}/enable`));
      after[apps.changed()] = "ok";
      await apps.more(200);
    }
    json(await api("POST", `/keys/${id}/revoke`));
    after[apps.changed()] = "401 key_revoked";
    await apps.more(200);
    await apps.stop();
    // A request that began before a change may have either answer. Of those that began after it and before the next was
    // asked for, none may.
    for (const [asOf, want] of after.entries()) {
      const next = after[asOf + 1];
      const got = kinds(apps.outcomes, asOf);
      assert.ok(got.includes(want) && got.every((answer) => answer === want || answer === next), `after change ${asOf}: ${got.join(", ")}, want ${want}`);
    }
    assert.deepEqual(kinds(apps.outcomes, after.length - 1), ["401 key_revoked"]);
    assert.equal(up.seen.get("Bearer sk-first-0123456789"), apps.outcomes.filter(({ got }) => got === "ok").length);
    assert.doesNotMatch(kman.log, /level=ERROR/);
  });

  test(`with ${apps} apps at work, a rotated-out secret ends when it is said to in ${name}`, { skip }, async (t) => {
    const { home, kman, api, proxy, create } = await start(t, file!);
    const { id, secret: first } = await create();
    const rotate = async (grace_seconds: number) => json<{ secret: string; previous_valid_until?: string }>(await api("POST", `/keys/${id}/rotate`, { grace_seconds }));
    const secrets = [first];
    const [old, current] = [load(t, proxy, () => first), load(t, proxy, () => secrets.at(-1)!)];
    const rotateAndMark = async (grace: number) => {
      const { secret, previous_valid_until: until } = await rotate(grace);
      secrets.push(secret);
      old.changed();
      current.changed();
      return until === undefined ? undefined : Date.parse(until);
    };
    const replace = async (grace: number) => {
      const until = await rotateAndMark(grace);
      await Promise.all([old.more(200), current.more(200)]);
      return until;
    };
    await old.more(200);
    assert.ok((await replace(3600))! > Date.now()); // both work
    const firstEnds = performance.now();
    await replace(3600); // which ends the first at once, and gives the second a grace
    const second = load(t, proxy, () => secrets[1]);
    await second.more(200);
    const secondEnds = performance.now();
    await replace(0); // which ends the second, though its grace was to go on
    second.changed();
    const third = load(t, proxy, () => secrets[2]);
    await Promise.all([second.more(200), third.more(200)]);
    await Promise.all([second.stop(), third.stop()]);
    const fourthEnds = performance.now() + 2000; // or later
    const until = (await rotateAndMark(3))!; // the fourth, for three seconds more
    const fourth = load(t, proxy, () => secrets[3]);
    const settled = Promise.all([old.more(200), current.more(200)]);
    while (Date.now() <= until + 2 * apart) await fourth.more(20);
    await settled;
    await Promise.all([old, current, fourth].map((apps) => apps.stop()));

    const refused = ["401 invalid_key"];
    // A slow request may begin before one rotation and be answered after the next, which may have ended its secret.
    const answeredBy = (time: number, { outcomes }: typeof old, asOf: number) => kinds(outcomes.filter(({ at }) => at < time), asOf);
    assert.deepEqual([answeredBy(firstEnds, old, 0), answeredBy(firstEnds, old, 1)], [["ok"], ["ok"]]);
    for (const asOf of [2, 3, 4]) assert.deepEqual(kinds(old.outcomes, asOf), refused);
    assert.deepEqual([kinds(second.outcomes, 0).includes("ok"), kinds(second.outcomes, 1)], [true, refused]);
    assert.deepEqual(kinds(third.outcomes, 0), refused);
    // The current secret always works, but for a request that the end of its secret overtook.
    for (const [asOf, end] of [[0, firstEnds], [1, secondEnds], [3, fourthEnds], [4, Infinity]]) assert.deepEqual(answeredBy(end, current, asOf), ["ok"]);
    const [inGrace, past] = [fourth.outcomes.filter(({ ended }) => ended < until - apart), fourth.outcomes.filter(({ began }) => began >= until + apart)];
    assert.ok(inGrace.length > 0 && past.length > 0);
    assert.deepEqual([[...new Set(inGrace.map(({ got }) => got))], [...new Set(past.map(({ got }) => got))]], [["ok"], refused]);

    // No request waits for the store to call a secret retired once its grace has ended, and kman does that by itself.
    const db = new DatabaseSync(path.join(home.data, "kman.db"), { readOnly: true });
    const count = db.prepare("SELECT state, count(*) AS n, count(forget_at) AS kept FROM key_secrets WHERE key_id = ? GROUP BY state ORDER BY state");
    const states = () => count.all(id).map((row) => Object.values(row));
    while (states().some(([state]) => state === "previous")) await api("GET", "/whoami");
    assert.deepEqual(states(), [["current", 1, 0], ["retired", 4, 4]]);
    db.close();
    await kman.stop();
    for (const secret of secrets) assert.ok(!kman.log.includes(secret.split("_")[2]), "the log holds a secret");
  });

  test(`with ${apps} apps at work, a key stops at its expiry in ${name}`, { skip }, async (t) => {
    const { api, proxy, create } = await start(t, file!);
    const { id, secret } = await create();
    const apps = load(t, proxy, () => secret);
    await apps.more(200);
    const { expires_at } = json<{ expires_at: string }>(await api("PATCH", `/keys/${id}`, { ttl_seconds: 1 }));
    const expiry = Date.parse(expires_at);
    while (Date.now() <= expiry + 2 * apart) await apps.more(20);
    await apps.stop();
    const [before, after] = [apps.outcomes.filter(({ ended }) => ended < expiry - apart), apps.outcomes.filter(({ began }) => began >= expiry + apart)];
    assert.ok(before.length > 200 && after.length > 0);
    assert.deepEqual([[...new Set(before.map(({ got }) => got))], [...new Set(after.map(({ got }) => got))]], [["ok"], ["401 key_expired"]]);
  });

  test(`with ${apps} apps at work, a compromised credential and the secrets on it are replaced in one step in ${name}`, { skip }, async (t) => {
    const { api, proxy, up, create } = await start(t, file!);
    const [a, b] = [await create(), await create()];
    const loads = [a, b].map(({ secret }) => load(t, proxy, () => secret));
    await Promise.all(loads.map((apps) => apps.more(200)));
    const { rotated_keys } = json<{ rotated_keys: { key: { id: string }; secret: string }[] }>(await api("POST", "/credentials/main/compromise", { secret: "sk-second-0123456789" }));
    for (const apps of loads) apps.changed();
    await Promise.all(loads.map((apps) => apps.more(200)));
    await Promise.all(loads.map((apps) => apps.stop()));
    for (const { outcomes } of loads) assert.deepEqual([kinds(outcomes, 0).includes("ok"), kinds(outcomes, 1)], [true, ["401 invalid_key"]]);
    assert.deepEqual(new Set(rotated_keys.map(({ key }) => key.id)), new Set([a.id, b.id]));
    const leaked = up.seen.get("Bearer sk-first-0123456789"); // which only requests that had begun before still held
    const renewed = rotated_keys.map(({ secret }) => load(t, proxy, () => secret));
    await Promise.all(renewed.map((apps) => apps.more(100)));
    await Promise.all(renewed.map((apps) => apps.stop()));
    for (const { outcomes } of renewed) assert.deepEqual(kinds(outcomes, 0), ["ok"]);
    assert.equal(up.seen.get("Bearer sk-first-0123456789"), leaked);
  });

  test(`a response that is streaming when its key is stopped goes on to its end in ${name}`, { skip }, async (t) => {
    const { api, proxy, up, create } = await start(t, file!);
    const cases: [string, (id: string) => Promise<unknown>][] = [
      ["disabled", (id) => api("POST", `/keys/${id}/disable`).then(json)],
      ["revoked", (id) => api("POST", `/keys/${id}/revoke`).then(json)],
      ["rotated", (id) => api("POST", `/keys/${id}/rotate`).then(json)],
      ["compromised", () => api("POST", "/credentials/main/compromise", { secret: "sk-second-0123456789" }).then(json)],
    ];
    for (const [what, change] of cases) {
      const { id, secret } = await create();
      const answer = await fetch(`http://${proxy}/v1/models`, { headers: { Authorization: `Bearer ${secret}`, "X-Stream": "1" } });
      const text = answer.body!.pipeThrough(new TextDecoderStream()).getReader();
      assert.equal((await text.read()).value, "first ");
      await change(id);
      const next = await fetch(`http://${proxy}/v1/models`, { headers: { Authorization: `Bearer ${secret}` } });
      assert.ok([401, 403].includes(next.status), what);
      const stream = up.streams.pop()!;
      stream.write("second ");
      assert.equal((await text.read()).value, "second ", what);
      stream.end("last");
      assert.deepEqual([(await text.read()).value, (await text.read()).done], ["last", true], what);
    }
  });
}
