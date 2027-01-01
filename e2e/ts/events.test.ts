import assert from "node:assert/strict";
import type { Schemas } from "./lib/admin.ts";
import { bearer, send, testClient } from "./lib/http.ts";
import { installed } from "./lib/kman.ts";
import { geoipConfig } from "./lib/mmdb.ts";
import { behindKman } from "./lib/proxied.ts";
import { group, windows } from "./lib/suite.ts";
import { eventually } from "./lib/wait.ts";

const loopback = /^(127\.0\.0\.1|::1)$/;

group("events", (test) => {
  test("the event stream shows requests as they happen, and addresses only once they are turned on", async (t) => {
    const home = await installed(t);
    const here = ["127.0.0.0/8", "::1/128"].map((network) => ({ network, country: "US", asn: 64500 }));
    await home.appendConfig(await geoipConfig(t, here));
    const p = await behindKman(t, { transcript: "generic-json-twice", home });
    const stream = await p.api.streamEvents();

    // A forwarded request of a named key, with where it came from.
    const answer = await p.send("POST", "/v1/things?api_key=sk-leaked", `{"name":"x"}`);
    assert.equal(answer.status, 201, answer.body);
    const forwarded = await stream.next();
    const { operation, kind, key_name, key_id, status, country, asn, asn_label, client } = forwarded;
    assert.deepEqual(
      { operation, kind, key_name, key_id, status, country, asn, asn_label },
      { operation: "POST /v1/things", kind: "forwarded", key_name: "my-app", key_id: p.keyId, status: 201, country: "US", asn: 64500, asn_label: "Test Network" },
    );
    // Shown with client addresses off, for it is a program and not a person.
    assert.equal(client, testClient);
    assert.deepEqual([forwarded.client_address, forwarded.client_address_withheld], [undefined, true]);

    // A key that does not exist: probing, which shows with no key. Its client, reduced
    // to a product and a major version, tells probing apart by what it comes from.
    const bad = `kmn_zzzzzzzz_${"z".repeat(49)}`;
    const scanner = { ...bearer(bad), "User-Agent": "python-requests/2.31.0 (scanner; probe@example.com)" };
    assert.equal((await send(p.server.proxy, "/v1/things", { method: "POST", headers: scanner, body: "{}" })).status, 401);
    const wantProbe = (e: Schemas["Event"]) =>
      assert.deepEqual(
        [e.kind, e.refusal_code, e.unidentified_key, e.key_id, e.status, e.client, e.client_address],
        ["refused", "invalid_key", true, undefined, 401, "python-requests/2", undefined],
      );
    wantProbe(await stream.next());

    // The list reads the store, which the writer fills every 5 seconds.
    let page: Schemas["EventPage"] | undefined;
    const all = await eventually(
      async () => {
        page = await p.api.events();
        return page.events.length >= 2 ? page : undefined;
      },
      () => `the list of events never held both: ${JSON.stringify(page)}`,
    );
    assert.equal(all.events.length, 2);
    wantProbe(all.events.find((e) => e.kind === "refused")!);
    const listed = all.events.find((e) => e.kind === "forwarded");
    assert.deepEqual(
      [listed?.key_name, listed?.client, listed?.asn, listed?.asn_label, listed?.operation],
      ["my-app", testClient, 64500, "Test Network", "POST /v1/things"],
    );
    const refused = await p.api.events({ kind: "refused" });
    assert.equal(refused.events.length, 1);
    wantProbe(refused.events[0]);
    assert.equal(all.client_addresses_withheld, true);
    for (const text of [JSON.stringify(all), stream.text]) {
      for (const leak of ["api_key", "sk-leaked", "127.0.0.1", "::1", p.secret, bad, "scanner", "probe@example.com", "python-requests/2.31"]) {
        assert.ok(!text.includes(leak), `the events hold ${leak}:\n${text}`);
      }
    }

    // With client addresses on, a new follower shows where the request came from.
    await p.api.updateSettings({ expose_client_addresses: true });
    const second = await p.api.streamEvents({ key: p.keyId });
    assert.equal((await p.thing()).status, 201);
    const shown = await second.next();
    assert.match(shown.client_address ?? "", loopback);
    assert.ok(!shown.client_address_withheld, JSON.stringify(shown));

    // A follower that leaves is no trouble to kman, nor to the others.
    stream.close();
    await stream.ended;
    await p.api.disableKey(p.keyId);
    assert.equal((await p.thing()).status, 403);
    assert.equal((await second.next()).refusal_code, "key_disabled");
    assert.doesNotMatch(p.server.logs, /level=ERROR/);
  });

  test("kman stops while a client follows the events, without waiting for it", async (t) => {
    if (windows) t.skip("Windows cannot send SIGTERM to another process");
    const p = await behindKman(t, { transcript: "generic-json" });
    const stream = await p.api.streamEvents();
    await p.thing();
    await stream.next();
    const asked = Date.now();
    p.server.signal("SIGTERM");
    assert.equal(await p.server.wait(), 0, `the exit code:\n${p.server.logs}`);
    const took = Date.now() - asked;
    assert.ok(took <= 8000, `kman took ${took} ms to stop with a follower`);
    await stream.ended;
  });
});
