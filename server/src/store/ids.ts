import { randomFillSync } from "node:crypto";

const base62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const length = 12; // about 71 bits

// A random id, such as "up_3fK9xQ2mPz7a": the form of every one the store holds.
export function newId(prefix: string): string {
  let id = "";
  while (id.length < length) {
    // 248 is the largest multiple of 62 below 256: a byte past it would favour the first characters.
    for (const byte of randomFillSync(new Uint8Array(32))) if (byte < 248 && id.length < length) id += base62[byte % 62];
  }
  return prefix + id;
}
