// What an upstream is made of, and the presets it can be copied from.
import { checkPathRule, hasControl } from "../policy/paths.ts";
import { parseAddress } from "../token/address.ts";
import { quote } from "../token/text.ts";

// How a credential is presented to an upstream.
export type Auth = {
  style: string; // "header" or "basic"
  header: string; // the header style's template, such as "Authorization: Bearer {key}"
  basicUsername: string; // the basic style's username; without one, the secret is the whole user:password
};

// Everything about an upstream that a preset supplies: where it is and how it authenticates.
export type Spec = {
  profile: string;
  host: string;
  port: number;
  tls: boolean;
  serverName: string; // the TLS server name, when it is not host
  paths: string[];
  injectUsage: boolean;
  auth: Auth;
  sdkEnv: string; // the variable an SDK reads its key from
  sdkBasePath: string; // appended to kman's URL to make an SDK's base URL
};

// A template for a well-known upstream. An upstream copies its spec once, when it is added, and changes only when the
// operator syncs it.
export type Preset = { name: string; title: string; version: number; spec: Spec };

const keyPlaceholder = "{key}";
const headerName = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/; // an HTTP token (RFC 9110 §5.6.2)

// The headers the proxy owns, which a credential can't be put in: those of one hop, which it strips, and those that frame
// or route the request.
const ownHeaders = [
  "connection", "proxy-connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade", "host", "content-length",
];

// Throws the first thing wrong with a spec. The message names the field and is safe to show: a spec holds no secret.
export function checkSpec(spec: Spec): void {
  const { profile, host, port, tls, serverName, paths, injectUsage, auth, sdkEnv, sdkBasePath } = spec;
  if (!["openai", "anthropic", "generic"].includes(profile)) throw new Error(`profile ${quote(profile)}: use openai, anthropic or generic`);
  within(`host ${quote(host)}`, () => checkHost(host));
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`port ${port}: use 1 to 65535`);
  if (serverName !== "") {
    if (!tls) throw new Error("server name: it only applies with TLS");
    within(`server name ${quote(serverName)}`, () => checkHost(serverName));
  }
  if (paths.length === 0) throw new Error('path allowlist: give at least one rule, such as "POST /v1/things" ("* /**" allows everything)');
  for (const rule of paths) within(`path allowlist rule ${quote(rule)}`, () => checkPathRule(rule));
  if (injectUsage && profile !== "openai") throw new Error("inject usage: only the openai profile streams usage this way");
  checkAuth(auth);
  if (sdkEnv !== "" && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(sdkEnv)) throw new Error(`SDK env ${quote(sdkEnv)}: not an environment variable name`);
  if (sdkBasePath !== "" && (!sdkBasePath.startsWith("/") || sdkBasePath.endsWith("/") || /[?#\\ \t\r\n]/.test(sdkBasePath))) {
    throw new Error(`SDK base path ${quote(sdkBasePath)}: use a path such as /v1, without a trailing slash`);
  }
}

function checkAuth({ style, header, basicUsername }: Auth): void {
  if (style === "header") {
    if (basicUsername !== "") throw new Error("basic username: it only applies to basic auth");
    const colon = header.indexOf(":");
    const name = header.slice(0, Math.max(colon, 0)).trim();
    if (!headerName.test(name)) throw new Error(`auth header ${quote(header)}: use the form "Name: value {key}"`);
    if (ownHeaders.includes(name.toLowerCase())) throw new Error(`auth header ${quote(header)}: kman owns the ${name} header`);
    if (header.slice(colon + 1).split(keyPlaceholder).length !== 2) throw new Error(`auth header ${quote(header)}: the value must hold {key} once`);
    if (hasControl(header)) throw new Error("auth header: it holds a control character");
  } else if (style === "basic") {
    if (header !== "") throw new Error("auth header: it only applies to header auth");
    if (basicUsername.includes(":") || hasControl(basicUsername)) throw new Error("basic username: it may not hold a colon or a control character");
  } else throw new Error(`auth style ${quote(style)}: use header or basic`);
}

// A host name or an IP address, with nothing else: no scheme, port, user or path.
function checkHost(host: string): void {
  if (host === "" || host.length > 253) throw new Error("use a host name or IP address of 1 to 253 characters");
  if (/^[A-Za-z0-9._-]+$/.test(host) || parseAddress(host)?.zone === "") return;
  throw new Error("use a host name or IP address, with no scheme, port or path");
}

function within(what: string, check: () => void): void {
  try {
    check();
  } catch (err) {
    throw new Error(`${what}: ${(err as Error).message}`, { cause: err });
  }
}
