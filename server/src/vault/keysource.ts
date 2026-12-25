// The master key: where it comes from (ADR 0003) and how it is written down.
import { randomFillSync } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { errorText } from "../token/text.ts";

export const keySize = 32;

export type KeySource = {
  name: string; // for errors and logs
  // The master key, in memory of its own that the caller wipes.
  masterKey(): Uint8Array | Promise<Uint8Array>;
};

type Env = Record<string, string | undefined>;

export function newMasterKey(): Uint8Array {
  return randomFillSync(new Uint8Array(keySize));
}

const alphabet = Buffer.from("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/");
const padding = 0x3d; // "="

// The master key's text form, one line of standard base64: what kman keygen prints and what a key file, a systemd
// credential or KMAN_MASTER_KEY holds. It is encoded by hand because a string can't be wiped. The caller wipes it.
export function encodeMasterKey(mk: Uint8Array): Uint8Array {
  const out = new Uint8Array(Math.ceil(mk.length / 3) * 4 + 1).fill(padding);
  let n = 0;
  for (let i = 0; i < mk.length; i += 3) {
    const left = mk.length - i;
    const bits = (mk[i] << 16) | ((left > 1 ? mk[i + 1] : 0) << 8) | (left > 2 ? mk[i + 2] : 0);
    for (let j = 0; j < 4; j++, n++) if (j <= left) out[n] = alphabet[(bits >> (18 - 6 * j)) & 63];
  }
  out[n] = 0x0a;
  return out;
}

// Reads a master key's text form, and wipes text. The error never quotes it.
export function decodeMasterKey(text: Uint8Array): Uint8Array {
  const mk = new Uint8Array(keySize);
  try {
    const isSpace = (b: number) => b === 0x20 || (b >= 0x09 && b <= 0x0d);
    let [from, to] = [0, text.length];
    while (from < to && isSpace(text[from])) from++;
    while (to > from && isSpace(text[to - 1])) to--;
    let [digits, bits] = [0, 0];
    const last = Math.ceil((keySize * 8) / 6); // digits before the padding
    for (const byte of text.subarray(from, to)) {
      if (byte === 0x0a || byte === 0x0d) continue; // a wrapped line
      const digit = digits === last && byte === padding ? 0 : alphabet.indexOf(byte);
      if (digit < 0 || digits > last) throw notAKey();
      bits = ((bits << 6) | digit) & 0xfff;
      const spare = (6 * ++digits) % 8;
      if (spare < 6 && digits <= last) mk[(6 * digits - spare) / 8 - 1] = bits >> spare;
    }
    if (digits !== last + 1) throw notAKey();
    return mk;
  } catch (err) {
    mk.fill(0);
    throw err;
  } finally {
    text.fill(0);
  }
}

const notAKey = () => new Error("it does not hold a master key: want one line of base64 from kman keygen");

// A file holding the key's text form. It is the default, and it covers Docker and Kubernetes secret mounts.
export const fileSource = (file: string): KeySource => ({ name: `key file ${file}`, masterKey: () => readKeyFile(file) });

function readKeyFile(file: string): Uint8Array {
  const text = fs.readFileSync(file);
  try {
    return decodeMasterKey(text);
  } catch (err) {
    throw new Error(`${file}: ${errorText(err)}`, { cause: err });
  }
}

const credential = "master.key"; // as in LoadCredentialEncrypted=master.key:/etc/kman/master.key.cred

// The credential systemd decrypted for this service.
export const systemdSource = (env: Env): KeySource => ({
  name: `systemd credential ${credential}`,
  masterKey() {
    const dir = env["CREDENTIALS_DIRECTORY"];
    if (!dir) throw new Error(`$CREDENTIALS_DIRECTORY is not set: run kman as a systemd service with LoadCredentialEncrypted=${credential}:<file made by systemd-creds encrypt>`);
    return readKeyFile(path.join(dir, credential));
  },
});

const keyVariable = "KMAN_MASTER_KEY";

// The environment, which warns on every start.
export const envSource = (env: Env, warn: (line: string) => void): KeySource => ({
  name: `$${keyVariable}`,
  masterKey() {
    warn(
      `kman: warning: the master key comes from $${keyVariable}, where any process that reads this one's environment before it is hardened can see it, and child processes inherit it. Prefer a key file or systemd-creds.\n`,
    );
    const text = env[keyVariable];
    if (!text) throw new Error(`$${keyVariable} is not set`);
    try {
      return decodeMasterKey(new TextEncoder().encode(text));
    } catch (err) {
      throw new Error(`$${keyVariable}: ${errorText(err)}`, { cause: err });
    }
  },
});
