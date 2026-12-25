import crypto from "node:crypto";
import zlib from "node:zlib";
const digit = (c: number) => (c >= 48 && c <= 57 ? c - 48 : c >= 65 && c <= 90 ? c - 55 : c >= 97 && c <= 122 ? c - 61 : -1);
const VIRTUAL = /^kmn_([0-9A-Za-z]{8})_([0-9A-Za-z]{43})([0-9A-Za-z]{6})$/;
export const looksLikeKey = (v: string) => { v = withoutBearer(v); return v.startsWith("kmn_") || v.startsWith("ek_kmn_"); };
export function withoutBearer(v: string): string { v = v.trim(); return /^bearer /i.test(v) ? v.slice(7).trim() : v; }
/** A virtual key's id and secret hash, or null for anything malformed or with a bad checksum. */
export function parse(s: string): { id: string; hash: Buffer } | null {
  if (s.length !== 62) return null;
  const m = VIRTUAL.exec(s);
  if (!m) return null;
  let n = 0;
  for (let i = 0; i < 6; i++) n = n * 62 + digit(m[3].charCodeAt(i));
  if (n !== zlib.crc32(s.slice(0, -6))) return null;
  return { id: m[1], hash: crypto.hash("sha256", m[2], "buffer") };
}
/** A new key, for the warm-up only. */
export function make(): { token: string; id: string; hash: Buffer } {
  const chars = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz", text = (n: number) => Array.from({ length: n }, () => chars[crypto.randomInt(62)]).join("");
  const head = `kmn_${text(8)}_${text(43)}`;
  let sum = zlib.crc32(head), tail = "";
  for (let i = 0; i < 6; i++) { tail = chars[sum % 62] + tail; sum = Math.floor(sum / 62); }
  return { token: head + tail, ...parse(head + tail)! };
}
