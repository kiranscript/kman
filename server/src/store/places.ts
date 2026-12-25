import { formatNetwork, network, parseAddress, plain } from "../token/address.ts";

// How many places of one kind a key keeps. The rest are counted in one row, so that a key used from everywhere, as a
// leaked one is, can't fill the table.
export const maxPlacesPerKind = 1000;
export const otherPlaces = ""; // the value of that row

// The network an address is counted in: its /24 for IPv4 and its /64 for IPv6. Empty for what is no address.
export function networkOf(ip: string): string {
  const address = parseAddress(ip);
  if (!address) return "";
  const bytes = plain(address);
  return formatNetwork(network(bytes, bytes.length === 4 ? 24 : 64));
}
