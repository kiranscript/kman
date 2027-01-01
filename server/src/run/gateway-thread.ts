// The main thread: the proxy listener and all that a proxied request needs, in memory. It never touches the database,
// so nothing the control thread does can hold a request up.
import type { Worker } from "node:worker_threads";
import type { Config } from "../cmd/config.ts";
import { eventOf } from "../gateway/event.ts";
import { Gateway } from "../gateway/gateway.ts";
import { Limiter } from "../limiter/limiter.ts";
import { Meter } from "../meter/meter.ts";
import { builtin } from "../pricing/builtin.ts";
import { Prices } from "../pricing/table.ts";
import { Registry } from "../registry/registry.ts";
import type { Network } from "../token/address.ts";
import { GeoIP } from "../policy/geoip.ts";
import type { Logger } from "../token/log.ts";
import { Credentials } from "../vault/credentials.ts";
import { Control, type Change } from "./control.ts";
import { Readiness, withHealth } from "./health.ts";
import { Listener } from "./listeners.ts";
import type { ServedDashboard } from "./messages.ts";
import { Outbox } from "./outbox.ts";
import { Saver } from "./spend.ts";
import { warmUp } from "./warm.ts";

// How long requests in flight may take to end once kman is asked to stop.
const shutdownGraceMs = 10_000;
const probeTimeoutMs = 2000;
const lastSaveMs = 10_000; // how long the last of the spend may take to reach the store, and then the last of the events

// What a kman that serves tells whoever started it.
export type Served = { proxyURL: string; dashboard?: ServedDashboard };

export type GatewayOptions = {
  config: Config;
  geoip?: Pick<GeoIP, "hasCountries" | "lookup">; // the databases that kman starts with
  demo?: boolean;
  log: Logger;
  now: () => number; // Unix milliseconds
  monotonic: () => number; // milliseconds, from a clock that nobody sets
  warmUpMs: number; // how long to warm up before the proxy opens, or 0
  ready?: (served: Served) => Promise<void>; // called once kman serves; it shuts down only after this has returned
  stop: AbortSignal; // aborted when kman is asked to stop
};

