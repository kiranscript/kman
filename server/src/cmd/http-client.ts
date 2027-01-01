// Shared outbound HTTP/HTTPS stream opener for cmd/ callers (update check, GeoIP downloads, healthcheck).
// Handles system CA certificates, proxy modes, bounded redirects, timeouts, and abort cleanup in one place.
import http, { type ClientRequest, type IncomingMessage } from "node:http";
import https from "node:https";
import tls from "node:tls";
import { errorText } from "../token/text.ts";
import { isLoopbackHost } from "./hostport.ts";
import type { Env } from "./sys.ts";

const defaultMaxRedirects = 10;
const redirectStatuses = [301, 302, 303, 307, 308];

export type HTTPStreamOptions = {
  env?: Env;
  proxy: "always" | "non-loopback" | "none";
  allowHTTP: boolean;
  allowDowngrade?: boolean;
  headers?: Record<string, string>;
  timeoutMs: number;
  signal?: AbortSignal;
  maxRedirects?: number;
};

export type HTTPStream = {
  status: number;
  statusText: string;
  res: IncomingMessage;
  close: () => void;
};

export function openHTTPStream(urlText: string, options: HTTPStreamOptions): Promise<HTTPStream> {
  const { env = {}, proxy, allowHTTP, allowDowngrade = false, headers, timeoutMs, signal, maxRedirects = defaultMaxRedirects } = options;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError(signal));
      return;
    }
    let settled = false;
    let currentReq: ClientRequest | undefined;
    let currentAgent: http.Agent | https.Agent | undefined;
    let activeRes: IncomingMessage | undefined;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const destroy = () => {
      currentReq?.destroy();
      currentAgent?.destroy();
    };
    const fail = (err: Error) => {
      if (settled) {
        activeRes?.destroy(err);
        cleanup();
        destroy();
        return;
      }
      settled = true;
      cleanup();
      destroy();
      reject(err);
    };
    const onAbort = () => fail(abortError(signal!));
    const timer = setTimeout(() => fail(new Error(`no answer within ${timeoutMs / 1000} seconds`)), timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });

    const ask = (target: URL, redirects: number) => {
      const validProtocol = allowHTTP ? target.protocol === "http:" || target.protocol === "https:" : target.protocol === "https:";
      if (!validProtocol) return fail(new Error(`unsupported URL scheme ${target.protocol}`));
      currentAgent?.destroy();
      const agent = makeAgent(target, env, proxy, timeoutMs);
      currentAgent = agent;
      const client = target.protocol === "https:" ? https : http;
      const req = client.get(target, { agent, ...(headers && { headers }) }, (res) => {
        const status = res.statusCode ?? 0;
        const statusText = res.statusMessage ?? "";
        if (redirectStatuses.includes(status) && res.headers.location) {
          res.resume();
          if (redirects >= maxRedirects) return fail(new Error(`stopped after ${maxRedirects} redirects`));
          let next: URL;
          try {
            next = new URL(res.headers.location, target);
          } catch (err) {
            return fail(new Error(`invalid redirect URL: ${errorText(err)}`));
          }
          if (!allowDowngrade && target.protocol === "https:" && next.protocol !== "https:") {
            return fail(new Error(`redirected to ${next.protocol}, not https:`));
          }
          if (!allowHTTP && next.protocol !== "https:") {
            return fail(new Error(`redirected to ${next.protocol}, not https:`));
          }
          if (next.protocol !== "http:" && next.protocol !== "https:") {
            return fail(new Error(`redirected to unsupported scheme ${next.protocol}`));
          }
          return ask(next, redirects + 1);
        }
        if (settled) {
          res.destroy();
          return;
        }
        activeRes = res;
        settled = true;
        resolve({
          status,
          statusText,
          res,
          close: () => {
            cleanup();
            res.destroy();
            destroy();
          },
        });
      });
      currentReq = req;
      req.on("error", (err) => fail(err));
    };

    try {
      ask(new URL(urlText), 0);
    } catch (err) {
      fail(err instanceof Error ? err : new Error(errorText(err)));
    }
  });
}

function makeAgent(target: URL, env: Env, proxy: HTTPStreamOptions["proxy"], timeoutMs: number): http.Agent | https.Agent {
  const host = target.hostname.replace(/^\[(.*)\]$/, "$1");
  const useProxy = proxy === "always" || (proxy === "non-loopback" && !isLoopbackHost(host));
  const normalizeProxy = (raw: string | undefined) => (!raw ? "" : raw.includes("://") ? raw : `http://${raw}`);
  const noProxy = env["NO_PROXY"] || env["no_proxy"] || "";
  if (target.protocol === "https:") {
    const httpsProxy = useProxy ? normalizeProxy(env["HTTPS_PROXY"] || env["https_proxy"]) : "";
    return httpsProxy
      ? new https.Agent({ proxyEnv: { https_proxy: httpsProxy, no_proxy: noProxy }, ca: tls.getCACertificates("system"), timeout: timeoutMs })
      : new https.Agent({ ca: tls.getCACertificates("system"), timeout: timeoutMs });
  }
  const httpProxy = useProxy ? normalizeProxy(env["HTTP_PROXY"] || env["http_proxy"]) : "";
  return httpProxy
    ? new http.Agent({ proxyEnv: { http_proxy: httpProxy, no_proxy: noProxy }, timeout: timeoutMs })
    : new http.Agent({ timeout: timeoutMs });
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error("aborted");
}
