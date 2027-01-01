import assert from "node:assert/strict";
import { test } from "node:test";
import { checkPassword, hashPassword, isPassword } from "./password.ts";

// Made by Go's golang.org/x/crypto/argon2 as kman v0.4.0 calls it.
const made = "$argon2id$v=19$m=65536,t=3,p=1$MDEyMzQ1Njc4OWFiY2RlZg$RIomKJ2aCka9Yw7RYVZi+zw3cMmv5Cvd6MHU4CanNa4";
const password = "correct-horse-battery";

test("a password is hashed as Go's kman hashes it, and either's hash is accepted", async () => {
  const hashed = await hashPassword(password, () => Buffer.from("0123456789abcdef"));
  assert.deepEqual(hashed, { hash: made, passes: 3, memory: 65536, threads: 1 });
  assert.equal(await isPassword(password, made), true);
  assert.equal(await isPassword(`${password}!`, made), false);
});

test("nothing matches a hash that is not one, or one of another kind", async () => {
  const bad = [
    "", "x", made.replace("argon2id", "argon2i"), made.replace("v=19", "v=16"), made.replace("m=65536", "m=4"), made.replace("t=3", "t=0"), made.replace("p=1", "p=0"),
    made.replace("$MDEyMzQ1Njc4OWFiY2RlZg$", "$MDE$"), made.slice(0, made.lastIndexOf("$") + 1), `${made}=`, `${made}$`,
  ];
  for (const hash of bad) assert.equal(await isPassword(password, hash), false, hash);
  assert.equal(await isPassword("", made), false);
  assert.equal(await isPassword("x".repeat(1025), made), false);
});

test("a password has at least 12 characters and at most 1024 bytes", () => {
  for (const good of ["twelve chars", "🐎".repeat(12), "x".repeat(1024)]) checkPassword(good);
  for (const short of ["", "eleven char", "🐎".repeat(11)]) assert.throws(() => checkPassword(short), { code: "invalid", message: "password must be at least 12 characters" });
  assert.throws(() => checkPassword("é".repeat(513)), { code: "invalid", message: "password must be at most 1024 bytes" });
});
