// IP addresses and networks, read and written as Go's net/netip does. It is here because every module may import this
// one.
import { isIPv4, isIPv6 } from "node:net";

export type Address = {
  bytes: Uint8Array; // 4 or 16
  zone: string;
};
export type Network = { bytes: Uint8Array; bits: number }; // masked

export function parseAddress(text: string): Address | undefined {
  if (isIPv4(text)) return { bytes: Uint8Array.from(text.split("."), Number), zone: "" };
  if (!isIPv6(text)) return undefined;
  const at = text.indexOf("%");
  const [address, zone] = at < 0 ? [text, ""] : [text.slice(0, at), text.slice(at + 1)];
  // An IPv4 address at the end stands for the last two groups.
  const groups = address.replace(/[^:]+\.[^:]+$/, (v4) => {
    const [a, b, c, d] = v4.split(".").map(Number);
    return `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  });
  const [head, tail] = groups.split("::").map((half) => (half === "" ? [] : half.split(":")));
  const all = tail ? [...head, ...Array<string>(8 - head.length - tail.length).fill("0"), ...tail] : head;
  return { bytes: Uint8Array.from(all.flatMap((g) => [parseInt(g, 16) >> 8, parseInt(g, 16) & 255])), zone };
}

const mapped = (bytes: Uint8Array) => bytes.length === 16 && bytes.subarray(0, 12).every((b, i) => b === (i < 10 ? 0 : 255));

// The address without its zone, and as IPv4 when it is IPv4 written as IPv6.
export function plain({ bytes }: Address): Uint8Array {
  return mapped(bytes) ? bytes.slice(12) : bytes;
}

export function isLoopback(address: Address): boolean {
  const bytes = plain(address);
  return bytes.length === 4 ? bytes[0] === 127 : bytes.every((b, i) => b === (i < 15 ? 0 : 1));
}

export const isUnspecified = (address: Address) => plain(address).every((b) => b === 0);

export function formatAddress(bytes: Uint8Array): string {
  if (bytes.length === 4) return bytes.join(".");
  if (mapped(bytes)) return `::ffff:${bytes.subarray(12).join(".")}`;
  const groups = Array.from({ length: 8 }, (_, i) => ((bytes[2 * i] << 8) | bytes[2 * i + 1]).toString(16));
  // The first of the longest runs of zeros is written "::", if it is longer than one group.
  let [from, length] = [0, 1];
  for (let i = 0; i < 8; i++) {
    let n = 0;
    while (i + n < 8 && groups[i + n] === "0") n++;
    if (n > length) [from, length] = [i, n];
  }
  return length === 1 ? groups.join(":") : `${groups.slice(0, from).join(":")}::${groups.slice(from + length).join(":")}`;
}

export function network(bytes: Uint8Array, bits: number): Network {
  return { bytes: bytes.map((b, i) => b & (0xff00 >> Math.min(8, Math.max(0, bits - 8 * i)))), bits };
}

// Whether an address, plain as it is here, is in a network. An IPv4 address is in no IPv6 network.
export function contains({ bytes, bits }: Network, address: Uint8Array): boolean {
  if (address.length !== bytes.length) return false;
  for (let i = 0, left = bits; left > 0; i++, left -= 8) {
    if ((address[i] ^ bytes[i]) & (left < 8 ? 0xff00 >> left : 0xff)) return false;
  }
  return true;
}

export function parseNetwork(text: string): Network | undefined {
  const slash = text.lastIndexOf("/");
  const address = slash < 0 ? undefined : parseAddress(text.slice(0, slash));
  const bits = text.slice(slash + 1);
  if (!address || address.zone !== "" || !/^(0|[1-9]\d{0,2})$/.test(bits) || Number(bits) > 8 * address.bytes.length) return undefined;
  return network(address.bytes, Number(bits));
}

export const formatNetwork = ({ bytes, bits }: Network) => `${formatAddress(bytes)}/${bits}`;
