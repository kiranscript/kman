import type { TestContext } from "node:test";
import { Engine, type IncidentAlerter } from "../src/detect/incidents.ts";
import type { Event } from "../src/events/event.ts";
import { createCredential } from "../src/store/credentials.ts";
import { createDataKey } from "../src/store/datakeys.ts";
import { addEvents } from "../src/store/events.ts";
import type { Detection, Incident } from "../src/store/incidents.ts";
import { createKey } from "../src/store/keys.ts";
import { Store } from "../src/store/store.ts";
import type { Tx } from "../src/store/tx.ts";
import { createUpstream } from "../src/store/upstreams.ts";
import { tempDir } from "./files.ts";

export const detectStart = Date.UTC(2026, 10, 1, 9, 0, 0);
const hour = 60 * 60 * 1000;

export type AlertRecord = { change: string; incident: Incident; det: Detection };

export class FakeAlerts implements IncidentAlerter {
  queued: AlertRecord[] = [];
  wakes = 0;
  fail: Error | undefined;
  alertIncident(_tx: Tx, change: "opened" | "escalated", incident: Incident, det: Detection): void {
    if (this.fail) throw this.fail;
    this.queued.push({ change, incident, det });
  }
  wake(): void {
    this.wakes++;
  }
}

export function detectEvent(at: number, overrides: Partial<Event> = {}): Event {
  return {
    time: at, kind: "request", keyId: "abcd1234", unproven: false, rotatedAt: 0,
    clientIP: "198.51.100.7", country: "US", asn: 64500, asOrg: "Example Net", client: "openai-python/3",
    upstreamId: "up_1", model: "", operation: "POST /v1/chat/completions", status: 200, blockedCode: "",
    latencyMs: 0, reqBytes: 0, respBytes: 0, tokensIn: 0, tokensOut: 0, tokensCached: 0, tokensCacheWrite: 0,
    tokensAudioIn: 0, tokensAudioOut: 0, costMicro: 0n, estimated: false, priority: false, canary: false,
    ...overrides,
  };
}

export function detectRig(t: TestContext, opts: { maxBatchGroups?: number } = {}) {
  const store = Store.open(tempDir(t), detectStart);
  t.after(() => store.close());
  const alerts = new FakeAlerts();
  let now = detectStart;
  const engine = new Engine({ store, now: () => now, alerts, maxDetectionGroupsPerBatch: opts.maxBatchGroups });
  store.do((tx) => {
    createDataKey(tx, { id: "dek_1", wrapped: Buffer.from("w"), nonce: Buffer.from("n"), fingerprint: "mkf_1" }, detectStart);
    const u = createUpstream(tx, {
      name: "openai", preset: "openai", presetVersion: 1, profile: "openai", host: "api.openai.com", port: 443,
      tls: true, serverName: "", pathAllowlistJSON: '["/v1/"]', injectUsage: false, authJSON: "{}", sdkEnv: "", sdkBasePath: "",
      priceMultiplierPPM: 1_000_000, createdAt: detectStart,
    });
    createCredential(tx, { id: "cr_1", upstreamId: u.id, name: "main", ciphertext: Buffer.from("c"), nonce: Buffer.from("n"), dataKeyId: "dek_1", last4: "abcd", createdAt: detectStart });
    for (const [i, id] of ["abcd1234", "beef5678"].entries()) {
      createKey(tx, {
        id, name: "", credentialId: "cr_1", kind: "standard", note: "", tagsJSON: "[]",
        policyJSON: "{}", policyVersion: 1, expiresAt: 0, createdAt: detectStart,
      }, new Uint8Array(32).fill(i));
    }
  });
  const write = (...batch: Event[]) => {
    for (const e of batch) if (e.time > now) now = e.time;
    store.do((tx) => {
      const fresh = addEvents(tx, batch);
      engine.observePlaces(tx, batch, fresh);
    });
    engine.afterCommit();
  };
  const learned = () => {
    write(detectEvent(detectStart));
    write(detectEvent(detectStart + hour));
  };
  return { store, alerts, engine, write, learned };
}
