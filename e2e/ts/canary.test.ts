import assert from "node:assert/strict";
import type { Schemas } from "./lib/admin.ts";
import { bearer, send } from "./lib/http.ts";
import { behindKman, wantError } from "./lib/proxied.ts";
import { Sink } from "./lib/sink.ts";
import { group } from "./lib/suite.ts";
import { eventually } from "./lib/wait.ts";

group("canary", (test) => {
  // #87: it answers like any bad key, and its use alerts once with where it was
  // planted and where it was used from, then only counts, until a reset.
  test("a canary fires an alert that names it and where it was planted", async (t) => {
    const p = await behindKman(t);
    const { api } = p;
    const [hung, pager] = [await Sink.start(t, "hang"), await Sink.start(t, 200)];
    await api.addWebhook("hung", hung);
    await api.addWebhook("pager", pager);

    const planted = "the deploy repo's .env";
    const { secret, snippet, canary } = await api.createCanary({ name: "decoy", planted, format: "shell", ignore: ["127.0.0.1"] });
    const { id } = canary;
    assert.ok(secret);
    assert.equal(snippet, `export OPENAI_API_KEY=${secret}\n`);
    const use = async () =>
      wantError(await send(p.server.proxy, "/v1/chat/completions", { method: "POST", headers: bearer(secret), body: "{}" }), 401, "invalid_key");
    const wantState = async (state: string, fires: number, when: string) => {
      const now = await api.getCanary(id);
      assert.deepEqual([now.state, now.fires], [state, fires], when);
    };
    const alerts = () => pager.count(`"kind":"canary"`);

    // The test's own address is on the ignore list: no alert, but still an event.
    await use();
    await wantState("armed", 0, "after an ignored use");
    let page: Schemas["EventPage"] | undefined;
    await eventually(
      async () => {
        page = await api.events({ key: id, kind: "refused" });
        return page.events.some((e) => e.refusal_code === "invalid_key") || undefined;
      },
      () => `the ignored use left no event: ${JSON.stringify(page)}`,
    );
    assert.equal(alerts(), 0, "an ignored address raised a canary alert");

    // Without the ignore list the same address fires it, with another channel hung.
    await api.updateCanary(id, { ignore: [] });
    const start = Date.now();
    await use();
    const got = await pager.waitFor(`"kind":"canary"`, id, "decoy", planted, "127.0.0.1", `POST /admin/v1/canaries/${id}/reset`);
    assert.ok(got.at - start <= 5000, `the canary alert took ${got.at - start} ms with another channel hung`);
    const alert = JSON.parse(got.body) as { severity: string; evidence: { label: string; value: string }[] };
    assert.equal(alert.severity, "critical");
    const evidence = new Map(alert.evidence.map(({ label, value }) => [label, value]));
    for (const label of ["Planted", "From", "Client", "Method"]) assert.ok(evidence.get(label), `the alert has no ${label}:\n${got.body}`);
    await wantState("fired", 1, "after its use");
    const list = await api.listCanaries();
    const listed = list.canaries.find((c) => c.id === id);
    assert.deepEqual([listed?.state, listed?.planted], ["fired", planted]);
    // Neither the alert nor the list gives the secret away.
    for (const text of [got.body, JSON.stringify(list)]) {
      assert.ok(!text.includes(secret) && !text.includes(secret.slice(-12)), `the secret shows again:\n${text}`);
    }

    // While it is fired, more uses are counted and do not alert again at once.
    await use();
    await use();
    let { fires } = await api.getCanary(id);
    await eventually(
      async () => {
        ({ fires } = await api.getCanary(id));
        return fires >= 3 || undefined;
      },
      () => `uses of a fired canary were not counted: ${fires} fires`,
      { timeout: 10_000 },
    );
    assert.equal(alerts(), 1, "canary alerts for three uses");

    // A reset arms it again, and its next use alerts at once.
    await api.resetCanary(id);
    assert.equal((await api.getCanary(id)).state, "armed");
    await use();
    await eventually(() => alerts() >= 2 || undefined, "the use after a reset raised no alert", { timeout: 10_000 });

    // A canary is not a key at risk, and not in the list of keys.
    const { keys } = await api.listKeys();
    assert.deepEqual(keys.map((key) => key.name), ["my-app"]);
    const { findings } = await api.exposure();
    assert.ok(!findings.some((f) => f.name === "decoy" || f.key_id === id), `exposure counts the canary: ${JSON.stringify(findings)}`);
  });
});
