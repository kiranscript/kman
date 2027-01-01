// The redirect rule: kman follows no redirect, and an app that follows one must stay on kman, or it would take its
// virtual key to wherever the upstream points.
import type { Upstream } from "../registry/registry.ts";
import { escapePath } from "./target.ts";

const absolute = /^([a-z][a-z0-9+.-]*):([^]*)$/i;
const authority = /^\/\/(\[[0-9a-f:.]+\]|[^/?#:@[\]%]*)(?::(\d*))?(?=[/?#]|$)/i;

// What a Location becomes on kman, or undefined when it leads off the upstream or can't be read for certain. Clients read
// backslashes and repeated slashes more loosely than the standard does, so those are refused outright.
export function keepOnKman(location: string, upstream: Upstream): string | undefined {
  // oxlint-disable-next-line no-control-regex -- they are what is refused
  if (/[\\\0-\x1f\x7f]|^\/\/|%(?![0-9a-f]{2})/i.test(location)) return undefined;
  const [, scheme, rest] = absolute.exec(location) ?? [];
  // One relative already. A colon in its first segment would be read as a scheme.
  if (scheme === undefined) return /^[^/?#]*:/.test(location) ? undefined : location;
  const [whole, host, port] = authority.exec(rest) ?? [];
  if (whole === undefined || !sameOrigin(scheme, host, port, upstream)) return undefined;
  const target = rest.slice(whole.length);
  if (target.startsWith("//")) return undefined; // with the host gone, this would name one
  const [, path, tail] = /^([^?#]*)([^]*)$/.exec(target)!;
  return `${escapePath(path) || "/"}${tail.replaceAll(" ", "%20")}`;
}

function sameOrigin(scheme: string, host: string, port: string | undefined, { tls, serverName, ...upstream }: Upstream): boolean {
  const name = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (scheme.toLowerCase() !== (tls ? "https" : "http")) return false;
  if (name !== upstream.host.toLowerCase() && (serverName === "" || name !== serverName.toLowerCase())) return false;
  return (port ? Number(port) : tls ? 443 : 80) === upstream.port;
}
