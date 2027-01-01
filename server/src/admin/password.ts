// The operator's password, of which kman keeps only an Argon2id hash.
import crypto from "node:crypto";
import { promisify } from "node:util";
import type { Random } from "../token/token.ts";
import { invalid } from "./errors.ts";

const minCharacters = 12;
const maxBytes = 1024;
const saltSize = 16;
const hashSize = 32;
const version = 19;

export type Cost = { passes: number; memory: number }; // memory in KiB
const defaultCost: Cost = { passes: 3, memory: 64 * 1024 };

export type PasswordHash = Cost & { hash: string; threads: number }; // the hash names its own cost

// It runs on one of Node's pool of four threads, so that the control thread goes on serving. The gateway thread needs the
// same pool, to look up an upstream's address: see inTurn.
const argon2 = promisify(crypto.argon2);

let last: Promise<unknown> = Promise.resolve();

// Runs work when all that came before it is done. Whoever hashes does it here: one at a time, passwords never take all the
// threads that a proxied request waits for, nor more than the 64 MiB of one.
export function inTurn<T>(work: () => Promise<T>): Promise<T> {
  const mine = last.then(work);
  last = mine.catch(() => {});
  return mine;
}

export function checkPassword(password: string): void {
  if (Array.from(password).length < minCharacters) throw invalid(`password must be at least ${minCharacters} characters`);
  if (Buffer.byteLength(password) > maxBytes) throw invalid(`password must be at most ${maxBytes} bytes`);
}

export async function hashPassword(password: string, random: Random = crypto.randomBytes, { passes, memory } = defaultCost): Promise<PasswordHash> {
  const [salt, threads] = [random(saltSize), 1];
  const hash = await argon2("argon2id", { message: password, nonce: salt, parallelism: threads, tagLength: hashSize, memory, passes });
  return { hash: `$argon2id$v=${version}$m=${memory},t=${passes},p=${threads}$${base64(salt)}$${base64(hash)}`, passes, memory, threads };
}

// Whether password is the one that was hashed. A hash that can't be read is of no password.
export async function isPassword(password: string, hashed: string): Promise<boolean> {
  if (password === "" || Buffer.byteLength(password) > maxBytes) return false;
  const [, memory, passes, threads, salt64, want64] = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([^$]+)\$([^$]+)$/.exec(hashed) ?? [];
  if (memory === undefined) return false;
  const [salt, want] = [Buffer.from(salt64, "base64"), Buffer.from(want64, "base64")];
  if (Number(memory) < 8 || Number(passes) < 1 || Number(threads) < 1 || salt.length < 8 || base64(salt) !== salt64 || base64(want) !== want64) return false;
  const got = await argon2("argon2id", { message: password, nonce: salt, parallelism: Number(threads), tagLength: want.length, memory: Number(memory), passes: Number(passes) });
  return crypto.timingSafeEqual(got, want);
}

const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64").replace(/=+$/, "");
