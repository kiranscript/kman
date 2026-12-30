// The control thread: the database, the vault and the admin side. The gateway thread starts it and tells it when to end.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import { keyLabel } from "../admin/canaries.ts";
import { load } from "../admin/load.ts";
import { proxyNetworks } from "../admin/proxies.ts";
import type { Admin, Effects } from "../admin/service.ts";
import { publishedOverrides } from "../admin/priceoverrides.ts";
import type { Retention } from "../admin/retention.ts";
import { loadSettings, type Settings } from "../admin/settings.ts";
import { Alerts } from "../alerts/alerts.ts";
import { sender } from "../alerts/send.ts";
import { canaryRule, Engine } from "../detect/incidents.ts";
import { isLoopbackHost, joinHostPort, splitHostPort } from "../cmd/hostport.ts";
import { keySource } from "../cmd/keysource.ts";
import { addressFile } from "../cmd/paths.ts";
import { fileOutput } from "../cmd/sys.ts";
import { originURL, parseOrigin, type Origin } from "../dashboard/origin.ts";
import { parsePolicy } from "../policy/policy.ts";
import { builtin } from "../pricing/builtin.ts";
import { Prices, type Override } from "../pricing/table.ts";
import { currentDataKey } from "../store/datakeys.ts";
import { found } from "../store/errors.ts";
import { plantedAt } from "../store/incidents.ts";
import { keyById } from "../store/keys.ts";
import { addSpend, spendLabels, spendSince, type Labels, type SpendRow } from "../store/spend.ts";
import { Store } from "../store/store.ts";
import { textLogger } from "../token/log.ts";
import { errorText, quote } from "../token/text.ts";
import { Vault } from "../vault/vault.ts";
import { adminHandler, announce, dashboardHandler, makeAdmin, type KeysSpent } from "./admin-side.ts";
import { EventPipeline } from "./events.ts";
import { Listener, openOnLoopbackPair, type Handler, type ListenerOptions } from "./listeners.ts";
import type { ServedDashboard, Start, ToControl, ToGateway } from "./messages.ts";
import { metricsToAll } from "./metrics.ts";
import { notYet } from "./not-yet.ts";

const bodyTimeoutMs = 30_000; // of the admin side: a request there is a form or a small JSON document
const niceness = 10; // so that the gateway thread runs first when the processor is busy

const { config, dashboard, geoip } = workerData as Start;
const gateway = parentPort!;
const send = (message: ToGateway, moved: ArrayBuffer[] = []) => gateway.postMessage(message, moved);
const stderr = fileOutput(2, "/dev/stderr");
const log = textLogger((line) => stderr.write(line), Date.now);

const closers: (() => void)[] = []; // of the store and the vault, last first
const listeners: Listener[] = [];
const stoppers: (() => void)[] = []; // of what would keep a listener from closing
const told = Promise.withResolvers<void>(); // to listen
const prices = new Prices(builtin()); // as the gateway thread has them
let proxyURL = "";
let dashboardURL = ""; // while the dashboard is served, and only when the operator said where it is
let softBudgets: readonly number[] = [];
let dashboardProxies: readonly string[] = [];
const waiting = new Map<number, () => void>();
let changes = 0;
const reading = new Map<number, (spend: KeysSpent) => void>();
let reads = 0;

gateway.on("message", (message: ToControl) => {
  switch (message.type) {
    case "applied":
      waiting.get(message.id)?.();
      waiting.delete(message.id);
      return;
    case "listen":
      proxyURL = message.proxyURL;
      return told.resolve();
    case "probe":
      return probe();
    case "save spend":
      return save(message.id, message.rows);
    case "events":
      events.take(message);
      return send({ type: "events taken" });
    case "spend":
      reading.get(message.id)?.(message.spend);
      reading.delete(message.id);
      return;
    case "stop":
      void stop(message.graceMs);
  }
});

let store: Store;
let events: EventPipeline;
let retention: Retention;

start().catch(async (err: unknown) => {
  await Promise.all(listeners.map((listener) => listener.close(0)));
  close();
  send({ type: "failed", error: errorText(err) });
  gateway.close(); // the thread's last hold on life
});

