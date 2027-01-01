import assert from "node:assert/strict";
import { test } from "node:test";
import { format, inspect } from "node:util";
import { bytes, golden, refusal, type Refusal, type Text } from "../../testing/golden.ts";
import { findKeys, isKeyShaped, mint, newKeyId, parse, sameHash, scanPattern, type Kind, type Random } from "./token.ts";

const recorded = golden<{
  scan_pattern: string[];
  mint: { kind: Kind; id: string; bits: string; want: Text | Refusal }[];
  parse: { text: Text; want: { kind: Kind; id?: string; sha256: string } | Refusal }[];
  key_shaped: { text: Text; want: boolean }[];
  scan: { text: Text; want: Text[] }[];
  key_ids: { bytes: string; want: string }[];
}>("tokens");

const isRefusal = (want: unknown): want is Refusal => typeof want === "object" && want !== null && "error" in want;

// Node gives a header's bytes as one character each.
const header = (t: Text) => bytes(t).toString("latin1");

function source(data: Uint8Array): Random {
  let at = 0;
  return (size) => data.subarray(at, (at += size));
}
const counting = () => source(Uint8Array.from({ length: 32 }, (_, i) => i));

test("tokens are minted as Go recorded", () => {
  assert.ok(recorded.mint.length > 0);
  for (const { kind, id, bits, want } of recorded.mint) {
    const make = () => mint(kind, id, source(Buffer.from(bits, "hex")));
    if (isRefusal(want)) assert.equal(refusal(make), bytes(want.error).toString(), `${kind} ${id}`);
    else assert.equal(make().reveal(), bytes(want).toString(), `${kind} ${id}`);
  }
});

test("tokens are read as Go recorded", () => {
  assert.ok(recorded.parse.length > 0);
  for (const { text, want } of recorded.parse) {
    const got = parse(header(text));
    if (isRefusal(want)) assert.equal(`token: ${got.kind}`, want.error, header(text));
    else assert.deepEqual("hash" in got && { ...got, hash: got.hash.toString("hex") }, { kind: want.kind, id: want.id ?? "", hash: want.sha256 });
  }
});

test("keys are found, and told by their start, as Go recorded", () => {
  assert.deepEqual(recorded.scan_pattern, [scanPattern]);
  for (const { text, want } of recorded.key_shaped) assert.equal(isKeyShaped(header(text)), want, header(text));
  assert.ok(recorded.scan.length > 0);
  for (const { text, want } of recorded.scan) assert.deepEqual(findKeys(header(text)), want.map(header), header(text));
});

test("key ids are drawn as Go recorded", () => {
  assert.ok(recorded.key_ids.length > 0);
  for (const { bytes: hex, want } of recorded.key_ids) assert.equal(newKeyId(source(Buffer.from(hex, "hex"))), want);
});

test("a minted token parses back, and each has a secret of its own", () => {
  const id = newKeyId();
  assert.notEqual(newKeyId(), id);
  for (const [kind, of] of [["virtual key", id], ["child key", id], ["admin token", ""]] as const) {
    const [minted, other] = [mint(kind, of), mint(kind, of)];
    assert.deepEqual(parse(minted.reveal()), { kind, id: of, hash: minted.hash });
    assert.notEqual(minted.reveal(), other.reveal());
    assert.ok(!sameHash(minted.hash, other.hash));
  }
});

test("hashes are the same only when every byte is", () => {
  const { hash } = mint("admin token", "");
  const last = Buffer.from(hash);
  last[31] ^= 1;
  assert.deepEqual([sameHash(hash, Buffer.from(hash)), sameHash(hash, last), sameHash(hash, hash.subarray(1))], [true, false, false]);
});

test("printing a minted token never shows its secret", () => {
  const minted = mint("virtual key", "Ab3dE6gH", counting());
  const secret = minted.reveal().slice("kmn_Ab3dE6gH_".length);
  for (const shown of [String(minted), JSON.stringify({ minted }), inspect(minted, { showHidden: true }), inspect({ deep: [minted] }), format("%s %o %O %j", minted, minted, minted, minted)]) {
    assert.ok(!shown.includes(secret.slice(0, 8)), shown);
    assert.ok(shown.includes("virtual key Ab3dE6gH"), shown);
  }
  assert.equal(String(mint("admin token", "")), "admin token");
});

test("a source of randomness that ends mints nothing", () => {
  const short = source(new Uint8Array(31));
  assert.throws(() => mint("admin token", "", short), /ended/);
  assert.throws(() => newKeyId(short), /ended/);
});

test("a very long text is refused without being looked through", () => {
  assert.deepEqual(parse(`kmn_${"a".repeat(1 << 24)}`), { kind: "malformed" });
});
