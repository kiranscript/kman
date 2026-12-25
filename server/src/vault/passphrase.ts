// A key file that a passphrase seals: the master key under AES-256-GCM, with a key made from the passphrase by Argon2id.
import { argon2Sync } from "node:crypto";
import fs from "node:fs";
import { quote } from "../token/text.ts";
import { open } from "./aead.ts";
import { keySize, type KeySource } from "./keysource.ts";

type SealedKey = {
  format: string;
  version: number;
  kdf: string;
  time: number;
  memory_kib: number;
  threads: number;
  salt: Buffer;
  nonce: Buffer;
  ciphertext: Buffer;
};

// The most a key file may ask for, so that a damaged one can't take all the memory there is.
const maxMemoryKiB = 4 * 1024 * 1024;

// prompt asks for the passphrase, on every start. It is wiped after use.
export const passphraseSource = (file: string, prompt: () => Promise<Uint8Array>): KeySource => ({
  name: `passphrase-sealed key file ${file}`,
  async masterKey() {
    const sealed = read(file);
    let passphrase: Uint8Array;
    try {
      passphrase = await prompt();
    } catch (err) {
      throw new Error(`read the passphrase: ${(err as Error).message}`, { cause: err });
    }
    if (passphrase.length === 0) throw new Error("the passphrase is empty");
    const { format, version, kdf, time, memory_kib: memory, threads, salt, nonce, ciphertext } = sealed;
    const key = argon2Sync("argon2id", { message: passphrase, nonce: salt, parallelism: threads, tagLength: keySize, memory, passes: time });
    passphrase.fill(0);
    try {
      // The parameters are bound in, so that changing them in the file fails instead of making another key.
      const mk = open(key, nonce, ciphertext, `${format} v${version} ${kdf} t=${time} m=${memory} p=${threads}`);
      if (!mk) throw new Error(`${file}: vault: the passphrase does not unseal the master key`);
      return mk;
    } finally {
      key.fill(0);
    }
  },
});

function read(file: string): SealedKey {
  const text = fs.readFileSync(file, "utf8");
  let sealed: SealedKey;
  try {
    const raw = JSON.parse(text) as Record<string, unknown>;
    const string = (name: string) => {
      const value = raw[name] ?? "";
      if (typeof value !== "string") throw new Error(`${name} is not text`);
      return value;
    };
    const integer = (name: string, max: number) => {
      const value = raw[name] ?? 0;
      if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > max) throw new Error(`${name} is out of range`);
      return value;
    };
    const bytes = (name: string) => Buffer.from(string(name), "base64");
    sealed = {
      format: string("format"),
      version: integer("version", Number.MAX_SAFE_INTEGER),
      kdf: string("kdf"),
      time: integer("time", 2 ** 32 - 1),
      memory_kib: integer("memory_kib", 2 ** 32 - 1),
      threads: integer("threads", 255),
      salt: bytes("salt"),
      nonce: bytes("nonce"),
      ciphertext: bytes("ciphertext"),
    };
  } catch (err) {
    throw new Error(`${file}: it is not a passphrase-sealed key file`, { cause: err });
  }
  const { format, version, kdf, time, memory_kib: memory, threads, salt } = sealed;
  if (format !== "kman-sealed-master-key") throw new Error(`${file}: it is not a passphrase-sealed key file (format ${quote(format)})`);
  if (version !== 1 || kdf !== "argon2id") throw new Error(`${file}: it is version ${version} with KDF ${quote(kdf)}; this kman reads version 1 with argon2id`);
  if (time < 1 || time > 100 || threads < 1 || memory < 8 * threads || memory > maxMemoryKiB || salt.length < 16) {
    throw new Error(`${file}: its Argon2id parameters are out of range`);
  }
  return sealed;
}
