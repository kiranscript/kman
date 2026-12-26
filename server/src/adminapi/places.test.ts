import assert from "node:assert/strict";
import { test } from "node:test";
import { start } from "../../testing/admin.ts";
import { apiWithKey } from "../../testing/adminapi.ts";
import { anEvent } from "../../testing/events.ts";
import { addEvents, dayMs } from "../store/events.ts";
import type { Store } from "../store/store.ts";

const minute = 60_000;
const turnOn = `{"expose_client_addresses":true}`;
const geoip = () => ({ country: true, asn: false });

const know = (store: Store, scope: string, kind: string, value: string, label: string) =>
  store.do((tx) => tx.run("add", "INSERT INTO known_sources (scope, kind, value, label, created_by, created_at, generation) VALUES (?, ?, ?, ?, 'owner', 1, 1)", scope, kind, value, label));

// A home that is known, someone abroad who is refused, and one who has only the key id.
function used(store: Store, keyId: string): void {
  const home = { keyId, clientIP: "203.0.113.9", country: "DE", asn: 3320, asOrg: "Deutsche Telekom", client: "curl/8" };
  store.do((tx) =>
    addEvents(tx, [
      anEvent({ ...home, time: start, costMicro: 5n }),
      anEvent({ ...home, time: start + minute, status: 500 }),
      anEvent({ keyId, time: start + 2 * minute, kind: "blocked", status: 403, blockedCode: "key_disabled", clientIP: "198.51.100.7", country: "BR", client: "none" }),
      anEvent({ keyId, unproven: true, time: start + 3 * minute, kind: "blocked", status: 401, blockedCode: "invalid_key", clientIP: "192.0.2.1", country: "FR", client: "nmap/7" }),
    ]),
  );
  know(store, "", "cidr", "203.0.0.0/16", "the office");
  know(store, keyId, "country", "DE", "home");
  know(store, "another0", "client", "curl/8", "not this key's");
}

test("a key's places are the most recently seen first, with what is known of them and no network until that is turned on", async (t) => {
  const { get, call, bearer, keyId, store } = await apiWithKey(t, { geoip });
  used(store, keyId);
  const [home, abroad] = [`"first_seen":"2026-11-24T09:30:00Z","last_seen":"2026-11-24T09:31:00Z","requests":2,"refused":0`, `"first_seen":"2026-11-24T09:32:00Z","last_seen":"2026-11-24T09:32:00Z","requests":0,"refused":1`];
  const without = `"first_seen":"2026-11-24T09:33:00Z","last_seen":"2026-11-24T09:33:00Z","requests":0,"refused":1,"without_secret":1`;
  assert.equal(
    (await get(`/keys/${keyId}/places`)).text,
    `{"key_id":"${keyId}","places":[` +
      `{"kind":"client","value":"none",${abroad}},{"kind":"country","value":"BR",${abroad}},` +
      `{"kind":"asn","value":"3320","label":"Deutsche Telekom",${home}},{"kind":"client","value":"curl/8",${home}},` +
      `{"kind":"country","value":"DE",${home},"known":[{"id":2,"kind":"country","value":"DE","label":"home"}]},` +
      `{"kind":"client","value":"nmap/7",${without}},{"kind":"country","value":"FR",${without}}` +
      `],"networks_withheld":true,"geoip":{"country":true,"asn":false}}\n`,
  );
  const refused = await get(`/keys/${keyId}/places?kind=network`);
  assert.deepEqual(
    [refused.status, refused.text],
    [409, `{"error":{"code":"conflict","message":"the admin API does not give out networks until you turn client addresses on: turn on expose_client_addresses in Dashboard Settings or PATCH /admin/v1/settings"}}\n`],
  );
  await call("PATCH", "/admin/v1/settings", turnOn, bearer);
  assert.equal(
    (await get(`/keys/${keyId}/places?kind=network`)).text,
    `{"key_id":"${keyId}","places":[{"kind":"network","value":"198.51.100.0/24",${abroad}},` +
      `{"kind":"network","value":"203.0.113.0/24",${home},"known":[{"id":1,"kind":"cidr","value":"203.0.0.0/16","label":"the office"}]},` +
      `{"kind":"network","value":"192.0.2.0/24",${without}}],"geoip":{"country":true,"asn":false}}\n`,
  );
  assert.equal((await get(`/keys/${keyId}/places?kind=planet`)).text, `{"error":{"code":"invalid","message":"kind \\"planet\\" is not one of country, asn, network or client"}}\n`);
  assert.equal((await get("/keys/nope/places")).status, 404);
});

