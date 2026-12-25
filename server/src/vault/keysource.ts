// The master key: where it comes from and how it is written down.
import { randomFillSync } from "node:crypto";

export const keySize = 32;

export function newMasterKey(): Uint8Array {
  return randomFillSync(new Uint8Array(keySize));
}

const alphabet = Buffer.from("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/");

// The master key's text form, one line of standard base64: what kman keygen prints and what a key file, a systemd
// credential or KMAN_MASTER_KEY holds. It is encoded by hand because a string can't be wiped. The caller wipes it.
export function encodeMasterKey(mk: Uint8Array): Uint8Array {
  const out = new Uint8Array(Math.ceil(mk.length / 3) * 4 + 1).fill(0x3d); // "="
  let n = 0;
  for (let i = 0; i < mk.length; i += 3) {
    const left = mk.length - i;
    const bits = (mk[i] << 16) | ((left > 1 ? mk[i + 1] : 0) << 8) | (left > 2 ? mk[i + 2] : 0);
    for (let j = 0; j < 4; j++, n++) if (j <= left) out[n] = alphabet[(bits >> (18 - 6 * j)) & 63];
  }
  out[n] = 0x0a;
  return out;
}
