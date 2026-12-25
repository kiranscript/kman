// Writes small MaxMind DB files, in the shape DB-IP Lite and MaxMind publish
// (https://maxmind.github.io/MaxMind-DB/), and serves them as DB-IP does.
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { serveHTTP } from "./servers.ts";
import type { T } from "./suite.ts";

/** One network of a test database. A field left out is left out of the record. */
export interface Range {
  /** Such as 203.0.113.0/24 or ::1/128. Ranges may not overlap. */
  network: string;
  /** ISO 3166-1 alpha-2 */
  country?: string;
  asn?: number;
  /** The ASN's organisation: Test Network, unless given. */
  asOrg?: string;
}

/** A database holding ranges. kind is the type its metadata gives, such as DBIP-Country-Lite. */
export function mmdb(kind: string, ranges: Range[]): Buffer {
  // The search tree: a node is a pair of records, each empty, another node, or data.
  type Node = [Entry, Entry];
  type Entry = Node | number | undefined; // a number is an offset into the data
  const root: Node = [undefined, undefined];
  const nodes: Node[] = [root];
  let data = Buffer.alloc(0);
  for (const range of ranges) {
    const bits = networkBits(range.network);
    let node = root;
    for (const bit of bits.slice(0, -1)) {
      let next = node[bit];
      if (typeof next === "number") throw new Error(`${range.network} overlaps an earlier range`);
      if (next === undefined) nodes.push((node[bit] = next = [undefined, undefined]));
      node = next;
    }
    const last = bits.at(-1)!;
    if (node[last] !== undefined) throw new Error(`${range.network} overlaps an earlier range`);
    node[last] = data.length;
    data = Buffer.concat([data, record(range)]);
  }
  const index = new Map(nodes.map((node, i) => [node, i]));
  const tree = Buffer.alloc(nodes.length * 6);
  nodes.forEach((node, i) =>
    node.forEach((entry, side) => {
      const value = entry === undefined ? nodes.length : typeof entry === "number" ? nodes.length + 16 + entry : index.get(entry)!;
      tree.writeUIntBE(value, i * 6 + side * 3, 3);
    }),
  );
  const metadata = map({
    node_count: uint(6, nodes.length),
    record_size: uint(5, 24),
    ip_version: uint(5, 6),
    database_type: text(kind),
    languages: control(11, 0),
    binary_format_major_version: uint(5, 2),
    binary_format_minor_version: uint(5, 0),
    build_epoch: uint(9, Math.floor(Date.now() / 1000)),
    description: map({ en: text("kman test database") }),
  });
  return Buffer.concat([tree, Buffer.alloc(16), data, Buffer.from("\xab\xcd\xefMaxMind.com", "latin1"), metadata]);
}

function record({ country, asn, asOrg = "Test Network" }: Range): Buffer {
  return map({
    ...(country !== undefined && { country: map({ iso_code: text(country) }) }),
    ...(asn !== undefined && { autonomous_system_number: uint(6, asn), autonomous_system_organization: text(asOrg) }),
  });
}

/** The network's bits in an IPv6 tree, where IPv4 is under ::/96. */
function networkBits(network: string): (0 | 1)[] {
  const [addr = "", length] = network.split("/");
  let bytes: number[];
  let prefix = Number(length);
  if (addr.includes(":")) {
    const [head = "", tail] = addr.split("::").map((part) => part.split(":").filter(Boolean));
    const groups = tail === undefined ? [...head] : [...head, ...Array<string>(8 - head.length - tail.length).fill("0"), ...tail];
    bytes = groups.flatMap((g) => [parseInt(g, 16) >> 8, parseInt(g, 16) & 255]);
  } else {
    bytes = [...Array<number>(12).fill(0), ...addr.split(".").map(Number)];
    prefix += 96;
  }
  return Array.from({ length: prefix }, (_, i) => ((bytes[i >> 3]! >> (7 - (i & 7))) & 1) as 0 | 1);
}

// The data section's encoding: a control byte with the type and the size, a byte
// more for the types past 7, and one more for a size past 28.
function control(type: number, size: number): Buffer {
  if (size > 284) throw new Error(`a value of ${size} bytes is longer than this writer takes`);
  const low = Math.min(size, 29);
  return Buffer.from([...(type > 7 ? [low, type - 7] : [(type << 5) | low]), ...(size > 28 ? [size - 29] : [])]);
}

function text(value: string): Buffer {
  return Buffer.concat([control(2, Buffer.byteLength(value)), Buffer.from(value)]);
}

/** type is 5 for 16 bits, 6 for 32 and 9 for 64. */
function uint(type: 5 | 6 | 9, value: number): Buffer {
  const bytes = Buffer.alloc(6);
  bytes.writeUIntBE(value, 0, 6);
  const start = bytes.findIndex((b) => b !== 0);
  const trimmed = start < 0 ? Buffer.alloc(0) : bytes.subarray(start);
  return Buffer.concat([control(type, trimmed.length), trimmed]);
}

function map(fields: Record<string, Buffer>): Buffer {
  const entries = Object.entries(fields);
  return Buffer.concat([control(7, entries.length), ...entries.flatMap(([name, value]) => [text(name), value])]);
}

/** Writes a country and an ASN database of ranges, and returns the lines of kman.yaml that use them. */
export async function geoipConfig(t: T, ranges: Range[]): Promise<string> {
  const dir = await t.tempDir();
  const files = { country_db: join(dir, "country.mmdb"), asn_db: join(dir, "asn.mmdb") };
  await writeFile(files.country_db, mmdb("DBIP-Country-Lite", ranges.map(({ network, country }) => ({ network, country }))));
  await writeFile(files.asn_db, mmdb("DBIP-ASN-Lite", ranges.map(({ network, asn, asOrg }) => ({ network, asn, asOrg }))));
  return `\ngeoip:\n  country_db: ${files.country_db}\n  asn_db: ${files.asn_db}\n`;
}

/**
 * Serves DB-IP Lite's files, as this month's, from a local server: no test reaches
 * the real DB-IP. Every address on this machine is in the United States and in AS
 * 64500, as far as the databases know. requests counts what it was asked for.
 */
export async function dbipMirror(t: T): Promise<{ source: string; requests: () => number }> {
  const loopback = (fields: Omit<Range, "network">): Range[] => ["127.0.0.0/8", "::1/128"].map((network) => ({ network, ...fields }));
  const databases = {
    "dbip-country-lite": gzipSync(mmdb("DBIP-Country-Lite", loopback({ country: "US" }))),
    "dbip-asn-lite": gzipSync(mmdb("DBIP-ASN-Lite", loopback({ asn: 64500 }))),
  };
  const files = new Map<string, Buffer>();
  const now = new Date();
  for (const monthsAgo of [0, 1]) {
    const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - monthsAgo)).toISOString().slice(0, 7);
    for (const [name, packed] of Object.entries(databases)) files.set(`/free/${name}-${month}.mmdb.gz`, packed);
  }
  let requests = 0;
  const { url } = await serveHTTP(t, (req, res) => {
    requests++;
    const file = files.get(req.uri);
    res.writeHead(file ? 200 : 404).end(file);
  });
  return { source: `${url}/free`, requests: () => requests };
}
