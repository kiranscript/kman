import assert from "node:assert/strict";
import { createServer, type AddressInfo } from "node:net";
import { installed, serveWithAdmin } from "./lib/kman.ts";
import { group } from "./lib/suite.ts";

group("price", (test) => {
  test("a price override survives a restart and is audited", async (t) => {
    const { home, server, api: first } = await serveWithAdmin(t);
    await first.addOpenAI();
    const set = await first.setPriceOverride({ model: "gpt-5.4", input_micro: 3_000_000, output_micro: 9_000_000, max_output: 2000 });
    assert.ok(set.hides?.includes("global"), `it hides ${JSON.stringify(set.hides)}, want global`);
    await first.setPriceOverride({ upstream: "openai", model: "gpt-5.4-new", input_micro: 1_000_000, output_micro: 2_000_000, max_output: 10 });
    await first.updateUpstream("openai", { price_multiplier_ppm: 1_100_000 });

    await server.stop();
    const api = await home.admin(await home.serve());

    const { overrides } = await api.listPrices({ model: "gpt-5.4" });
    assert.equal(overrides.length, 2, JSON.stringify(overrides));
    assert.deepEqual([overrides[0]!.model, overrides[0]!.input_micro], ["gpt-5.4", 3_000_000]);
    assert.ok(overrides[0]!.hides?.length, "the install-wide override hides nothing");
    const filtered = await api.listPrices({ model: "gpt-5.4-new" });
    assert.deepEqual(filtered.overrides.map((o) => o.upstream), ["openai"]);
    assert.equal((await api.getUpstream("openai")).price_multiplier_ppm, 1_100_000);

    await api.removePriceOverride({ model: "gpt-5.4" });
    await api.removeUpstream("openai");
    assert.deepEqual((await api.listPrices({ model: "gpt-5.4" })).overrides, []);
    const actions = (await api.audit()).entries.map((entry) => entry.action);
    for (const action of ["price_override.set", "price_override.delete"]) assert.ok(actions.includes(action), `the audit log lacks ${action}`);
  });

  test("the price list shows the built-in table and its age", async (t) => {
    const { home, server, api } = await serveWithAdmin(t);
    const { models, status } = await api.listPrices({ model: "gpt-5.4" });
    assert.ok(Date.parse(status.generated_at) > 0 && status.age_days >= 0, JSON.stringify(status));
    const row = models.find((m) => !m.preset && m.model === "gpt-5.4");
    assert.deepEqual([row?.input_micro, row?.output_micro, row?.cached_micro, row?.max_output], [2_500_000, 15_000_000, 250_000, 128_000]);

    const deepseek = await api.listPrices({ preset: "deepseek", model: "deepseek-v4-pro" });
    const peak = deepseek.models.find((m) => m.preset === "deepseek" && m.model === "deepseek-v4-pro");
    assert.deepEqual([peak?.input_micro, peak?.output_micro], [1_320_000, 3_960_000], "DeepSeek must be at its peak price");

    const { stdout } = await home.with({ KMAN_ADMIN_URL: `http://${server.admin}` }).mustRun();
    assert.ok(stdout.includes("kman.localhost") && stdout.includes("/ui/"), stdout);
  });

  // Every proxy variable points at a listener that counts what reaches it: a fetch
  // through any standard client would arrive there.
  test("reading prices makes no outbound call", async (t) => {
    let calls = 0;
    const listener = createServer((socket) => {
      calls++;
      socket.destroy();
    });
    await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
    t.cleanup(() => void listener.close());
    const proxy = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
    const names = ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "https_proxy", "http_proxy"];
    const home = (await installed(t)).with(Object.fromEntries(names.map((name) => [name, proxy])));
    const { server, api } = await serveWithAdmin(t, home);
    await api.listPrices();
    await api.priceDataStatus();
    await home.with({ KMAN_ADMIN_URL: `http://${server.admin}` }).mustRun();
    assert.equal(calls, 0, "connections reached the proxy");
  });
});
