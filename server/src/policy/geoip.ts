// Finds the country and the autonomous system (ASN) that an address belongs to, from MaxMind DB (.mmdb) files: DB-IP Lite,
// which kman downloads when the operator asks, or any database the operator supplies.
//
// It only reads files. Nothing here reaches the network, and a test holds it to that (ADR 0008): the download is not here.
import fs from "node:fs";
import { plain, type Address } from "../token/address.ts";
import { errorText } from "../token/text.ts";
import { BadDatabase, Database, type Fields, type Shape } from "./mmdb.ts";

// What is known of an address. A field is empty, or 0, when no database says.
export type GeoInfo = {
  readonly country: string; // an ISO 3166-1 alpha-2 code in capitals, such as US
  readonly asn: number;
  readonly asOrg: string; // the organisation that the ASN belongs to, such as Google LLC
};

export const unknownPlace: GeoInfo = { country: "", asn: 0, asOrg: "" };

// A database as it was read from its file. The bytes have a buffer of their own, so they can be moved to another thread.
export type DatabaseFile = { path: string; bytes: Uint8Array<ArrayBuffer> };

// DB-IP publishes countries and ASNs as two files. One file that holds both may be given for both.
export type DatabaseFiles = { country?: DatabaseFile; asn?: DatabaseFile };

// More than any GeoIP database is, as for a download. A database stays in memory whole.
const maxMiB = 512;

const countryShape: Shape = { country: { iso_code: "text" } };
const asnShape: Shape = { autonomous_system_number: "uint32", autonomous_system_organization: "text" };
const bothShape: Shape = { ...countryShape, ...asnShape };

// Reads the files at these paths, of which one may be empty.
export function readDatabases(country: string, asn: string): DatabaseFiles {
  const files: DatabaseFiles = {};
  if (country !== "") files.country = read(country);
  if (asn !== "") files.asn = asn === country ? files.country : read(asn);
  return files;
}

function read(path: string): DatabaseFile {
  return opening(path, () => {
    // Asked first, because to open a pipe could wait for ever.
    const { size } = stat(path);
    if (size === 0) throw new BadDatabase("file is empty");
    if (size > maxMiB << 20) throw new BadDatabase(`the file is over ${maxMiB} MiB, which no GeoIP database is`);
    const bytes = new Uint8Array(size);
    const fd = fs.openSync(path, "r");
    try {
      for (let at = 0, got; at < size; at += got) {
        got = fs.readSync(fd, bytes, at, size - at, null);
        if (got === 0) throw new BadDatabase("the file became shorter while it was read");
      }
    } finally {
      fs.closeSync(fd);
    }
    return { path, bytes };
  });
}

function stat(path: string): fs.Stats {
  let stats: fs.Stats;
  try {
    stats = fs.statSync(path);
  } catch (err) {
    if (err instanceof Error) Object.assign(err, { syscall: "open" }); // what the operator asked for
    throw err;
  }
  if (!stats.isFile()) throw new BadDatabase("it is not a file");
  return stats;
}

function opening<T>(path: string, run: () => T): T {
  try {
    return run();
  } catch (err) {
    throw new Error(`${path} is not a GeoIP database kman can read: ${errorText(err)}`, { cause: err });
  }
}

// It never changes, so to put new databases in use is to put another in its place.
export class GeoIP {
  readonly #country: Database | undefined;
  readonly #asn: Database | undefined;

  // Throws for a file that is not a database.
  constructor({ country, asn }: DatabaseFiles) {
    const open = ({ path, bytes }: DatabaseFile) => opening(path, () => new Database(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length)));
    this.#country = country && open(country);
    this.#asn = asn === country ? this.#country : asn && open(asn);
  }

  // A country lock needs this.
  get hasCountries(): boolean {
    return this.#country !== undefined;
  }

  get hasASNs(): boolean {
    return this.#asn !== undefined;
  }

  lookup(address: Address | undefined): GeoInfo {
    if (!address) return unknownPlace;
    const bytes = plain(address);
    const one = this.#country === this.#asn;
    const country = this.#country?.lookup(bytes, one ? bothShape : countryShape);
    const asn = one ? country : this.#asn?.lookup(bytes, asnShape);
    return {
      country: (((country?.["country"] as Fields | undefined)?.["iso_code"] as string | undefined) ?? "").toUpperCase(),
      asn: (asn?.["autonomous_system_number"] as number | undefined) ?? 0,
      asOrg: (asn?.["autonomous_system_organization"] as string | undefined) ?? "",
    };
  }
}
