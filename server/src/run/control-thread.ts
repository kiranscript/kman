// The control thread: the database, the vault and the admin side. The gateway thread starts it and tells it when to end.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import { keyLabel } from "../admin/canaries.ts";
import { load } from "../admin/load.ts";
import { proxyNetworks } from "../admin/proxies.ts";
import type { Admin, Effects, GeoIPInfo, RestoredState } from "../admin/service.ts";
import { publishedOverrides } from "../admin/priceoverrides.ts";
import type { Retention } from "../admin/retention.ts";
import { loadSettings, type Settings } from "../admin/settings.ts";
import { Alerts } from "../alerts/alerts.ts";
import { sender } from "../alerts/send.ts";
import { canaryRule, Engine } from "../detect/incidents.ts";
import { defaultGeoIPSource, downloadGeoIP } from "../cmd/geoip-update.ts";
import { geoipMarkers, geoipTargets } from "../cmd/geoip.ts";
import { isLoopbackHost, joinHostPort, splitHostPort } from "../cmd/hostport.ts";
import { keySource } from "../cmd/keysource.ts";
import { addressFile } from "../cmd/paths.ts";
import { stamp } from "../cmd/stamp.ts";
import { fileOutput } from "../cmd/sys.ts";
import { httpsGet, latestRelease } from "../cmd/update.ts";
import { originURL, parseOrigin, type Origin } from "../dashboard/origin.ts";
import { GeoIP, readDatabases } from "../policy/geoip.ts";
import { parsePolicy } from "../policy/policy.ts";
import { builtin } from "../pricing/builtin.ts";
import { Prices, type Override } from "../pricing/table.ts";
import { currentDataKey } from "../store/datakeys.ts";
import { found } from "../store/errors.ts";
import { plantedAt } from "../store/incidents.ts";
import { keyById } from "../store/keys.ts";
import { addSpend, spendLabels, spendSince, type Labels, type SpendRow } from "../store/spend.ts";
import { Store } from "../store/store.ts";
import { tidyDataDir } from "../store/swap.ts";
import { textLogger } from "../token/log.ts";
import { errorText, quote } from "../token/text.ts";
import { unlockKeyFile } from "../vault/keyfile.ts";
import { Vault } from "../vault/vault.ts";
import { adminHandler, announce, dashboardHandler, makeAdmin, type KeysSpent } from "./admin-side.ts";
import { MaintenanceWorker } from "./backup.ts";
import { DemoClock, tellTheStory } from "./demo.ts";
import { EventPipeline } from "./events.ts";
import { Listener, openOnLoopbackPair, type Handler, type ListenerOptions } from "./listeners.ts";
import type { ServedDashboard, Start, ToControl, ToGateway } from "./messages.ts";
import { metricsToAll } from "./metrics.ts";
import { notYet } from "./not-yet.ts";
import { LiveUpdateChecker } from "./update-checker.ts";

const bodyTimeoutMs = 30_000; // of the admin side: a request there is a form or a small JSON document
const niceness = 10; // so that the gateway thread runs first when the processor is busy

const { config, dashboard, geoip, demo } = workerData as Start;
const demoClock = demo ? new DemoClock(demo.clock) : undefined;
const now = demoClock ? demoClock.now : Date.now;
const gateway = parentPort!;
const send = (message: ToGateway, moved: ArrayBuffer[] = []) => gateway.postMessage(message, moved);
const stderr = fileOutput(2, "/dev/stderr");
const log = textLogger((line) => stderr.write(line), now, demo ? "warn" : "info");

const closers: (() => void)[] = []; // of the store and the vault, last first
const listeners: Listener[] = [];
const stoppers: (() => void)[] = []; // of what would keep a listener from closing
const told = Promise.withResolvers<void>(); // to listen
const prices = new Prices(builtin()); // as the gateway thread has them
let proxyURL = "";
let alertDashboardURL = ""; // while the dashboard is served, and only when the operator said where it is
let servedDashboardURL = ""; // the dashboard's origin while open, for /ui/api/system/status
let softBudgets: readonly number[] = [];
let dashboardProxies: readonly string[] = [];
let currentEpoch = 0;
let meterTimeZone = "UTC";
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
    case "seed demo":
      void seedDemo();
      return;
    case "abort demo":
      demoAbort?.abort();
      return;
    case "probe":
      return probe();
    case "save spend":
      if ((message.epoch ?? 0) !== currentEpoch) return send({ type: "spend saved", id: message.id, error: "" });
      return save(message.id, message.rows);
    case "events":
      if ((message.epoch ?? 0) !== currentEpoch) return send({ type: "events taken" });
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
let adminSvc: Admin | undefined;
let demoAbort: AbortController | undefined;
let alerts: Alerts;
let incidents: Engine;
let events: EventPipeline;
let retention: Retention;
const maintenance = new MaintenanceWorker();
const updates = new LiveUpdateChecker(stamp.version, now, (signal) => latestRelease(httpsGet(process.env), stamp.version, signal));
const geoTracker = makeGeoIPTracker(Boolean(demo));

