// The tokens kman mints and reads: virtual keys, child keys and admin tokens, in the formats ADR 0001 fixes. A token is
// checked offline, and only the SHA-256 of its secret is kept.
import crypto from "node:crypto";
import { inspect } from "node:util";
import zlib from "node:zlib";

export type Kind = "virtual key" | "child key" | "admin token";

export type Token = {
  kind: Kind;
  id: string; // the key's id, empty for an admin token
  hash: Buffer; // the SHA-256 of the secret; compare it with sameHash
};

// Why a text is no token. "bad checksum" is shaped like one, but was mistyped or cut.
export type NotAToken = { kind: "malformed" | "bad checksum" };

const prefixes: Record<Kind, string> = { "virtual key": "kmn_", "child key": "ek_kmn_", "admin token": "kma_" };
const kinds = Object.fromEntries(Object.entries(prefixes).map(([kind, prefix]) => [prefix, kind])) as Record<string, Kind>;

const secretLength = 43; // 256 bits in base62
const checksumLength = 6; // a CRC32 in base62
const maxLength = "ek_kmn_".length + 8 + 1 + secretLength + checksumLength;

const format = /^(?:((?:ek_)?kmn_)([0-9A-Za-z]{8})_|(kma_))([0-9A-Za-z]{43})([0-9A-Za-z]{6})$/;

// Finds virtual keys and child keys in text. Third-party secret scanners copied it from ADR 0001, so it never changes.
export const scanPattern = String.raw`\b(?:ek_)?kmn_[0-9A-Za-z]{8}_[0-9A-Za-z]{49}\b`;

export function findKeys(text: string): string[] {
  return text.match(new RegExp(scanPattern, "g")) ?? [];
}

// Whether a text starts as a virtual or child key does, whatever follows: how the gateway finds a key among an app's
// headers, and keeps it from the upstream. parse decides whether it is one.
export function isKeyShaped(text: string): boolean {
  return text.startsWith("kmn_") || text.startsWith("ek_kmn_");
}

export function parse(text: string): Token | NotAToken {
  const match = text.length <= maxLength ? format.exec(text) : null;
  if (!match) return { kind: "malformed" };
  const [, keyPrefix, id = "", adminPrefix, secret, checksum] = match;
  if (decode(checksum) !== zlib.crc32(text.slice(0, -checksumLength))) return { kind: "bad checksum" };
  return { kind: kinds[keyPrefix ?? adminPrefix], id, hash: hashOf(secret) };
}

// Compares two hashes in constant time.
export function sameHash(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Gives the next bytes of a source of randomness. Tests and fixtures pass one that repeats.
export type Random = (size: number) => Uint8Array;

// A token just minted. Its text is shown once, through reveal: printing or logging it names only the kind and the key.
export class Minted implements Token {
  readonly kind: Kind;
  readonly id: string;
  readonly hash: Buffer;
  readonly #text: string;

  constructor(kind: Kind, id: string, hash: Buffer, text: string) {
    this.kind = kind;
    this.id = id;
    this.hash = hash;
    this.#text = text;
  }

  reveal(): string {
    return this.#text;
  }

  toString(): string {
    return this.id === "" ? this.kind : `${this.kind} ${this.id}`;
  }

  toJSON(): string {
    return this.toString();
  }

  [inspect.custom](): string {
    return this.toString();
  }
}

// Mints a token with a fresh secret, for a key's id or, for an admin token, for none. Rotating a key mints with the id
// it has (ADR 0002).
export function mint(kind: Kind, id: string, random: Random = crypto.randomBytes): Minted {
  if (kind === "admin token" ? id !== "" : !/^[0-9A-Za-z]{8}$/.test(id)) throw new Error("token: malformed");
  const secret = encode(BigInt(`0x${Buffer.from(read(random, 32)).toString("hex")}`), secretLength);
  const body = `${prefixes[kind]}${id === "" ? "" : `${id}_`}${secret}`;
  return new Minted(kind, id, hashOf(secret), body + encode(BigInt(zlib.crc32(body)), checksumLength));
}

// A random key id.
export function newKeyId(random: Random = crypto.randomBytes): string {
  for (let id = ""; ; ) {
    for (const byte of read(random, 64)) {
      // 248 is the largest multiple of 62 that fits a byte: the bytes above it would favour some characters.
      if (byte < 248) id += alphabet[byte % 62];
      if (id.length === 8) return id;
    }
  }
}

function read(random: Random, size: number): Uint8Array {
  const got = random(size);
  if (got.length !== size) throw new Error("token: the source of randomness ended");
  return got;
}

const hashOf = (secret: string) => crypto.hash("sha256", secret, "buffer");

const alphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

// The number in base62, padded with zeros.
function encode(n: bigint, length: number): string {
  let text = "";
  for (; text.length < length; n /= 62n) text = alphabet[Number(n % 62n)] + text;
  return text;
}

// The value of a checksum's characters, which may be past 32 bits.
function decode(checksum: string): number {
  let n = 0;
  for (const c of checksum) n = n * 62 + alphabet.indexOf(c);
  return n;
}