// Serves until it is asked to stop. It throws when kman could not start, when a listener failed and when a thread did.
export async function runGateway(worker: Worker, { config, geoip, demo, log, now, monotonic, warmUpMs, ready, stop }: GatewayOptions): Promise<void> {
  const registry = new Registry();
  const credentials = new Credentials();
  let trustedProxies: readonly Network[] = [];
  let currentGeoIP: Pick<GeoIP, "hasCountries" | "lookup"> | undefined = geoip;
  const prices = new Prices(builtin());
  const meter = new Meter({ prices, monotonic });
  const outbox = new Outbox({ send: (batch) => control.take(batch), log });
  const gateway = new Gateway({
    lookup: (id) => registry.lookup(id), credentials, now, limiter: new Limiter({ now: monotonic }), meter, log, trustedProxies: () => trustedProxies, geoip: () => currentGeoIP,
    emit: (x) => outbox.emit(eventOf(x, now())),
  });
  const applyChange = ({ change, secrets }: Pick<Change, "change" | "secrets">) => {
    for (const [id, secret] of secrets) credentials.put(id, secret);
    registry.apply(change);
    for (const id of credentials.ids()) if (!registry.snapshot.credentials.has(id)) credentials.delete(id);
  };
  const control = new Control(
    worker,
    applyChange,
    (settings) => (trustedProxies = settings.trustedProxies),
    {
      meter,
      prices,
      now,
      onGeoIP: (files) => {
        currentGeoIP = new GeoIP(files);
      },
      onRestore: ({ change, secrets, overrides, trustedProxies: proxies, timeZone, spendRows }) => {
        applyChange({ change, secrets });
        prices.setOverrides(overrides);
        trustedProxies = proxies;
        meter.reload(timeZone, spendRows);
      },
    },
  );
  const listenerFailed = Promise.withResolvers<Error>();
  void control.listenerFailed.then(listenerFailed.resolve);
  const asked = new Promise<void>((resolve) => stop.addEventListener("abort", () => resolve(), { once: true }));
  if (stop.aborted) throw new Error("asked to stop");
  // While kman starts there is nothing to finish: SQLite survives a process that ends halfway.
  const during = <T>(step: Promise<T>) => Promise.race([step, control.died, asked.then(() => Promise.reject<never>(new Error("asked to stop")))]);

  const warming = new AbortController();
  const warm = async () => {
    if (warmUpMs === 0) return;
    try {
      await warmUp({ now: monotonic, ms: warmUpMs, stop: warming.signal });
    } catch (err) {
      log.warn("the warm-up failed, so the first answers may be slow", { err: err as Error });
    }
  };
  let proxy: Listener | undefined;
  let saver: Saver | undefined;
  let controlStopped = false;
  try {
    const warmed = warm();
    await during(control.loaded);
    const locked = geoip?.hasCountries ? [] : [...registry.snapshot.keys.values()].filter((key) => key.compiled.countryLocked).map((key) => key.id);
    if (locked.length > 0) {
      await control.stop(0);
      controlStopped = true;
      throw new Error(noCountries(locked));
    }
    await during(warmed);
    const readiness = new Readiness({ masterKey: () => credentials.open, store: () => control.probe(probeTimeoutMs), spendRefused: () => meter.failedClosed() }, monotonic, log);
    try {
      proxy = await Listener.open({
        name: "proxy",
        address: config.proxy_listen,
        tls: config.tls.proxy,
        handler: withHealth(gateway.handler, readiness),
        asksForBodies: true,
        log,
        failed: listenerFailed.resolve,
      });
    } catch (err) {
      await control.stop(0);
      controlStopped = true;
      throw err;
    }
    saver = new Saver({ meter, save: (rows) => control.save(rows), log });
    control.listen(proxy.url);
    const dashboard = await during(control.listening);
    log.info("kman is running");
    const seedFailed = Promise.withResolvers<Error>();
    const told = (async () => {
      if (demo) {
        const onAbort = () => control.abortDemo();
        stop.addEventListener("abort", onAbort, { once: true });
        try {
          await control.seedDemo();
        } catch (err) {
          if (!stop.aborted) seedFailed.resolve(err instanceof Error ? err : new Error(String(err)));
          return;
        } finally {
          stop.removeEventListener("abort", onAbort);
        }
        if (stop.aborted) return;
      }
      await ready?.({ proxyURL: proxy.url, dashboard });
    })();

    const failure = await Promise.race([asked, listenerFailed.promise, control.died, seedFailed.promise]);
    if (failure) log.error("a listener failed; shutting down", { err: failure });
    else log.info("shutting down");
    await told;
    const deadline = monotonic() + shutdownGraceMs;
    if (!(await Promise.race([proxy.close(shutdownGraceMs), control.died]))) log.error("shutdown", { listener: "proxy", err: "context deadline exceeded" });
    gateway.close(); // charges what was cut off
    await saver.finish(lastSaveMs);
    await outbox.finish(lastSaveMs);
    await control.stop(Math.max(0, deadline - monotonic()));
    controlStopped = true;
    if (failure) throw failure;
  } finally {
    warming.abort();
    saver?.stop();
    outbox.stop();
    await proxy?.close(0);
    gateway.close();
    credentials.close();
    if (!controlStopped) await worker.terminate();
  }
}

// The gateway would refuse these keys' requests, as when geoip was taken out of kman.yaml after the locks were set. To stop
// says why before anyone sees a key fail.
const noCountries = (keys: string[]) =>
  `these keys are locked to countries, and kman.yaml sets no geoip country_db to check them against: ${keys.sort().join(", ")}. ` +
  "Download GeoIP databases in Settings -> GeoIP (/ui/settings/geoip) (or set geoip.country_db), or remove the country lock";