start().catch(async (err: unknown) => {
  await Promise.all(listeners.map((listener) => listener.close(0)));
  await maintenance.stop();
  close();
  send({ type: "failed", error: errorText(err) });
  gateway.close(); // the thread's last hold on life
});

async function start(): Promise<void> {
  if (process.platform === "linux") os.setPriority(Number(path.basename(fs.readlinkSync("/proc/thread-self"))), niceness); // only this thread, there
  tidyDataDir(config.data_dir);
  store = Store.open(config.data_dir, now(), log);
  closers.unshift(() => store.close());
  alerts = new Alerts({
    store,
    now,
    log,
    send: sender(),
    dashboardURL: () => alertDashboardURL,
    limits: parsePolicy,
    softBudgets: () => softBudgets,
    canaryIncident: (tx, keyId, at, evidence) => {
      // A canary's use opens or escalates the canary's incident; the canary's alert is its own (ADR 0013, ADR 0014).
      const out = incidents.raise(tx, { keyId, rule: canaryRule, severity: "critical", at, evidence, silent: true });
      return { incidentId: out.incident.id, news: out.change !== "repeated" };
    },
  });
  closers.unshift(() => alerts.stop());
  incidents = new Engine({
    store,
    now,
    alerts,
    log,
    keyLabel: (tx, keyId) => keyLabel(found(() => keyById(tx, keyId))?.name ?? "", plantedAt(tx, keyId) ?? "", keyId),
  });
  events = new EventPipeline(
    store,
    log,
    alerts,
    [
      {
        observe: (tx, rows, fresh) => incidents.observePlaces(tx, rows, fresh),
        committed: () => incidents.afterCommit(),
      },
    ],
    demo?.flushEveryMs,
  );
  closers.unshift(() => events.close());
  const src = keySource(config, process.env, stderr);
  const dataKey = store.do(currentDataKey);
  const vault =
    config.key_source === "file"
      ? await unlockKeyFile(config.master_key_file, dataKey, (message) => log.warn(message))
      : await Vault.unlock(src, dataKey);
  closers.unshift(() => vault.close());
  const commitStamp = stamp.commit && stamp.modified ? `${stamp.commit} (modified)` : stamp.commit;
  const admin = makeAdmin(
    config,
    {
      store,
      vault,
      now,
      publish,
      proxyURL: () => proxyURL,
      dashboardURL: () => servedDashboardURL,
      dashboardServed: dashboard.address !== "",
      demo: Boolean(demo),
      events: events.bus,
      alerts,
      geoip: () => geoTracker.reported(),
      geoipStatus: () => geoTracker.status(),
      updateGeoIP: (source) => geoTracker.update(source),
      update: () => updates.status(),
      backup: (from, to) => maintenance.backup(from, to),
      prepareBackup: (stage, now) => maintenance.prepare(stage, now),
      drainBackups: () => maintenance.drain(),
      applyRestore,
      buildInfo: { version: stamp.version, commit: commitStamp, builtAt: stamp.built },
      keySource: config.key_source === "passphrase" ? undefined : src,
      keySourceType: config.key_source,
      masterKeyFile: config.master_key_file,
    },
    readSpend,
    () => geoTracker.hasCountries(),
    prices,
  );
  adminSvc = admin;
  retention = admin.retention;
  closers.unshift(() => updates.stop());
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
  meterTimeZone = timeZone;
  send({ type: "meter", timeZone, rows: store.do((tx) => spendSince(tx, `${labels(now()).month}-01`)) });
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
  updates.setEnabled(settings.update_check);
  return applied((id) => send({ type: "settings", id, trustedProxies: proxyNetworks(settings.trusted_proxies) }));
}

