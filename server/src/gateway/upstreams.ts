// The connections to upstreams: HTTP/1.1, kept open and used again.
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import type { Upstream } from "../registry/registry.ts";

const connectTimeoutMs = 10_000; // to connect, and again for the TLS handshake

const pooled: http.AgentOptions = {
  keepAlive: true,
  keepAliveMsecs: 30_000, // between the system's own probes
  timeout: 90_000, // of a connection nobody uses
  maxFreeSockets: 256, // for one upstream
  // The variables that name a proxy are for other programs: a proxy must not get to see credentials.
  proxyEnv: undefined,
};

// Node gives up on each address of a name this soon, and by default sooner than a distant one can answer.
const perAddress = { autoSelectFamilyAttemptTimeout: 2500 };

class PlainAgent extends http.Agent {
  override createConnection(...args: Parameters<http.Agent["createConnection"]>) {
    return inTime(super.createConnection(...args) as net.Socket, "connect");
  }
}

class SecureAgent extends https.Agent {
  override createConnection(...args: Parameters<https.Agent["createConnection"]>) {
    return inTime(super.createConnection(...args) as net.Socket, "secureConnect");
  }
}

// Ends a connection that takes too long to be ready.
function inTime(socket: net.Socket, ready: "connect" | "secureConnect"): net.Socket {
  let what = "dial tcp: i/o timeout";
  const late = setTimeout(() => socket.destroy(new Error(what)), connectTimeoutMs);
  const stop = () => clearTimeout(late);
  if (ready === "secureConnect") {
    socket.once("connect", () => {
      what = "TLS handshake timeout";
      late.refresh();
    });
  }
  return socket.once(ready, stop).once("close", stop);
}

// Whom an upstream's certificate must chain to is the system's to say, and not Node's own list. One context serves every
// connection: making one means reading every certificate of the system.
const systemTrust = (): https.AgentOptions => ({ secureContext: tls.createSecureContext({ ca: tls.getCACertificates("system"), minVersion: "TLSv1.2" }) });

export class Upstreams {
  readonly #plain = new PlainAgent({ ...pooled, ...perAddress });
  readonly #secure: SecureAgent;
  // One for each server name, because it is part of what makes a connection trusted.
  readonly #named = new Map<string, SecureAgent>();
  readonly #trust: https.AgentOptions;

  // trust replaces the system's certificates, for a test or a warm-up that has an upstream of its own.
  constructor(trust: https.AgentOptions = systemTrust()) {
    // rejectUnauthorized is said, or a variable in the environment could turn the check off.
    this.#trust = { ...pooled, ...perAddress, rejectUnauthorized: true, ...trust };
    this.#secure = new SecureAgent(this.#trust);
  }

  // Sends a request's head. It follows no redirect, and waits for an answer however long a completion takes to begin.
  request(upstream: Upstream, options: { method: string; path: string; headers: http.OutgoingHttpHeaders }): http.ClientRequest {
    // An answer's head may be larger than Node takes by default.
    const all = { ...options, host: upstream.host, port: upstream.port, setDefaultHeaders: false, maxHeaderSize: 1 << 20 };
    return upstream.tls ? https.request({ ...all, agent: this.#agentFor(upstream.serverName) }) : http.request({ ...all, agent: this.#plain });
  }

  close(): void {
    for (const agent of [this.#plain, this.#secure, ...this.#named.values()]) agent.destroy();
  }

  #agentFor(serverName: string): SecureAgent {
    if (serverName === "") return this.#secure;
    let agent = this.#named.get(serverName);
    if (!agent) {
      const checkServerIdentity = (_host: string, certificate: tls.PeerCertificate) => tls.checkServerIdentity(serverName, certificate);
      // TLS can't ask for a server by its address.
      agent = new SecureAgent({ ...this.#trust, servername: net.isIP(serverName) ? "" : serverName, checkServerIdentity });
      this.#named.set(serverName, agent);
    }
    return agent;
  }
}

// A host of the upstream's as its Host header names it: with its port only when it is not the scheme's own, as an SDK
// talking to the upstream itself would send it.
export function hostHeader({ tls: secure, port, serverName, host }: Upstream): string {
  const name = serverName || host;
  const shown = name.includes(":") ? `[${name}]` : name;
  return port === (secure ? 443 : 80) ? shown : `${shown}:${port}`;
}
