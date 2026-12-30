// Asking GitHub for the latest release: the only network call kman makes on its own account, and only when the
// operator asked for it (ADR 0008).
import type { ClientRequest } from "node:http";
import https from "node:https";
import tls from "node:tls";
import { quote } from "../token/text.ts";

const releasesURL = "https://api.github.com/repos/kiranscript/kman/releases/latest";
const maxBody = 1 << 20;
const maxRedirects = 10;

export type Answer = { status: number; statusText: string; body: string };
export type Get = (url: string, headers: Record<string, string>, signal?: AbortSignal) => Promise<Answer>;

// GET over HTTPS as the operator's system does it: with the system's certificates and the operator's proxy settings.
export function httpsGet(env: Record<string, string | undefined>, timeoutMs = 15_000): Get {
  const proxy = env["HTTPS_PROXY"] || env["https_proxy"] || "";
  const proxyEnv = {
    https_proxy: proxy === "" || proxy.includes("://") ? proxy : `http://${proxy}`,
    no_proxy: env["NO_PROXY"] || env["no_proxy"] || "",
  };
  return (url, headers, signal) =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
      // An agent waiting for a proxy sees neither an abort signal nor its request destroyed. It needs its own timeout to
      // let go of that connection.
      const agent = new https.Agent({ proxyEnv, ca: tls.getCACertificates("system"), timeout: timeoutMs });
      const onAbort = () => fail(signal!.reason instanceof Error ? signal!.reason : new Error("aborted"));
      const timer = setTimeout(() => done(() => reject(new Error(`no answer within ${timeoutMs / 1000} seconds`))), timeoutMs);
      signal?.addEventListener("abort", onAbort, { once: true });
      let req: ClientRequest | undefined;
      const done = (settle: () => void) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        settle();
        req?.destroy();
        agent.destroy();
      };
      const fail = (err: Error) => done(() => reject(err));
      const ask = (from: URL, redirects: number) => {
        req = https.get(from, { agent, headers }, (res) => {
          const { statusCode: status = 0, statusMessage: statusText = "" } = res;
          if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
            res.resume();
            if (redirects === maxRedirects) return fail(new Error(`stopped after ${maxRedirects} redirects`));
            const to = new URL(res.headers.location, from);
            return to.protocol === "https:" ? ask(to, redirects + 1) : fail(new Error(`redirected to ${to.protocol}, not https:`));
          }
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => {
            body += chunk;
            if (body.length > maxBody) fail(new Error("the answer is too long"));
          });
          res.on("error", fail);
          res.on("end", () => done(() => resolve({ status, statusText, body })));
        });
        req.on("error", fail);
      };
      ask(new URL(url), 0);
    });
}

export type Release = { tag: string; url: string };

// The request carries the program and its version as the User-Agent, which GitHub requires, and nothing else: no
// install id, no key, no token, no query.
export async function latestRelease(get: Get, current: string, signal?: AbortSignal): Promise<Release> {
  let answer: Answer;
  try {
    answer = await get(releasesURL, { "User-Agent": current ? `kman/${current}` : "kman", Accept: "application/vnd.github+json" }, signal);
  } catch (err) {
    throw new Error(`ask GitHub for the latest release: ${(err as Error).message}`, { cause: err });
  }
  if (answer.status !== 200) throw new Error(`GitHub answered ${answer.status} ${answer.statusText} for the latest release`);
  const { tag, url } = readRelease(answer.body);
  if (tag === "") throw new Error("GitHub's answer names no release");
  if (!parseRelease(tag)) throw new Error(`GitHub's latest release ${quote(tag)} is not a version`);
  return { tag, url };
}

function readRelease(body: string): Release {
  try {
    const { tag_name: tag = "", html_url: url = "" } = (JSON.parse(body) ?? {}) as Record<string, unknown>;
    if (typeof tag !== "string" || typeof url !== "string") throw new Error("tag_name and html_url are not text");
    return { tag, url };
  } catch (err) {
    throw new Error(`GitHub's answer is not the releases JSON: ${(err as Error).message}`, { cause: err });
  }
}

function parseRelease(version: string): { numbers: number[]; pre: string } | undefined {
  const m = /^v?(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-([0-9A-Za-z.]+))?$/.exec(version);
  return m ? { numbers: m.slice(1, 4).map(Number), pre: m[4] ?? "" } : undefined;
}

// Whether latest is a newer release than current. Undefined when they can't be compared: a build that is not a
// release, such as one from source or one between tags, where "newer" would be a guess.
export function newerRelease(current: string, latest: string): boolean | undefined {
  const c = parseRelease(current);
  const l = parseRelease(latest);
  if (!c || !l) return undefined;
  const i = c.numbers.findIndex((n, at) => n !== l.numbers[at]);
  if (i >= 0) return l.numbers[i] > c.numbers[i];
  if (c.pre === l.pre || c.pre === "") return false;
  return l.pre === "" || l.pre > c.pre;
}
