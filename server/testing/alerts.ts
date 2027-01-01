// Alerts over a store of their own and a network that is made up, on a clock that the test moves.
import { mock, type TestContext } from "node:test";
import { Alerts, type AlertsOptions } from "../src/alerts/alerts.ts";
import type { Alert } from "../src/alerts/alert.ts";
import type { Message } from "../src/alerts/render.ts";
import type { Answer } from "../src/alerts/send.ts";
import { parsePolicy } from "../src/policy/policy.ts";
import { createChannel, outboxCounts, type AlertChannel, type OutboxCount } from "../src/store/alerts.ts";
import { createDataKey } from "../src/store/datakeys.ts";
import { createKey, type VirtualKey } from "../src/store/keys.ts";
import { addSpend, spendLabels } from "../src/store/spend.ts";
import { Store } from "../src/store/store.ts";
import type { Tx } from "../src/store/tx.ts";
import { textLogger } from "../src/token/log.ts";
import { tempDir } from "./files.ts";

export const noon = Date.UTC(2026, 10, 4, 12);
export const day = 24 * 60 * 60 * 1000;

export type Got = Message & { url: string; at: number };
type Host = (got: Got, signal: AbortSignal) => Promise<Answer> | Answer;

const settled = setImmediate; // the real one, before a test's clock takes its place
const turn = () => new Promise<void>((resolve) => void settled(resolve));

export const answer = (status: number, retryAfter?: string): Answer => ({ status, retryAfter });

// A host that never answers.
export const hang: Host = (_got, signal) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("the request was cancelled"))));

export type Install = {
  store: Store;
  alerts: Alerts;
  logged: string[];
  hosts: Map<string, Host>; // what a host does with a request. Without one it answers 200
  got: (host: string) => Got[];
  bodies: (host: string) => string[];
  pass: (ms: number, step?: number) => Promise<void>; // moves the clock, and lets all that is due happen
  start: (timeZone?: string) => Promise<void>;
  restart: () => Promise<void>;
  channel: (name: string, more?: Partial<AlertChannel>) => void; // a Slack one at https://<name>.test, that takes everything
  outbox: (name: string) => Pick<OutboxCount, "pending" | "failed" | "delivered" | "lastError">;
  notify: (alert?: Partial<Alert>) => void;
  key: (id: string, name: string, policy: string, more?: Partial<VirtualKey>) => void;
  spent: (keyId: string, day: string, costMicro: number) => void;
};

export function install(t: TestContext, now = noon, options: Partial<AlertsOptions> = {}): Install {
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now });
  t.after(() => mock.timers.reset());
  const logged: string[] = [];
  const log = textLogger((line) => logged.push(line), Date.now);
  const store = Store.open(tempDir(t), now, log);
  t.after(() => store.close());
  store.do((tx) => createDataKey(tx, { id: "dek_1", nonce: Buffer.from("n"), wrapped: Buffer.from("w"), fingerprint: "mkf_1" }, now));
  const [all, hosts, configs] = [[] as Got[], new Map<string, Host>(), new Map<string, string>()];
  const make = () => {
    const alerts = new Alerts({
      store, now: Date.now, log, dashboardURL: () => "", limits: parsePolicy, softBudgets: () => [50, 80, 100],
      send: async (url, message, signal) => {
        const got = { ...message, url, at: Date.now() };
        all.push(got);
        return (hosts.get(new URL(url).host) ?? (() => answer(200)))(got, signal);
      },
      ...options,
    });
    for (const [id, config] of configs) alerts.open(id, Buffer.from(config));
    return alerts;
  };
  const got = (host: string) => all.filter(({ url }) => new URL(url).host === `${host}.test`);
  let zone = "UTC";
  const i: Install = {
    store, logged, hosts, got, alerts: make(),
    bodies: (host) => got(host).map(({ body }) => body),
    pass: async (ms, step = 1000) => {
      for (let left = ms; ; left -= step) {
        for (let before = -1; before !== all.length; ) {
          before = all.length;
          for (let round = 0; round < 2; round++) {
            mock.timers.tick(0);
            for (let n = 0; n < 5; n++) await turn();
          }
        }
        if (left <= 0) return;
        mock.timers.tick(Math.min(step, left));
      }
    },
    start: async (timeZone = zone) => {
      zone = timeZone;
      i.alerts.start(spendLabels(zone));
      t.after(() => i.alerts.stop());
      await i.pass(0);
    },
    restart: async () => {
      i.alerts.stop();
      i.alerts = make();
      await i.start();
    },
    channel: (name, more = {}) => {
      const id = `ch_${name}`;
      const config = JSON.stringify({ url: `https://${name}.test/hook/TOKEN-${name}`, ...(more.kind === "webhook" && { signing_secret: "kmwhsec_s3cret" }) });
      configs.set(id, config);
      const row: AlertChannel = {
        id, name, kind: "slack", ciphertext: Buffer.from("sealed"), nonce: Buffer.from("n"), dataKeyId: "dek_1", host: `${name}.test`, minSeverity: "low", lifecycleAlerts: true, createdAt: now, ...more,
      };
      store.do((tx) => createChannel(tx, row));
      i.alerts.open(id, Buffer.from(config));
      i.alerts.wake();
    },
    outbox: (name) => store.do(outboxCounts).get(`ch_${name}`) ?? { pending: 0, failed: 0, delivered: 0, lastError: "" },
    notify: (alert = {}) => {
      store.do((tx) => i.alerts.notify(tx, { ...sample, ...alert }));
      i.alerts.wake();
    },
    key: (id, name, policyJSON, more = {}) =>
      store.do((tx: Tx) => createKey(tx, { ...aKey, id, name, policyJSON, createdAt: now - 30 * day, expiresAt: now + 180 * day, ...more }, Buffer.from(`hash-${id}`))),
    spent: (keyId, on, costMicro) => store.do((tx) => addSpend(tx, [{ keyId, day: on, costMicro: BigInt(costMicro), estimatedMicro: 0n, requests: 1, unmetered: 0 }])),
  };
  return i;
}

export const sample: Alert = {
  kind: "audit", severity: "high", title: "Key ci-bot was disabled", keyId: "abcd1234", keyName: "ci-bot", time: noon,
  evidence: [{ label: "Actor", value: "owner" }, { label: "Action", value: "key.disable" }],
  commands: ["Dashboard: /ui/keys/abcd1234 (GET /admin/v1/keys/abcd1234)", "Enable key: POST /admin/v1/keys/abcd1234/enable"],
};

const aKey = { credentialId: "", kind: "standard" as const, note: "", tagsJSON: "[]", policyVersion: 1 };
