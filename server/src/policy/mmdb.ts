// Reads the MaxMind DB format (https://maxmind.github.io/MaxMind-DB/): a binary tree over the bits of an address, whose
// leaves point into a section of typed values.
//
// The file may be anything, and is read for each request. So every read is held to its bounds, nothing that the file says
// makes this call itself deeper, and one value takes a bounded amount of work, however large it says it is.
import { decodeUTF8 } from "../token/json.ts";

// What to read of a value. The names of a map that are not asked for are passed over. Lists and maps of texts are only
// checked.
export type Shape = "text" | "texts" | "texts by name" | "uint32" | "uint" | { readonly [name: string]: Shape };
export type Fields = { [name: string]: string | number | Fields | undefined };

const marker = Buffer.from("\xab\xcd\xefMaxMind.com", "latin1"); // comes before the metadata
const separator = 16; // zero bytes between the tree and the data

// The types of a value, as the format numbers them.
const [pointer, text, uint16, uint32, map, int32, uint64, list, boolean, highest] = [1, 2, 5, 6, 7, 8, 9, 11, 14, 15];
const unused = [12, 13]; // no value of a file has these
const widest = new Map([[uint16, 2], [uint32, 4], [int32, 4], [uint64, 8]]);

// The most that one value may hold, in items of its maps and lists and in bytes of its texts. Real records have some
// dozens of items.
const maxItems = 32_768;
const maxText = 2 << 20;

const metadataShape: Shape = {
  binary_format_major_version: "uint",
  binary_format_minor_version: "uint",
  build_epoch: "uint",
  database_type: "text",
  description: "texts by name",
  ip_version: "uint",
  languages: "texts",
  node_count: "uint",
  record_size: "uint",
};

export class BadDatabase extends Error {}

export class Database {
  readonly #file: Buffer;
  readonly #data: Values;
  readonly #nodes: number;
  readonly #recordBits: number;
  readonly #ipVersion: number;
  readonly #ipv4: number; // the node under which IPv4 addresses are, or what is there in its place