async function applyRestore({ change, secrets, channels, settings, overrides }: RestoredState): Promise<void> {
  const resumeIncidents = incidents.pause();
  try {
    events.clearPending();
    currentEpoch = store.epoch;
    setOverrides(overrides);
    dashboardProxies = settings.dashboard_trusted_proxies;
    softBudgets = settings.soft_budget_defaults;
    retention.follow(settings);
    updates.setEnabled(settings.update_check);
    alerts.reload(channels);
    const spendRows = store.do((tx) => spendSince(tx, `${spendLabels(meterTimeZone)(now()).month}-01`));
    const moved = secrets.map(([, secret]) => secret.buffer);
    await applied((id) =>
      send(
        {
          type: "restore",
          id,
          epoch: currentEpoch,
          change,
          secrets,
          overrides,
          trustedProxies: proxyNetworks(settings.trusted_proxies),
          timeZone: meterTimeZone,
          spendRows,
        },
        moved,
      ),
    );
  } finally {
    resumeIncidents();
  }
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
      samples: () => [{ value: (now() - builtin().generatedAt.getTime()) / 1000 }],
    },
    ...(updates.enabled ? [updates.metric()] : []),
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
    servedDashboardURL = originURL(origin);
  }
  if (config.metrics_listen !== "") {
    listeners.push(await Listener.open({ ...common, name: "metrics", address: config.metrics_listen, tls: { cert_file: "", key_file: "" }, handler: metricsToAll(metrics) }));
    if (!isLoopbackHost(splitHostPort(config.metrics_listen)[0])) {
      log.warn("metrics_listen is not a loopback address, and it serves metrics with no authentication", { addr: config.metrics_listen });
    }
  }
  if (!demo) tellAddress(dashboard.shared || !origin ? "admin" : "dashboard", origin);
  if (!origin) return undefined;
  if (demo) {
    const url = originURL(origin);
    log.info("dashboard ready", { url: `${url}/ui/` });
    return { url, setupURL: "" };
  }
  return announce(admin, log, origin);
}

async function seedDemo(): Promise<void> {
  if (!demo || !demoClock || !adminSvc) {
    send({ type: "demo seeded", error: "demo mode is not configured" });
    return;
  }
  demoAbort = new AbortController();
  try {
    await tellTheStory({ admin: adminSvc, proxyURL, mockPort: demo.mockPort, clock: demoClock, stop: demoAbort.signal });
    send({ type: "demo seeded", error: "" });
  } catch (err) {
    send({ type: "demo seeded", error: demoAbort.signal.aborted ? "" : errorText(err) });
  }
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
  if (dashboard.origin) alertDashboardURL = originURL(dashboard.origin);
  return origin;
}

function makeGeoIPTracker(stood: boolean) {
  let countryPath = geoip.country;
  let asnPath = geoip.asn;
  let updatedAt = earliestModTime(countryPath, asnPath);
  return {
    hasCountries: () => countryPath !== "",
    hasASNs: () => asnPath !== "",
    reported: () =>
      countryPath !== "" || asnPath !== ""
        ? { country: countryPath !== "", asn: asnPath !== "" }
        : { country: stood, asn: stood },
    status: (): GeoIPInfo =>
      countryPath === "" && asnPath === "" && stood
        ? { country: true, asn: true, country_path: "", asn_path: "", updated_at: undefined, age_days: 0 }
        : {
            country: countryPath !== "",
            asn: asnPath !== "",
            country_path: countryPath,
            asn_path: asnPath,
            updated_at: updatedAt,
            age_days: 0,
          },
    async update(sourceOverride: string): Promise<GeoIPInfo> {
      const source = sourceOverride || config.geoip.source || defaultGeoIPSource;
      const targets = geoipTargets(config);
      const at = now();
      await downloadGeoIP({ source, countryDest: targets.country, asnDest: targets.asn, now: at, env: process.env });
      const files = readDatabases(targets.country, targets.asn);
      new GeoIP(files); // validate before transferring
      const moved = [...new Set([files.country?.bytes.buffer, files.asn?.bytes.buffer].filter((buf): buf is ArrayBuffer => buf !== undefined))];
      await applied((id) => send({ type: "geoip", id, files }, moved));
      const markers = geoipMarkers(config);
      if (config.geoip.country_db === "") {
        fs.mkdirSync(path.dirname(markers.country), { recursive: true });
        fs.writeFileSync(markers.country, "online\n", { mode: 0o600 });
      }
      if (config.geoip.asn_db === "") {
        fs.mkdirSync(path.dirname(markers.asn), { recursive: true });
        fs.writeFileSync(markers.asn, "online\n", { mode: 0o600 });
      }
      countryPath = targets.country;
      asnPath = targets.asn;
      updatedAt = at;
      return {
        country: countryPath !== "",
        asn: asnPath !== "",
        country_path: countryPath,
        asn_path: asnPath,
        updated_at: updatedAt,
        age_days: 0,
      };
    },
  };
}

function earliestModTime(...paths: string[]): number | undefined {
  let oldest: number | undefined;
  for (const file of paths) {
    if (file === "") continue;
    try {
      const mtime = Math.floor(fs.statSync(file).mtimeMs);
      if (oldest === undefined || mtime < oldest) oldest = mtime;
    } catch {
      // ignore missing file
    }
  }
  return oldest;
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
  demoAbort?.abort();
  alertDashboardURL = "";
  servedDashboardURL = "";
  for (const stopper of stoppers) stopper();
  await Promise.all(
    listeners.map(async (listener) => {
      if (!(await listener.close(graceMs))) log.error("shutdown", { listener: listener.name, err: "context deadline exceeded" });
    }),
  );
  await maintenance.stop();
  close();
  gateway.close();
}

function close(): void {
  for (const closer of closers.splice(0)) closer();
}
