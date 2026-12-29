// The requests to channels: the only thing in alerts that reaches the network. An alert goes to the address that the
// operator gave and nowhere else: no redirect is followed, and no variable that names a proxy is looked at.
import http from "node:http";
import https from "node:https";
import tls from "node:tls";
import { domainToASCII } from "node:url";
import { systemError } from "../token/text.ts";
import { parseWebAddress } from "../token/url.ts";
import type { Message } from "./render.ts";

export type Answer = { status: number; retryAfter: string | undefined };

// Posts a message, and returns as soon as it is answered. It throws why there was no answer, without the address: that of a
// Slack channel is a secret.
export type Send = (url: string, message: Message, signal: AbortSignal) => Promise<Answer>;

// Every alert has a connection of its own, so that none is lost on one that the channel has just closed.
const alone: http.AgentOptions = { keepAlive: false, proxyEnv: undefined, autoSelectFamilyAttemptTimeout: 2500 };

// ca replaces the system's certificates, for a test.
export function sender(ca?: string[]): Send {
  const plain = new http.Agent(alone);
  let secure: https.Agent | undefined; // made when it is needed: it reads every certificate of the system
  const secured = () => (secure ??= new https.Agent({ ...alone, rejectUnauthorized: true, secureContext: tls.createSecureContext({ ca: ca ?? tls.getCACertificates("system"), minVersion: "TLSv1.2" }) }));
  return async (url, { body, headers }, signal) => {
    const to = parseWebAddress(url);
    const host = to && (to.name.includes(":") ? to.name : domainToASCII(to.name));
    if (!host || !["http", "https"].includes(to.scheme)) throw new Error("its address is not usable");
    const options: http.RequestOptions = {
      method: "POST", host, port: to.port || undefined, path: to.target, signal, maxHeaderSize: 1 << 20,
      headers: { ...headers, Host: hostHeader(host, to.port), "Content-Length": Buffer.byteLength(body) },
    };
    try {
      return await new Promise<Answer>((resolve, reject) => {
        const req = to.scheme === "https" ? https.request({ ...options, agent: secured() }) : http.request({ ...options, agent: plain });
        const answered = ({ statusCode = 0, headers }: http.IncomingMessage, socket?: { destroy(): void }) => {
          resolve({ status: statusCode, retryAfter: headers["retry-after"] });
          socket?.destroy();
          req.destroy();
        };
        req.on("response", answered).on("upgrade", answered).on("error", reject);
        req.end(body);
      });
    } catch (err) {
      throw new Error(why(err as Error)); // oxlint-disable-line eslint/preserve-caught-error -- the cause may hold the address
    }
  };
}

const hostHeader = (host: string, port: string) => `${host.includes(":") ? `[${host}]` : host}${port === "" ? "" : `:${port}`}`;

// Why a request failed. Node's own messages may hold the address, so only what is known to hold none is passed on.
function why(err: Error & { code?: string; syscall?: string; errno?: number; errors?: Error[] }): string {
  const first = err.errors?.[0]; // of a name with several addresses, all of which failed
  if (first) return why(first);
  const { code = "", syscall = "", errno } = err;
  if (syscall === "getaddrinfo") return "dial: no such host";
  if (typeof errno === "number" && syscall !== "") return `${syscall === "connect" ? "dial" : syscall}: ${syscall}: ${systemError(code, errno)}`;
  if (code === "ECONNRESET") return "EOF";
  if (code === "ERR_TLS_CERT_ALTNAME_INVALID") return "its certificate is for another host";
  return code === "" ? "the connection failed" : `the connection failed: ${code}`;
}
