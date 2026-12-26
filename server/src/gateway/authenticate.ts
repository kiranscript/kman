// Finds a request's key where its app put it, and says whether it works.
import type { Key, Route } from "../registry/registry.ts";
import { isKeyShaped, parse, sameHash } from "../token/token.ts";
import type { Refusal } from "./errors.ts";
import { first, holdsKey, trimmed, withoutBearer, type Headers } from "./headers.ts";

export type Lookup = (keyId: string) => Route | undefined;

// A route with somewhere to forward to.
export type LiveRoute = Required<Route>;

export type Found = {
  keyId: string; // the key whose secret the request holds, or empty: what a refused request may be known by
  route?: LiveRoute; // set when it may go on
  use?: Alarm; // set for a use that is told at once
  unproven?: Unproven; // set for a secret that is not the key's, or no longer
  refusal: Refusal;
};

// The key whose id came with a wrong secret. An id is no secret, so the request need not have anything to do with the key,
// but for when the secret is one that a rotation replaced. replacedAt says when that was, and is 0 for any other.
export type Unproven = { keyId: string; replacedAt: number };

// The secret of a disabled key, or of a canary, which nobody should have.
export type Alarm = "disabled" | "canary";

const invalid: Refusal = { code: "invalid_key" };
const nobody: Found = { keyId: "", refusal: invalid };

// A token's checksum is checked before anything looks it up, and a key's state is told only to who holds its secret.
// Whether a key id exists, and whether a secret was rotated out, is told to nobody: only the event knows.
export function authenticate(headers: Headers, lookup: Lookup, now: number): Found {
  const presented = presentedKey(headers);
  const token = parse(presented);
  if (token.kind !== "virtual key") return { keyId: "", refusal: { code: "invalid_key", message: noKmanKey(headers, presented) } };
  const { key, credential, upstream } = lookup(token.id) ?? {};
  if (!key) return nobody;
  if (!secretWorks(key, token.hash, now)) {
    // A canary's events say that it was used, which takes its secret.
    return key.credentialId === "" ? nobody : { ...nobody, unproven: { keyId: key.id, replacedAt: replacedAt(key, token.hash, now) } };
  }
  const refused = (code: Refusal["code"], use?: Alarm): Found => ({ keyId: key.id, use, refusal: { code } });
  if (key.status === "revoked") return refused("key_revoked");
  if (key.status === "disabled") return refused("key_disabled", "disabled");
  if (key.status !== "active") return refused("invalid_key"); // fail closed on a status this kman doesn't know
  if (key.expiresAt !== 0 && now >= key.expiresAt) return refused("key_expired");
  // A canary has no credential on purpose, and looks like any other bad key.
  if (key.credentialId === "") return refused("invalid_key", "canary");
  if (!credential || !upstream) return refused("invalid_key");
  return { keyId: key.id, route: { key, credential, upstream }, refusal: invalid };
}

// Looks at every secret, in constant time, so that timing tells nothing about which one matched.
function secretWorks({ secrets }: Key, hash: Uint8Array, now: number): boolean {
  let works = false;
  for (const secret of secrets) if (sameHash(secret.hash, hash) && (secret.validUntil === 0 || now < secret.validUntil)) works = true;
  return works;
}

// When a rotation replaced the secret, if it is one that the key has retired, or 0. It looks at every one, as above.
function replacedAt({ retired }: Key, hash: Uint8Array, now: number): number {
  let at = 0;
  for (const secret of retired) if (sameHash(secret.hash, hash) && now >= secret.from && now < secret.until) at = secret.replacedAt;
  return at;
}

// The virtual key where an app's SDK puts it: in Authorization as Bearer, GitHub's token scheme, bare, or Basic with the
// key as the username or the password; in x-api-key; or, for SDKs that send their key in a provider's header such as
// X-Postmark-Server-Token, in any header by its prefix, the lowest name first.
function presentedKey(headers: Headers): string {
  const authorization = fromAuthorization(first(headers["authorization"]));
  if (holdsKey(authorization)) return authorization;
  const others = Object.keys(headers).filter((name) => holdsKey(first(headers[name])));
  const name = others.includes("x-api-key") ? "x-api-key" : others.sort()[0];
  return name === undefined ? authorization : withoutBearer(first(headers[name]));
}

function fromAuthorization(value: string): string {
  const text = trimmed(value);
  const space = text.indexOf(" ");
  if (space < 0) return text;
  const rest = text.slice(space).trim();
  switch (text.slice(0, space).toLowerCase()) {
    case "bearer":
    case "token":
      return rest;
    case "basic": {
      if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(rest)) return "";
      const pair = Buffer.from(rest, "base64").toString();
      const colon = pair.indexOf(":");
      const [user, password] = colon < 0 ? [pair, ""] : [pair.slice(0, colon), pair.slice(colon + 1)];
      return holdsKey(password) ? password : user;
    }
  }
  return text;
}

// Where SDKs put an API key: the presets' headers, and the other common names.
const credentialHeaders = ["authorization", "x-api-key", "api-key", "x-goog-api-key", "xi-api-key", "x-postmark-server-token"];

// What to say to a request that carries no kman key at all, because none was sent or something else was, such as the
// provider's own. It is undefined, for the usual message, when anything sent looks like a kman key, however wrong. It
// reads only the request, so it tells nothing of which keys kman has.
function noKmanKey(headers: Headers, presented: string): string | undefined {
  if (isKeyShaped(presented)) return undefined;
  const sent = credentialHeaders.map((name) => first(headers[name]).trim());
  if (sent.some((value) => value.includes("kmn_"))) return undefined; // one in quotes, or behind a second "Bearer"
  // An app sends the scheme alone when its key is empty.
  return sent.some((value) => value !== "" && !/^(?:bearer|token)$/i.test(value)) ? notAKmanKey : noKeySent;
}

const noKeySent = "No key was sent. Create a virtual key in the dashboard or via /admin/v1/keys and send its kmn_ secret as a Bearer token.";
const notAKmanKey = "This is not a kman key. kman takes a kmn_ virtual key created in the dashboard or via /admin/v1/keys, not the upstream credential.";
