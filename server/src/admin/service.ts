// The one way to change a running kman (ADR 0004). Each command is a function in the file of its area, which takes the
// Admin here, who is calling and the request, and does its work in one transaction:
//
//   export const renameThing = (admin: Admin, caller: Caller, request: Infer<typeof ThingUpdate>) =>
//     admin.command(caller, (c) => {
//       const thing = stored(`thing ${request.ref}`, () => updateThing(c.tx, …));
//       c.effects.change.things.push(published(thing));
//       c.audit({ action: "thing.update", kind: "thing", id: thing.id, before, after });
//       return after;
//     });
//
// The audit entries commit with the change or not at all, and the command returns once the gateway thread has applied it.
import type { Bus } from "../events/bus.ts";
import type { Change, Upstream } from "../registry/registry.ts";
import type { Preset } from "../registry/spec.ts";
import { appendAudit, type AuditEntry } from "../store/audit.ts";
import type { Store } from "../store/store.ts";
import type { Tx } from "../store/tx.ts";
import type { Random } from "../token/token.ts";
import type { Vault } from "../vault/vault.ts";
import { Backoff } from "./backoff.ts";
import { AdminError } from "./errors.ts";
import { EventStreams } from "./events.ts";
import type { ReadSpend } from "./keys.ts";
import type { Secrets } from "./load.ts";
import type { Cost } from "./password.ts";
import type { PublishedOverride } from "./priceoverrides.ts";
import type { PriceTable } from "./prices.ts";
import { Retention } from "./retention.ts";
import { SessionEnds } from "./session-ends.ts";
import type { Settings } from "./settings.ts";
import { Settling } from "./settling.ts";

// Who a command is run for: an admin token's name, "operator" for the dashboard, or "system:<what>" for kman itself. The
// address is empty when there is none, as over a Unix socket.
export type Caller = { readonly actor: string; readonly clientIP: string };

export type Options = {
  store: Store;
  vault: Vault;
  now: () => number;
  // Puts a committed change into effect, and returns once the next request sees it. Changes come in the order they
  // committed in.
  publish: (effects: Effects) => Promise<void>;
  // Throws when the gateway thread could not put this change into effect, before it commits.
  check?: (change: Change) => void;
  presets: readonly Preset[];
  settingDefaults: Settings; // until an operator changes one
  normalizePolicy: (policy: string) => { version: number; policy: string }; // throws what is wrong with it
  proxyURL: () => string; // where apps reach kman from this host; empty while the proxy is not listening
  dashboardServed: boolean;
  random?: Random;
  demo?: boolean; // this is kman demo, whose dashboard signs in without a password
  passwordCost?: Cost; // of hashing the operator's password, which a test makes cheap
  alerts?: Alerter;
  prices?: () => PriceTable; // the built-in one, which never changes
  spend?: ReadSpend; // without it a key shows no spend
  // Says what the proxy would answer a request on this upstream under a policy: the code of a refusal, or "". Path and model
  // are as an event has them.
  tryPolicy?: (upstream: Upstream, version: number, policy: string) => (method: string, path: string, model: string) => string;
  events?: Bus; // of the requests this process serves
  geoip?: () => { country: boolean; asn: boolean }; // which GeoIP databases are loaded
};

// The alerts, as admin uses them.
export type Alerter = {
  alertAudit(tx: Tx, entry: AuditEntry): void; // queues in the entry's own transaction what the entry calls for
  wake(): void; // after the commit, when there may be something to send
  open(channelId: string, config: Uint8Array): void; // takes a new channel's config, in the clear, to send with and then to wipe
  close(channelId: string): void; // wipes it
  test(channelId: string): Promise<string>; // sends one test alert now, and returns why it did not arrive, or ""
  removing(channelId: string, actor: string, clientIP: string, withinMs: number): Promise<string>; // the same, to say who is removing the channel
};