async function start(): Promise<void> {
  if (process.platform === "linux") os.setPriority(Number(path.basename(fs.readlinkSync("/proc/thread-self"))), niceness); // only this thread, there
  store = Store.open(config.data_dir, Date.now(), log);
  closers.unshift(() => store.close());
  const incidentsRef: { engine?: Engine } = {};
  const alerts = new Alerts({
    store,
    now: Date.now,
    log,
    send: sender(),
    dashboardURL: () => dashboardURL,
    limits: parsePolicy,
    softBudgets: () => softBudgets,
    canaryIncident: (tx, keyId, at, evidence) => {
      // A canary's use opens or escalates the canary's incident; the canary's alert is its own (ADR 0013, ADR 0014).
      const out = incidentsRef.engine!.raise(tx, { keyId, rule: canaryRule, severity: "critical", at, evidence, silent: true });
      return { incidentId: out.incident.id, news: out.change !== "repeated" };
    },
  });
  closers.unshift(() => alerts.stop());
  const incidents = new Engine({
    store,
    now: Date.now,
    alerts,
    log,
    keyLabel: (tx, keyId) => keyLabel(found(() => keyById(tx, keyId))?.name ?? "", plantedAt(tx, keyId) ?? "", keyId),
  });
  incidentsRef.engine = incidents;
  events = new EventPipeline(store, log, alerts);
  closers.unshift(() => events.close());
  const vault = await Vault.unlock(keySource(config, process.env, stderr), store.do(currentDataKey));
  closers.unshift(() => vault.close());
  const admin = makeAdmin(config, { store, vault, now: Date.now, publish, proxyURL: () => proxyURL, dashboardServed: dashboard.address !== "", events: events.bus, alerts, geoip: () => ({ country: geoip.country !== "", asn: geoip.asn !== "" }) }, readSpend, () => geoip.country !== "", prices);
  retention = admin.retention;
  const settings = store.do((tx) => loadSettings(tx, admin.options.settingDefaults));
  const labels = startMeter(settings.spend_timezone);
  const overrides = store.do(publishedOverrides);
  const { channels, ...registry } = load(store, vault);
  for (const [id, channelConfig] of channels) alerts.open(id, channelConfig);
  await publish({ ...registry, settings, overrides });
  admin.settling.start();
  closers.unshift(() => admin.settling.stop());
  incidents.startSweep();
  closers.unshift(() => incidents.stopSweep());
  await told.promise;
  const served = await listen(admin);
  closers.unshift(() => retention.stop());
  retention.start(log);
  alerts.start(labels);
  send({ type: "listening", dashboard: served });
}

// Gives the meter the zone that its days are in, which holds until kman stops, and what this month has cost so far.
function startMeter(timeZone: string): (at: number) => Labels {
  let labels: (at: number) => Labels;
  try {
    labels = spendLabels(timeZone);
  } catch (err) {
    throw new Error(`the spend_timezone setting, ${quote(timeZone)}: ${errorText(err)}`, { cause: err });
  }
  send({ type: "meter", timeZone, rows: store.do((tx) => spendSince(tx, `${labels(Date.now()).month}-01`)) });
  return labels;
}

// Overrides that can't be enforced stop the start here. A command refuses to store one.
function setOverrides(overrides: Override[]): void {
  try {
    prices.setOverrides(overrides);
  } catch (err) {
    throw new Error(`load price overrides: ${errorText(err)}`, { cause: err });
  }
}

// Not a quiet change: it is how an open dashboard learns, at most every 5 seconds, that there is spend to read again.
function save(id: number, rows: SpendRow[]): void {
  let error = "";
  try {
    store.do((tx) => addSpend(tx, rows));
  } catch (err) {
    error = errorText(err) || "unknown error"; // an empty one would say that it is saved
  }
  send({ type: "spend saved", id, error });
}

// What these keys have spent as of now, which only the gateway thread knows.
function readSpend(keyIds: string[]): Promise<KeysSpent> {
  const id = ++reads;
  const { promise, resolve } = Promise.withResolvers<KeysSpent>();
  reading.set(id, resolve);
  send({ type: "read spend", id, keyIds });
  return promise;
}

// Puts a committed change into effect. Whoever made the change is answered after this returns, so that the next request
// already sees it.
async function publish({ change, secrets, settings, overrides }: Effects): Promise<void> {
  if (overrides) setOverrides(overrides);
  const moved = secrets.map(([, secret]) => secret.buffer);
  const priced = overrides && applied((id) => send({ type: "prices", id, overrides }));
  await Promise.all([priced, settings && publishSettings(settings), applied((id) => send({ type: "change", id, change, secrets }, moved))]);
}

