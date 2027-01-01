// An Admin on a new store, and what it publishes, for the tests of the admin module and of the transports over it.
import type { TestContext } from "node:test";
import type { PriceTable } from "../src/admin/prices.ts";
import { Admin, type Alerter, type Caller, type Effects, type Options } from "../src/admin/service.ts";
import { defaultSettings, loadSettings, type Settings } from "../src/admin/settings.ts";
import { listAudit, type AuditEntry } from "../src/store/audit.ts";
import { createDataKey } from "../src/store/datakeys.ts";
import { Store } from "../src/store/store.ts";
import { normalize } from "../src/policy/policy.ts";
import { presets } from "../src/profiles/presets.ts";
import { fileSource } from "../src/vault/keysource.ts";
import { Vault } from "../src/vault/vault.ts";
import { fixtureKey, tempDir } from "./files.ts";

export const start = Date.UTC(2026, 10, 24, 9, 30);
export const owner: Caller = { actor: "owner", clientIP: "192.0.2.10" };

export const noAlerts: Alerter = { alertAudit: () => {}, wake: () => {}, open: () => {}, close: () => {}, test: async () => "", removing: async () => "" };

// A price table with these models, made when a bench's clock starts.
export const priceTable = (...models: [preset: string, model: string][]): PriceTable => ({
  generatedAt: start,
  staleAfterMs: 60 * 24 * 60 * 60 * 1000,
  models: models.map(([preset, model]) => ({
    preset, model, mode: "chat", input_micro: 150_000n, output_micro: 600_000n, max_output: 65_536n, reviewed: false, context_window: 0n, long_context: [], service_tiers: [],
    per_minute_micro: 0n, per_text_input_micro: 0n, tool_fees: [],
  })),
});

export type Bench = {
  admin: Admin;
  store: Store;
  vault: Vault;
  published: Effects[];
  clock: { now: number };
  audit: () => AuditEntry[]; // oldest first
  settings: () => Settings; // as stored
};

// change is what the test gives an Admin differently.
export async function bench(t: TestContext, change: Partial<Options> = {}): Promise<Bench> {
  const clock = { now: start };
  const store = Store.open(tempDir(t), clock.now);
  t.after(() => store.close());
  const { vault, wrapped } = await Vault.create(fileSource(fixtureKey), "dek_test00000001");
  store.do((tx) => createDataKey(tx, wrapped, clock.now));
  const published: Effects[] = [];
  const options: Options = {
    store, vault, now: () => clock.now, presets: presets(), settingDefaults: defaultSettings, normalizePolicy: normalize,
    proxyURL: () => "http://127.0.0.1:8080", dashboardServed: false,
    publish: async (effects) => void published.push(effects),
    ...change,
  };
  return {
    admin: new Admin(options), store, vault, published, clock,
    audit: () => store.do((tx) => listAudit(tx, { afterId: 0, beforeId: 0, actor: "", action: "", newest: false }, 1000)),
    settings: () => store.do((tx) => loadSettings(tx, options.settingDefaults)),
  };
}
