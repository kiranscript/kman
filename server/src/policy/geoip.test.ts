import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { bytes, golden, refusal, type Text } from "../../testing/golden.ts";
import { tempDir, write } from "../../testing/files.ts";
import { parseAddress } from "../token/address.ts";
import { decodeUTF8 } from "../token/json.ts";
import { GeoIP, readDatabases, unknownPlace } from "./geoip.ts";

type Case = { name: string; database: Text; refused: boolean; lookups: { address: string; want: { country: string; asn: number; as_org: Text } }[] | null };

const recorded = golden<Record<"written" | "records" | "metadata" | "trees", Case[]>>("geoip");
const at = (address: string) => parseAddress(address)!;
const file = (database: Uint8Array, name = "test.mmdb") => ({ path: name, bytes: new Uint8Array(database) });
const both = (database: Uint8Array) => {
  const one = file(database);
  return new GeoIP({ country: one, asn: one });
};
const named = (list: keyof typeof recorded, name: string) => bytes(recorded[list].find((c) => c.name === name)!.database);

for (const [list, cases] of Object.entries(recorded)) {
  test(`databases are read or refused as Go recorded: ${list}`, () => {
    assert.ok(cases.length > 0);
    for (const { name, database, refused, lookups } of cases) {
      const problem = refusal(() => both(bytes(database)));
      assert.equal(problem !== undefined, refused, `${name}: ${problem}`);
      if (refused) assert.match(problem!, /^test\.mmdb is not a GeoIP database kman can read: /, name);
      else {
        const geoip = both(bytes(database));
        for (const { address, want } of lookups!) {
          assert.deepEqual(geoip.lookup(at(address)), { country: want.country, asn: want.asn, asOrg: decodeUTF8(bytes(want.as_org)) }, `${name}: ${address}`);
        }
      }
    }
  });
}

test("the country and the ASN each come from their own database", () => {
  const [country, asn] = [file(named("records", "a country")), file(named("records", "an ASN and its organisation"))];
  const [one, other, two] = [new GeoIP({ country }), new GeoIP({ asn }), new GeoIP({ country, asn })];
  const from = at("203.0.113.9");
  assert.deepEqual(one.lookup(from), { country: "US", asn: 0, asOrg: "" });
  assert.deepEqual(other.lookup(from), { country: "", asn: 64500, asOrg: "Example Net" });
  assert.deepEqual(two.lookup(from), { country: "US", asn: 64500, asOrg: "Example Net" });
  assert.deepEqual(new GeoIP({ country: asn, asn: country }).lookup(from), unknownPlace, "what a database holds beyond what it is for isn't read");
  assert.deepEqual([one, other, two].map((g) => [g.hasCountries, g.hasASNs]), [[true, false], [false, true], [true, true]]);
  assert.deepEqual(two.lookup(undefined), unknownPlace, "no address, as on a Unix socket");
});

test("files are read once, and one that can't be says which it is and why", (t) => {
  const dir = tempDir(t);
  const [good, text, empty] = [write(dir, "good.mmdb", named("records", "a country")), write(dir, "text.mmdb", "this is not a database"), write(dir, "empty.mmdb", "")];
  const missing = path.join(dir, "none.mmdb");
  const one = readDatabases(good, good);
  assert.equal(one.country, one.asn);
  assert.equal(one.country!.bytes.buffer.byteLength, one.country!.bytes.length, "the bytes can be moved to another thread");
  assert.deepEqual(readDatabases("", good).country, undefined);
  const refused = (country: string, asn: string) => refusal(() => new GeoIP(readDatabases(country, asn)));
  assert.equal(refused(good, missing), `${missing} is not a GeoIP database kman can read: open ${missing}: no such file or directory`);
  assert.equal(refused(text, ""), `${text} is not a GeoIP database kman can read: error opening database: invalid MaxMind DB file`);
  assert.equal(refused("", empty), `${empty} is not a GeoIP database kman can read: file is empty`);
  assert.match(refused(dir, "")!, /is not a GeoIP database kman can read: /);
  const huge = path.join(dir, "huge.mmdb");
  fs.closeSync(fs.openSync(huge, "w"));
  fs.truncateSync(huge, 512 * 2 ** 20 + 1); // holes, which take no room
  assert.equal(refused(huge, ""), `${huge} is not a GeoIP database kman can read: the file is over 512 MiB, which no GeoIP database is`);
});

// A file may be anything: cut short, changed, or made to be slow to read.
test("no file crashes a lookup, or makes it slow", { timeout: 30_000 }, () => {
  const addresses = ["203.0.113.9", "198.51.100.7", "192.0.2.1", "2001:db8:1:2::1", "fe80::1", "::"].map(at);
  const ask = (database: Buffer) => {
    let geoip: GeoIP;
    try {
      geoip = both(database);
    } catch (err) {
      assert.match((err as Error).message, /^test\.mmdb is not a GeoIP database kman can read: /);
      return;
    }
    for (const address of addresses) geoip.lookup(address);
  };
  const [whole] = recorded.written.filter(({ name }) => name === "IPv6 with records of 28 bits").map(({ database }) => bytes(database));
  for (let end = 0; end < whole.length; end += 7) ask(whole.subarray(0, end));
  let seed = 1;
  const random = (below: number) => ((seed = (seed * 48271) % 0x7fffffff) % below);
  const [metadata, tail] = [whole.lastIndexOf("MaxMind.com"), Math.floor(whole.length * 0.7)];
  for (let i = 0; i < 20_000; i++) {
    const changed = Buffer.from(whole);
    const from = [0, tail, metadata][i % 3];
    for (let n = 1 + random(3); n > 0; n--) changed[from + random(whole.length - from)] = random(256);
    ask(changed);
  }
});

test("a record of millions of fields is given up on", { timeout: 10_000 }, () => {
  // The record of every address is a map with as many fields as there can be, each of which leads to another map.
  const template = named("records", "an empty record");
  const data = template.lastIndexOf(Buffer.from("\xab\xcd\xefMaxMind.com", "latin1"));
  for (const size of [8, 16_000, 16_000_000]) {
    const head = size > 65821 ? [0xff, (size - 65821) >> 16, ((size - 65821) >> 8) & 255, (size - 65821) & 255] : size > 285 ? [0xfe, (size - 285) >> 8, (size - 285) & 255] : [0xe0 | size];
    const fields = Buffer.alloc(3 * size, Buffer.from([0x41, 0x61, 0xe0])); // "a": {}
    const geoip = both(Buffer.concat([template.subarray(0, 22), Buffer.from(head), fields, template.subarray(data)]));
    for (let i = 0; i < 300; i++) assert.deepEqual(geoip.lookup(at("203.0.113.9")), unknownPlace);
  }
});
