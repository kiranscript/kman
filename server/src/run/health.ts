// The health routes on the proxy listener. They are under /kman/, a path no provider API uses, so they never hide an
// upstream's own.
import type { Logger } from "../token/log.ts";
import { errorText } from "../token/text.ts";
import { answer } from "./answer.ts";
import type { Handler } from "./listeners.ts";

export const livePath = "/kman/healthz";
export const readyPath = "/kman/readyz";

// How long a readiness answer is reused. The routes need no credential, so this bounds how often a caller can make
// kman take the store's write lock.
const reuseMs = 1000;

export type Checks = {
  masterKey: () => boolean; // whether the data key is unlocked, from startup until shutdown
  store: () => Promise<void>; // takes the store's write lock and lets it go
  spendRefused: () => boolean; // whether spend has failed to reach the store for so long that capped keys are refused
};

// The body names each check and whether it passed, and nothing else: no key, upstream, path or error text.
type Report = { status: "ready" | "not_ready"; checks: { master_key: string; store: string; spend_flush: string } };

export class Readiness {
  readonly #checks: Checks;
  readonly #now: () => number;
  readonly #log: Logger;
  #at = -Infinity;
  #last: Promise<Report> | undefined;

  constructor(checks: Checks, now: () => number, log: Logger) {
    this.#checks = checks;
    this.#now = now;
    this.#log = log;
  }

  report(): Promise<Report> {
    const now = this.#now();
    if (!this.#last || now - this.#at >= reuseMs) {
      const before = this.#last;
      this.#at = Infinity; // whoever asks meanwhile waits for this one
      this.#last = this.#probe(before).then((report) => {
        this.#at = now;
        return report;
      });
    }
    return this.#last;
  }

  async #probe(before: Promise<Report> | undefined): Promise<Report> {
    const last = await before;
    let storeError: Error | undefined;
    try {
      await this.#checks.store();
    } catch (err) {
      storeError = err as Error;
    }
    const said = (ok: boolean) => (ok ? "ok" : "failing");
    const checks = { master_key: said(this.#checks.masterKey()), store: said(!storeError), spend_flush: said(!this.#checks.spendRefused()) };
    const ready = Object.values(checks).every((c) => c === "ok");
    // A change is logged once, with what the body leaves out.
    if (last ? JSON.stringify(last.checks) !== JSON.stringify(checks) : !ready) {
      if (ready) this.#log.info("kman is ready again");
      else this.#log.warn("kman is not ready", { master_key: checks.master_key, store: checks.store, store_err: storeError && errorText(storeError), spend_flush: checks.spend_flush });
    }
    return { status: ready ? "ready" : "not_ready", checks };
  }
}

// Answers the health routes, and leaves every other path to the proxy exactly as it came.
export function withHealth(proxy: Handler, readiness: Readiness): Handler {
  return async (req, res) => {
    const path = pathOf(req.url ?? "");
    if (path !== livePath && path !== readyPath) return proxy(req, res);
    if (req.method !== "GET" && req.method !== "HEAD") {
      return answer(req, res, 405, "method not allowed\n", { Allow: "GET, HEAD", "Content-Type": "text/plain; charset=utf-8", "X-Content-Type-Options": "nosniff" });
    }
    const body = path === livePath ? { status: "ok" } : await readiness.report();
    answer(req, res, body.status === "not_ready" ? 503 : 200, `${JSON.stringify(body)}\n`, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  };
}

function pathOf(url: string): string {
  const path = url.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?]*/i, "").split("?", 1)[0];
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}
