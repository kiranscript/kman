// The address of a web server as Go's net/url reads it, which decides what an operator may give. URL of the platform is
// not used: it rewrites hosts and paths, and an address is asked for and shown as it was written.
import { parseAddress } from "./address.ts";
import { decodeUTF8 } from "./json.ts";

export type WebAddress = {
  scheme: string; // in lower case
  login: boolean; // it holds a name or a password
  host: string; // as written, with its port
  name: string; // the host without its port and brackets
  port: string; // empty when none was given
  target: string; // the path and the query, as a request asks for them
};

const badEscape = /%(?![0-9a-f]{2})/i;
const loginText = /^[A-Za-z0-9\-._:~!$&'()*+,;=%@]*$/;
const nameText = /^(?:[A-Za-z0-9!"$&'()*+,\-.;<=>\]_~]|[^\0-\x7f]|%25|%[89a-f][0-9a-f])+$/i;

// Returns undefined for what is no address with a scheme and a host.
export function parseWebAddress(text: string): WebAddress | undefined {
  if (/[\0-\x1f\x7f]/.test(text)) return undefined; // oxlint-disable-line eslint/no-control-regex
  const m = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)([^?#]*)(\?[^#]*)?(?:#(.*))?$/is.exec(text);
  if (!m) return undefined;
  const [, scheme, authority, path, query = "", fragment = ""] = m;
  const at = authority.lastIndexOf("@");
  const login = authority.slice(0, Math.max(0, at));
  if (!loginText.test(login) || [login, path, fragment].some((part) => badEscape.test(part))) return undefined;
  const host = parseHost(authority.slice(at + 1));
  return host && { scheme: scheme.toLowerCase(), login: at >= 0, ...host, target: escaped((path || "/") + query) };
}

function parseHost(text: string): Pick<WebAddress, "host" | "name" | "port"> | undefined {
  const bracketed = /^\[([^[]*)\](:\d*)?$/.exec(text);
  const [, written, port = ""] = bracketed ?? /^([^:[]*)(:\d*)?$/.exec(text) ?? [];
  if (!written) return undefined;
  const name = unescaped(written);
  if (bracketed ? parseAddress(name)?.bytes.length !== 16 : !nameText.test(written)) return undefined;
  return { host: (bracketed ? `[${name}]` : name) + port, name, port: port.slice(1) };
}

const unescaped = (text: string) => text.replace(/(?:%[0-9a-f]{2})+/gi, (bytes) => decodeUTF8(Buffer.from(bytes.replaceAll("%", ""), "hex")));

// What a request line can't hold is escaped, and all that it can stays as it is.
const escaped = (target: string) => target.replace(/[^\x21\x23-\x3b\x3d\x3f-\x5b\x5d\x5f\x61-\x7a\x7e]+/g, encodeURIComponent);

// Whether text is an http or https URL with a non-empty host and no embedded credentials.
export function isPlainHTTPURL(text: string): boolean {
  const url = URL.parse(text);
  return url !== null && (url.protocol === "http:" || url.protocol === "https:") && url.host !== "" && /^https?:\/\/[^/?#@]/i.test(text) && url.username === "" && url.password === "" && !/^[^/]*\/\/[^/?#]*@/.test(text);
}