// What a command changes outside the store, once it has committed.
export type Effects = {
  change: Change;
  secrets: Secrets; // of the credentials in the change that are new or have a new one
  settings?: Settings; // all of them, when one has changed
  overrides?: PublishedOverride[]; // the same for the price overrides
  newChannel?: { id: string; config: Uint8Array }; // an alert channel's config, in the clear
  removedChannel?: string; // the id of an alert channel
};

// An audit entry. before and after are JSON, and never hold a secret.
export type Audit = { action: string; kind: string; id: string; before?: string; after?: string; incidentId?: number };

export type Command = {
  readonly tx: Tx;
  readonly now: number;
  readonly caller: Caller;
  readonly effects: Effects;
  readonly audit: (entry: Audit) => void; // entries keep their order, and follow what the command writes
};

export class Admin {
  readonly options: Options;
  readonly backoff = new Backoff(); // after wrong passwords of the operator's
  readonly sessionEnds = new SessionEnds(); // of the dashboard's sessions
  readonly settling = new Settling(this); // of rotated-out secrets, once it is started
  readonly retention = new Retention(this); // once it is started
  readonly eventStreams = new EventStreams(16); // of the admin API
  readonly watchedStreams = new EventStreams(64); // of the dashboard, apart, so that open pages leave the API its own (ADR 0016)

  constructor(options: Options) {
    this.options = options;
  }

  // Runs fn in one transaction, with the audit entries it asks for. A change without one is refused, so that nothing can
  // change unrecorded; a command that turns out to change nothing records nothing.
  async command<T>(caller: Caller, fn: (command: Command) => T & (T extends Promise<unknown> ? never : unknown)): Promise<T> {
    checkCaller(caller);
    const { store, now, alerts, publish, check } = this.options;
    const [at, audits] = [now(), [] as Audit[]];
    const effects: Effects = { change: { generation: 0, reset: false, upstreams: [], credentials: [], keys: [], deletedUpstreams: [], deletedCredentials: [], deletedKeys: [] }, secrets: [] };
    let result: T;
    try {
      result = store.do((tx) => {
        const before = tx.changes();
        const out = fn({ tx, now: at, caller, effects, audit: (entry) => audits.push(entry) });
        if (audits.length === 0) {
          if (tx.changes() !== before) throw new Error("admin: a command changed the store with no audit entry");
          return out;
        }
        for (const { action, kind, id, before: was = "", after = "", incidentId = 0 } of audits) {
          const entry = { ts: at, actor: caller.actor, action, targetKind: kind, targetId: id, incidentId, beforeJSON: was, afterJSON: after, clientIP: caller.clientIP, requestId: "" };
          const appended = appendAudit(tx, entry);
          alerts?.alertAudit(tx, appended);
        }
        effects.change.generation = tx.generation();
        check?.(effects.change);
        return out;
      });
    } catch (err) {
      for (const [, secret] of effects.secrets) secret.fill(0);
      effects.newChannel?.config.fill(0);
      throw err;
    }
    if (audits.length === 0) return result;
    const { newChannel, removedChannel } = effects;
    if (newChannel) {
      if (alerts) alerts.open(newChannel.id, newChannel.config);
      else newChannel.config.fill(0);
    }
    if (removedChannel) alerts?.close(removedChannel);
    await publish(effects);
    alerts?.wake();
    return result;
  }

  // Ends the live streams and takes no more. Call it before the listeners close.
  stopEventStreams(): void {
    for (const streams of [this.eventStreams, this.watchedStreams]) streams.stop();
  }

  // Runs fn in a transaction that is only to read.
  read<T>(caller: Caller, fn: (tx: Tx) => T & (T extends Promise<unknown> ? never : unknown)): T {
    checkCaller(caller);
    return this.options.store.do(fn);
  }
}

function checkCaller({ actor }: Caller): void {
  if (actor === "") throw new AdminError("unauthorized", "no caller: every admin command needs an actor");
}
