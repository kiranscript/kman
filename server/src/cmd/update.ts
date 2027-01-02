// Asking GitHub for the latest release: the only network call kman makes on its own account, and only when the
// operator asked for it (ADR 0008).
import { quote } from "../token/text.ts";
import { openHTTPStream } from "./http-client.ts";

const releasesURL = "https://api.github.com/repos/kiranscript/kman/releases/latest";
const maxBody = 1 << 20;

export type Answer = { status: number; statusText: string; body: string };
export type Get = (url: string, headers: Record<string, string>, signal?: AbortSignal) => Promise<Answer>;

// GET over HTTPS as the operator's system does it: with the system's certificates and the operator's proxy settings.
export function httpsGet(env: Record<string, string | undefined>, timeoutMs = 15_000): Get {
  return async (url, headers, signal) => {
    const stream = await openHTTPStream(url, { env, proxy: "always", allowHTTP: false, headers, timeoutMs, signal });
    try {
      let body = "";
      stream.res.setEncoding("utf8");
      for await (const chunk of stream.res) {
        body += chunk as string;
        if (body.length > maxBody) throw new Error("the answer is too long");
      }
      return { status: stream.status, statusText: stream.statusText, body };
    } finally {
      stream.close();
    }
  };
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
    if (url !== "" && (!url.startsWith("https://") || /[\p{Cc}\p{Cf}\s]/u.test(url))) throw new Error("html_url is not a safe HTTPS URL");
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