test("a key's callers are those of the last 7 days, told apart by address only when that is turned on", async (t) => {
  const { get, call, bearer, keyId, store, clock } = await apiWithKey(t, { geoip });
  used(store, keyId);
  store.do((tx) => addEvents(tx, [anEvent({ keyId, time: start + minute, clientIP: "203.0.113.10", country: "DE", asn: 3320, client: "curl/8" })]));
  const callers = (address: string[]) => {
    const [abroad, home, second] = address.map((ip) => ip && `"address":"${ip}",`);
    const tail = (requests: number, first: string, last: string) => `"requests":${requests},"refused":0,"first_seen":"2026-11-24T09:${first}:00Z","last_seen":"2026-11-24T09:${last}:00Z"`;
    const at = `{"client":"curl/8","country":"DE","asn":"3320","as_org":"Deutsche Telekom",`;
    const known = (office: string) => `"known":[{"id":2,"kind":"country","value":"DE","label":"home"}${office}]}`;
    const office = `,{"id":1,"kind":"cidr","value":"203.0.0.0/16","label":"the office"}`;
    return [
      `{"client":"none","country":"BR",${abroad}"requests":0,"refused":1,"first_seen":"2026-11-24T09:32:00Z","last_seen":"2026-11-24T09:32:00Z"}`,
      ...(home ? [`${at}${second}${tail(1, "31", "31")},${known(office)}`, `${at}${home}${tail(2, "30", "31")},${known(office)}`] : [`${at}${tail(3, "30", "31")},${known("")}`]),
    ].join(",");
  };
  assert.equal(
    (await get(`/keys/${keyId}/callers`)).text,
    `{"key_id":"${keyId}","since":"2026-11-17T09:30:00Z","callers":[${callers(["", "", ""])}],"total":2,"addresses_withheld":true,"geoip":{"country":true,"asn":false}}\n`,
  );
  await call("PATCH", "/admin/v1/settings", turnOn, bearer);
  assert.equal(
    (await get(`/keys/${keyId}/callers`)).text,
    `{"key_id":"${keyId}","since":"2026-11-17T09:30:00Z","callers":[${callers(["198.51.100.7", "203.0.113.9", "203.0.113.10"])}],"total":3,"geoip":{"country":true,"asn":false}}\n`,
  );
  clock.now = start + 8 * dayMs;
  const later = (await get(`/keys/${keyId}/callers`)).json() as { callers: unknown[]; total: number };
  assert.deepEqual([later.callers, later.total], [[], 0]);
  assert.equal((await get("/keys/nope/callers")).status, 404);
});

test("the addresses a key was used from are given once that is turned on, and what else is not", async (t) => {
  const { get, call, bearer, keyId, store } = await apiWithKey(t);
  used(store, keyId);
  for (const id of [keyId, "nope"]) {
    const { status, text } = await get(`/keys/${id}/clients`);
    assert.equal(status, 409);
    assert.equal(text, `{"error":{"code":"conflict","message":"the admin API does not give out client addresses until you turn that on: turn on expose_client_addresses in Dashboard Settings or PATCH /admin/v1/settings"}}\n`);
  }
  await call("PATCH", "/admin/v1/settings", turnOn, bearer);
  assert.equal(
    (await get(`/keys/${keyId}/clients`)).text,
    `{"key_id":"${keyId}","clients":[` +
      `{"address":"198.51.100.7","requests":0,"blocked":1,"first_seen":"2026-11-24T09:32:00Z","last_seen":"2026-11-24T09:32:00Z","country":"BR","cost_micro":0},` +
      `{"address":"203.0.113.9","requests":2,"blocked":0,"first_seen":"2026-11-24T09:30:00Z","last_seen":"2026-11-24T09:31:00Z","country":"DE","asn":3320,"cost_micro":5,"unmetered_requests":1}],"total":2}\n`,
  );
  assert.equal((await get("/keys/nope/clients")).status, 404);
});

test("no known source names a canary's places", async (t) => {
  const { get, keyId, store } = await apiWithKey(t);
  used(store, keyId);
  store.do((tx) => tx.run("plant", "UPDATE virtual_keys SET kind = 'canary' WHERE key_id = ?", keyId));
  for (const what of ["places", "callers"]) assert.ok(!(await get(`/keys/${keyId}/${what}`)).text.includes("known"));
});