function publishSettings(settings: Settings): Promise<void> {
  dashboardProxies = settings.dashboard_trusted_proxies;
  softBudgets = settings.soft_budget_defaults;
  retention.follow(settings);
  return applied((id) => send({ type: "settings", id, trustedProxies: proxyNetworks(settings.trusted_proxies) }));
}

function applied(tell: (id: number) => void): Promise<void> {
  const id = ++changes;
  const done = new Promise<void>((resolve) => waiting.set(id, resolve));
  tell(id);
  return done;
}

const metrics = () =>
  events.metrics([
    {
      name: "kman_price_data_age_seconds", help: "Seconds since the embedded price table was generated.", type: "gauge",
      samples: () => [{ value: (Date.now() - builtin().generatedAt.getTime()) / 1000 }],
    },
    // TODO(#317): kman_update_available
  ]);

async function listen(admin: Admin): Promise<ServedDashboard | undefined> {
  stoppers.push(() => admin.stopEventStreams());
  const common = { bodyTimeoutMs, log, failed: (err: Error) => send({ type: "listener failed", error: err.message }) };
  const adminOptions: ListenerOptions = { ...common, name: "admin", address: config.admin_listen, tls: config.tls.admin, handler: adminHandler(admin, log, metrics) };
  if (!dashboard.shared) listeners.push(await Listener.open(adminOptions));
  let origin: Origin | undefined;
  if (dashboard.address !== "") {
    const alone = { ...common, name: "dashboard", address: dashboard.address, tls: dashboard.tls, handler: notYet("the dashboard listener") };
    origin = await openDashboard(admin, dashboard.shared ? adminOptions : alone);
  }
  if (config.metrics_listen !== "") {
    listeners.push(await Listener.open({ ...common, name: "metrics", address: config.metrics_listen, tls: { cert_file: "", key_file: "" }, handler: metricsToAll(metrics) }));
    if (!isLoopbackHost(splitHostPort(config.metrics_listen)[0])) {
      log.warn("metrics_listen is not a loopback address, and it serves metrics with no authentication", { addr: config.metrics_listen });
    }
  }
  tellAddress(dashboard.shared || !origin ? "admin" : "dashboard", origin);
  return origin && announce(admin, log, origin);
}

// Leaves the address in the data directory, where plain kman finds this kman. Without it, that asks where kman.yaml says.
function tellAddress(name: string, origin: Origin | undefined): void {
  const bound = listeners.find((listener) => listener.name === name)!.bound;
  if (bound === "") return;
  const [host, port] = splitHostPort(bound);
  const file = path.join(config.data_dir, addressFile);
  try {
    fs.writeFileSync(file, `${!origin}\t${joinHostPort(host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host, port)}\t${origin ? originURL(origin) : ""}\n`, { mode: 0o600 });
    closers.unshift(() => fs.rmSync(file, { force: true }));
  } catch {} // it only saves a search
}

// Opens the listener that has the dashboard. Its origin follows from the port it got, so a request that comes before
// that is known waits.
async function openDashboard(admin: Admin, options: ListenerOptions): Promise<Origin> {
  const ready = Promise.withResolvers<Handler>();
  listeners.push(...(await openOnLoopbackPair({ ...options, handler: async (req, res) => (await ready.promise)(req, res) })));
  const origin = dashboard.origin ?? parseOrigin(`http://kman.localhost:${listeners.at(-1)!.port}`, false);
  const { handler, stopStreams } = dashboardHandler(admin, log, origin, options.handler, () => dashboardProxies);
  stoppers.push(stopStreams);
  ready.resolve(handler);
  if (dashboard.origin) dashboardURL = originURL(dashboard.origin);
  return origin;
}

function probe(): void {
  let error = "";
  try {
    store.do(() => {});
  } catch (err) {
    error = errorText(err);
  }
  send({ type: "probed", error });
}

async function stop(graceMs: number): Promise<void> {
  dashboardURL = "";
  for (const stopper of stoppers) stopper();
  await Promise.all(
    listeners.map(async (listener) => {
      if (!(await listener.close(graceMs))) log.error("shutdown", { listener: listener.name, err: "context deadline exceeded" });
    }),
  );
  close();
  gateway.close();
}

function close(): void {
  for (const closer of closers.splice(0)) closer();
}
