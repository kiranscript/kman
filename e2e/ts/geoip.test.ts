import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { AdminError, type Schemas } from "./lib/admin.ts";
import { DashboardSession } from "./lib/dashboard.ts";
import { testClient } from "./lib/http.ts";
import { installed } from "./lib/kman.ts";
import { dbipMirror } from "./lib/mmdb.ts";
import { behindKman, wantError, type Proxied } from "./lib/proxied.ts";
import type { MockUpstream } from "./lib/servers.ts";
import { group, type T } from "./lib/suite.ts";
import { eventually, sleep } from "./lib/wait.ts";

/** behindKman, with GeoIP databases loaded by an online update. */
async function behindKmanWithGeoIP(t: T): Promise<Proxied & { mock: MockUpstream }> {
  const p = await behindKman(t, { transcript: "generic-json" });
  const { source } = await dbipMirror(t);
  const dashboard = await DashboardSession.signIn(p.server);
  await dashboard.mustPost("/ui/api/system/geoip/update", { source });
  return p;
}

// These tests' requests come from 127.0.0.1.
group("geoip", (test) => {
  test("a key locked to networks fails from anywhere else", async (t) => {
    const p = await behindKman(t, { transcript: "generic-json" });
    await p.setPolicy({ allowed_cidrs: ["203.0.113.0/24"] });
    wantError(await p.thing(), 403, "address_not_allowed");
    assert.equal(p.mock.requests.length, 0);

    await p.setPolicy({ allowed_cidrs: ["203.0.113.0/24", "127.0.0.0/8"] });
    const allowed = await p.thing();
    assert.equal(allowed.status, 201, allowed.body);
  });

  test("a key locked to countries fails from anywhere else", async (t) => {
    const p = await behindKmanWithGeoIP(t);
    await p.setPolicy({ allowed_countries: ["de"] });
    wantError(await p.thing(), 403, "address_not_allowed");
    assert.equal(p.mock.requests.length, 0);

    await p.setPolicy({ allowed_countries: ["DE", "us"] });
    const allowed = await p.thing();
    assert.equal(allowed.status, 201, allowed.body);
  });

  test("with no database, a country lock is refused where it is set, with what to do", async (t) => {
    const p = await behindKman(t, { transcript: "generic-json" });
    const policy = { allowed_countries: ["US"] };
    await assert.rejects(p.setPolicy(policy), (err) => {
      assert.ok(err instanceof AdminError);
      for (const part of ["country", "geoip", "/ui/settings/geoip"]) assert.ok(err.message.includes(part), err.message);
      return true;
    });
    await assert.rejects(p.api.createKey({ name: "other", upstream: "mock", policy }), AdminError);
    const answer = await p.thing();
    assert.equal(answer.status, 201, `the key must keep its old policy: ${answer.body}`);
  });

  // Taking the databases away while a key is locked to countries must not leave the
  // key unlocked.
  test("kman will not start with a country-locked key and no database", async (t) => {
    const p = await behindKmanWithGeoIP(t);
    await p.setPolicy({ allowed_countries: ["US"] });
    const answer = await p.thing();
    assert.equal(answer.status, 201, answer.body);
    await p.server.kill();

    await rm(join(p.home.dataDir, "geoip"), { recursive: true });
    const { code, stderr } = await p.home.run(["serve"]);
    assert.notEqual(code, 0, "kman started");
    assert.match(stderr, /locked to countries/);
    assert.match(stderr, /country_db/);
  });

  test("kman will not start with a GeoIP database that is not there", async (t) => {
    const home = await installed(t);
    await home.appendConfig(`\ngeoip:\n  country_db: ${join(home.dataDir, "nowhere.mmdb")}\n`);
    const { code, stderr } = await home.run(["serve"]);
    assert.notEqual(code, 0, "kman started");
    assert.match(stderr, /\/ui\/settings\/geoip/);
  });

  test("a GeoIP update goes where it is told, and only when it is told", async (t) => {
    const mirror = await dbipMirror(t);
    const server = await (await installed(t)).serve();
    const dashboard = await DashboardSession.signIn(server);
    assert.equal(mirror.requests(), 0, "kman asked before the update ran");
    await dashboard.mustPost("/ui/api/system/geoip/update", { source: mirror.source });
    const asked = mirror.requests();
    assert.ok(asked > 0, "the update asked the mirror for nothing");
    await sleep(200);
    assert.equal(mirror.requests(), asked, "kman asked again after the update");
  });

  // Its GeoIP lookup, the event writer and the places API, end to end (#84).
  test("a key's places say where it was used from, forwarded and refused", async (t) => {
    const p = await behindKmanWithGeoIP(t);
    const answer = await p.thing();
    assert.equal(answer.status, 201, answer.body);
    await p.setPolicy({ allowed_countries: ["DE"] });
    wantError(await p.thing(), 403, "address_not_allowed");
    await p.api.updateSettings({ expose_client_addresses: true });

    // Events reach the store in batches, every 5 seconds.
    let places: Schemas["Place"][] = [];
    await eventually(
      async () => {
        ({ places } = await p.api.places(p.keyId));
        return (places.length === 4 && places[0]!.requests + places[0]!.refused === 2) || undefined;
      },
      () => `the places never arrived: ${JSON.stringify(places)}`,
    );
    const of = (kind: string) => {
      const { value, label, requests, refused } = places.find((place) => place.kind === kind)!;
      return { value, label, requests, refused };
    };
    assert.deepEqual(of("country"), { value: "US", label: undefined, requests: 1, refused: 1 });
    assert.deepEqual([of("asn").value, of("asn").label], ["64500", "Test Network"]);
    assert.match(of("network").value, /^(127\.0\.0\.0\/24|::\/64)$/);
    assert.deepEqual(of("client"), { value: testClient, label: undefined, requests: 1, refused: 1 });
  });
});
