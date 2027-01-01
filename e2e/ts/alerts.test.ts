import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { sentinel } from "./lib/admin.ts";
import { header } from "./lib/http.ts";
import { behindKman, wantError } from "./lib/proxied.ts";
import { Sink } from "./lib/sink.ts";
import { group } from "./lib/suite.ts";
import { eventually, sleep } from "./lib/wait.ts";

/** Checks that a text holds none of these secrets. */
function wantNone(text: string, secrets: string[]): void {
  for (const secret of secrets) assert.ok(!text.includes(secret), `an alert holds ${secret}:\n${text}`);
}

group("alerts", (test) => {
  test("alerts reach a webhook, signed, and a hung channel holds up no other", async (t) => {
    const p = await behindKman(t);
    const { api, keyId } = p;
    const [hung, pager] = [await Sink.start(t, "hang"), await Sink.start(t, 200)];
    await api.addWebhook("hung", hung);
    const signing = await api.addWebhook("pager", pager);

    const start = Date.now();
    await api.disableKey(keyId);
    const disabled = await pager.waitFor("key.disable", keyId);
    assert.ok(disabled.at - start <= 5000, `the alert took ${disabled.at - start} ms with another channel hung`);

    // The receiver verifies it as the operator guide documents.
    const mac = createHmac("sha256", signing).update(`${header(disabled, "X-Kman-Timestamp")}.${disabled.body}`).digest("hex");
    assert.equal(header(disabled, "X-Kman-Signature"), `v1=${mac}`);
    const alert = JSON.parse(disabled.body) as { severity: string; key: { id: string; name: string }; commands: string[] };
    assert.deepEqual([alert.key.name, alert.key.id, alert.severity], ["my-app", keyId, "medium"]);
    assert.ok(alert.commands.length > 0, disabled.body);

    // The key's next use is a priority alert, through the lane that does not wait on
    // the event store.
    wantError(await p.thing(), 403, "key_disabled");
    const used = await pager.waitFor("disabled_key", keyId);
    assert.ok(used.body.includes(`"POST"`), `the alert does not name the method:\n${used.body}`);
    assert.ok(!used.body.includes("/v1/things"), `the alert holds the caller's path:\n${used.body}`);

    for (const { body } of pager.received) wantNone(body, [p.secret, sentinel, signing, "TOKEN-pager", "TOKEN-hung"]);
    await hung.waitFor(); // it was tried, and never answered
    const names = (await api.listChannels()).channels.map((channel) => channel.name);
    assert.deepEqual(names.sort(), ["hung", "pager"]);
  });

  test("an alert that could not be delivered is sent after a restart", async (t) => {
    const p = await behindKman(t);
    const pager = await Sink.start(t, 503);
    await p.api.addWebhook("pager", pager);
    await p.api.revokeKey(p.keyId);
    await pager.waitFor("key.revoke", p.keyId); // tried once, refused, so it waits in the outbox

    await p.server.stop();
    pager.status = 200;
    const tried = pager.count("key.revoke");
    await p.restart();
    await eventually(() => pager.count("key.revoke") > tried || undefined, "the alert was not sent again after the restart", { timeout: 30_000 });
  });

  test("a channel's test sends an alert, and says when it fails", async (t) => {
    const { api } = await behindKman(t);
    const pager = await Sink.start(t, 200);
    await api.addWebhook("pager", pager);
    const sent = await api.testChannel("pager");
    assert.deepEqual([sent.ok, sent.channel], [true, "pager"]);
    await pager.waitFor(`"kind":"test"`);

    pager.status = 404;
    const { ok, error = "" } = await api.testChannel("pager");
    assert.equal(ok, false);
    assert.ok(error.includes("404") && !error.includes("TOKEN-pager"), error);
  });

  // Every key on an upstream is failing when it answers 401 to kman's credential.
  test("an upstream refusing kman's credential is a warning that holds no secret", async (t) => {
    const p = await behindKman(t, { transcript: "openai-401", profile: "openai" });
    const pager = await Sink.start(t, 200);
    const signing = await p.api.addWebhook("pager", pager);

    const answer = await p.chat();
    assert.equal(answer.status, 401, `the app must get the upstream's answer: ${answer.body}`);
    const { body } = await pager.waitFor("refused kman's credential", `"kind":"credential_refused"`, "mock");
    const alert = JSON.parse(body) as { severity: string; commands: string[] };
    assert.equal(alert.severity, "high");
    assert.ok(alert.commands.length > 0, body);
    wantNone(body, [p.secret, sentinel, signing, "TOKEN-pager"]);

    // A second refusal inside the window is held back, not a second alert.
    await p.chat();
    await sleep(300);
    assert.equal(pager.count("refused kman's credential"), 1, "credential warnings for two refusals");
  });
});