  // Throws a BadDatabase for what is not a database.
  constructor(file: Buffer) {
    const end = file.lastIndexOf(marker);
    if (end < 0) throw new BadDatabase("error opening database: invalid MaxMind DB file");
    const metadata = new Values(file.subarray(end + marker.length)).metadata();
    const uint = (name: string) => (metadata[name] as number | undefined) ?? 0;
    if (uint("binary_format_major_version") !== 2) throw new BadDatabase(`unsupported binary format major version: ${uint("binary_format_major_version")}`);
    this.#ipVersion = uint("ip_version");
    if (this.#ipVersion !== 4 && this.#ipVersion !== 6) throw new BadDatabase(`unsupported IP version: ${this.#ipVersion}`);
    this.#recordBits = uint("record_size");
    if (![24, 28, 32].includes(this.#recordBits)) throw new BadDatabase(`unsupported record size: ${this.#recordBits}`);
    this.#nodes = uint("node_count");
    const start = (this.#nodes * this.#recordBits) / 4 + separator;
    if (start > end) throw new BadDatabase("the MaxMind DB contains invalid metadata");
    this.#file = file;
    this.#data = new Values(file.subarray(start, end));
    this.#ipv4 = this.#ipVersion === 6 ? this.#walk(new Uint8Array(12), 0) : 0;
  }

  // Reads the record of an address of 4 or 16 bytes. It is undefined when there is none, and when it can't be read.
  lookup(address: Uint8Array, shape: Shape): Fields | undefined {
    if (address.length === 16 && this.#ipVersion === 4) return undefined;
    const leaf = this.#walk(address, address.length === 4 ? this.#ipv4 : 0) - this.#nodes;
    if (leaf < separator) return undefined; // no record, or no end to the tree
    try {
      return this.#data.record(leaf - separator, shape);
    } catch (err) {
      if (err instanceof BadDatabase) return undefined;
      throw err;
    }
  }

  // Follows the bits of an address from a node, and returns where they lead: past the last node, unless the bits ran out.
  #walk(address: Uint8Array, node: number): number {
    const [file, nodes, size] = [this.#file, this.#nodes, this.#recordBits / 4];
    for (let bit = 0; bit < 8 * address.length && node < nodes; bit++) {
      const right = (address[bit >> 3] >> (7 - (bit & 7))) & 1;
      const at = node * size;
      if (size === 6) node = file.readUIntBE(at + 3 * right, 3);
      else if (size === 8) node = file.readUInt32BE(at + 4 * right);
      else node = file.readUIntBE(at + 4 * right, 3) + (right ? file[at + 3] & 0x0f : file[at + 3] >> 4) * 0x1000000;
    }
    return node;
  }
}

class Values {
  readonly #bytes: Buffer;
  // The value that #head read last: its type and size, and where its content and what comes after it start. A map or a
  // list has no known end.
  #type = 0;
  #size = 0;
  #at = 0;
  #end = -1;
  // What may still be read of one record.
  #items = 0;
  #text = 0;

  constructor(bytes: Buffer) {
    this.#bytes = bytes;
  }

  record(at: number, shape: Shape): Fields {
    [this.#items, this.#text] = [maxItems, maxText];
    const into = {};
    this.#read(at, shape, into);
    return into;
  }

  metadata(): Fields {
    this.#text = maxText;
    this.#items = maxItems;
    this.#unique(0);
    return this.record(0, metadataShape);
  }

  // Refuses a map with a name twice, which could be read either way.
  #unique(at: number): void {
    this.#value(at, map);
    const names = new Set<string>();
    let next = this.#at;
    for (let left = this.#size; left > 0; left--) {
      const name = this.#string(next);
      if (names.has(name)) throw new BadDatabase(`repeated key ${JSON.stringify(name)} in the metadata`);
      names.add(name);
      next = this.#skip(this.#end);
    }
  }

  // Reads a value, and returns where the next one starts. A map's fields go into an object, where the last of a name wins.
  #read(at: number, shape: Shape, into: Fields, as = ""): number {
    if (typeof shape === "object") return this.#fields(at, shape, into);
    switch (shape) {
      case "text":
        into[as] = this.#string(at);
        return this.#end;
      case "uint32":
      case "uint":
        into[as] = this.#uint(at, shape === "uint32" ? 0xffffffff : Infinity);
        return this.#end;
      case "texts by name":
        this.#unique(at);
        return this.#texts(at, map);
      case "texts":
        return this.#texts(at, list);
    }
  }

  #texts(at: number, type: number): number {
    this.#value(at, type);
    const after = this.#end;
    let next = this.#at;
    for (let left = type === map ? 2 * this.#size : this.#size; left > 0; left--) {
      this.#string(next);
      next = this.#end;
    }
    return after < 0 ? next : after;
  }

  #fields(at: number, shape: { readonly [name: string]: Shape }, into: Fields): number {
    this.#value(at, map);
    const after = this.#end;
    let next = this.#at;
    for (let left = this.#size; left > 0; left--) {
      this.#value(next, text);
      const name = this.#named(shape);
      const value = this.#end;
      const wanted = name === undefined ? undefined : shape[name];
      if (wanted === undefined) next = this.#skip(value);
      else next = this.#read(value, wanted, typeof wanted === "object" ? ((into[name!] ??= {}) as Fields) : into, name);
    }
    return after < 0 ? next : after;
  }

  // The name in a shape that is the text read last.
  #named(shape: object): string | undefined {
    names: for (const name in shape) {
      if (name.length !== this.#size) continue;
      for (let i = 0; i < name.length; i++) if (this.#bytes[this.#at + i] !== name.charCodeAt(i)) continue names;
      return name;
    }
    return undefined;
  }

  #string(at: number): string {
    this.#value(at, text);
    if (this.#size > this.#text) throw new BadDatabase("exceeded maximum decoded record size; database is likely corrupt");
    this.#text -= this.#size;
    return decodeUTF8(this.#bytes.subarray(this.#at, this.#at + this.#size));
  }

  #uint(at: number, most: number): number {
    this.#value(at);
    if (this.#size > (widest.get(this.#type) ?? -1)) throw new BadDatabase("a value is not a whole number");
    let n = 0;
    for (let i = 0; i < this.#size; i++) n = n * 256 + this.#bytes[this.#at + i];
    if (n > (this.#type === int32 ? 0x7fffffff : most)) throw new BadDatabase("a whole number is out of range");
    return n;
  }

  // Reads the head of a value, or of the one that it points to, and refuses one that is not of the type. What comes after
  // it is known but for a map or a list that is not pointed to.
  #value(at: number, type?: number): void {
    this.#head(at);
    if (this.#type === pointer) {
      const after = this.#end;
      this.#head(this.#at);
      if (this.#type === pointer) throw new BadDatabase("pointer-to-pointer chain detected");
      this.#end = after;
    }
    if (type !== undefined && this.#type !== type) throw new BadDatabase("a value is not of the type it should be");
    if (type === map || type === list) this.#take(type === map ? 2 * this.#size : this.#size);
  }

  // Goes past a value, without following pointers, and returns where the next one starts.
  #skip(at: number): number {
    for (let left = 1; left > 0; left--) {
      this.#head(at);
      if (this.#end >= 0) at = this.#end;
      else {
        const items = this.#type === map ? 2 * this.#size : this.#size;
        this.#take(items);
        left += items;
        at = this.#at;
      }
    }
    return at;
  }

  #take(items: number): void {
    if (items >= this.#items) throw new BadDatabase("exceeded maximum decoded record size; database is likely corrupt");
    this.#items -= items;
  }

  // Reads a value's control bytes. A pointer's content is at what it points to.
  #head(at: number): void {
    const control = this.#byte(at++);
    let type = control >> 5;
    let size = control & 0x1f;
    if (type === pointer) {
      const more = (size >> 3) + 1;
      let to = more === 4 ? 0 : size & 7;
      for (let i = 0; i < more; i++) to = to * 256 + this.#byte(at++);
      this.#type = pointer;
      this.#at = to + (more === 2 ? 2048 : more === 3 ? 526_336 : 0);
      this.#end = at;
      return;
    }
    if (type === 0) {
      type = this.#byte(at++) + 7;
      if (type === map) type = 0; // it has a shorter form
    }
    if (type === 0 || type > highest || unused.includes(type)) throw new BadDatabase(`unknown type: ${type}`);
    if (size === 29) size = 29 + this.#byte(at++);
    else if (size === 30) size = 285 + this.#byte(at++) * 256 + this.#byte(at++);
    else if (size === 31) size = 65_821 + this.#byte(at++) * 65_536 + this.#byte(at++) * 256 + this.#byte(at++);
    this.#type = type;
    this.#size = size;
    this.#at = at;
    this.#end = type === map || type === list ? -1 : type === boolean ? at : at + size; // a boolean's size is its value
    if (this.#end > this.#bytes.length) throw outside();
  }

  #byte(at: number): number {
    if (at >= this.#bytes.length) throw outside();
    return this.#bytes[at];
  }
}

const outside = () => new BadDatabase("unexpected end of database");
