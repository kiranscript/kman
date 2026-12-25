import http from "node:http";
import https from "node:https";
import path from "node:path";
import tls from "node:tls";
import { livePath, readyPath } from "../run/health.ts";
import { isUnspecified, parseAddress, plain } from "../token/address.ts";
import { errorText } from "../token/text.ts";
import { configFile, hasTLS, loadConfig } from "./config.ts";
import { parseCommand } from "./flags.ts";
import { joinHostPort, splitHostPort } from "./hostport.ts";
import { resolveConfigDir } from "./paths.ts";
import type { Env, Sys } from "./sys.ts";
import type { Answer } from "./update.ts";

const command = {
  usage: "healthcheck [--config-dir dir] [--url url] [--live]",
  summary: "Ask a running kman whether it can serve requests; exits 0 when ready, for a container HEALTHCHECK or a monitor.",
  flags: [
    { name: "config-dir", takes: "string", usage: "the config directory whose kman.yaml names the proxy listener (default ~/.config/kman, or %APPDATA%\\kman on Windows)" },
    { name: "live", usage: `ask only whether the process answers (${livePath}), not whether it can serve (${readyPath})` },
    { name: "url", takes: "string", usage: `the URL to ask instead, such as http://127.0.0.1:8080${readyPath}` },
  ],
} as const;

const timeoutMs = 5000; // longer than the readiness check's own
const maxBody = 4 << 10;
const maxRedirects = 10;

// Asks a running kman whether it is ready, for a container or a monitor that has no curl.
export async function healthcheck(args: string[], { stdout, stderr, env }: Sys): Promise<number> {
  const parsed = parseCommand(command, args, stderr);
  if (!parsed.ok) return parsed.code;
  const fail = (why: string) => {
    stderr.write(`kman healthcheck: ${why}\n`);
    return 1;
  };
  let { url } = parsed.flags;
  if (url === "") {
    try {
      url = proxyURL(parsed.flags["config-dir"], env) + (parsed.flags.live ? livePath : readyPath);
    } catch (err) {
      return fail(`${errorText(err)}; pass --url`);
    }
  }
  let answer: Answer;
  try {
    answer = await ask(new URL(url), AbortSignal.timeout(timeoutMs));
  } catch (err) {
    return fail(`Get "${url}": ${errorText(err)}`);
  }
  if (answer.status !== 200) return fail(`${url}: ${answer.status} ${answer.statusText} ${answer.body.trim()}`);
  let status: unknown;
  try {
    ({ status } = JSON.parse(answer.body) as { status?: unknown });
  } catch {
    // Something else that answers 200, which was the question.
  }
  stdout.write(`${typeof status === "string" ? status : ""}\n`);
  return 0;
}

// Where kman.yaml says the proxy listens, as a client on this machine reaches it.
function proxyURL(configDir: string, env: Env): string {
  const config = loadConfig(path.join(resolveConfigDir(configDir, env), configFile), env);
  const [listens, port] = splitHostPort(config.proxy_listen);
  const address = parseAddress(listens || "0.0.0.0");
  const everywhere = address && isUnspecified(address);
  const host = !everywhere ? listens : plain(address).length === 4 ? "127.0.0.1" : "::1";
  return `${hasTLS(config.tls.proxy) ? "https" : "http"}://${joinHostPort(host, port)}`;
}

// It uses no proxy: the check is of this kman, not of whatever HTTPS_PROXY names.
function ask(url: URL, signal: AbortSignal, redirects = 0): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const answered = (res: http.IncomingMessage) => {
      const { statusCode: status = 0, statusMessage: statusText = "" } = res;
      if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
        res.destroy();
        if (redirects === maxRedirects) return reject(new Error(`stopped after ${maxRedirects} redirects`));
        return resolve(ask(new URL(res.headers.location, url), signal, redirects + 1));
      }
      let body = "";
      const done = () => resolve({ status, statusText, body: body.slice(0, maxBody) });
      res.setEncoding("utf8").on("error", reject).on("end", done);
      res.on("data", (chunk: string) => {
        body += chunk;
        if (body.length < maxBody) return;
        done();
        res.destroy();
      });
    };
    const request =
      url.protocol === "https:"
        ? https.get(url, { agent: new https.Agent({ ca: tls.getCACertificates("system") }), signal }, answered)
        : http.get(url, { agent: new http.Agent(), signal }, answered);
    request.on("error", (err) => reject(signal.aborted ? new Error(`no answer within ${timeoutMs / 1000} seconds`, { cause: err }) : err));
  });
}
