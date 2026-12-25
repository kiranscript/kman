import { formatNetwork, network, parseAddress, parseNetwork, plain, type Network } from "../token/address.ts";
import { quote } from "../token/text.ts";

const maxNetworks = 64;
const maxCountries = 250; // ISO 3166-1 has 249 codes

// Checks a policy's address locks as they were written, and returns them in the form kman keeps: networks in CIDR form,
// with a bare address a network of one, and country codes in capitals. It throws for a lock that would lock nothing, or
// that no request could match.
export function checkNetworks(written: readonly string[]): string[] {
  if (written.length > maxNetworks) throw new Error(`allowed_cidrs: at most ${maxNetworks} networks`);
  const networks: string[] = [];
  for (const text of written) {
    const { network, problem } = networkOf(text);
    if (!network) throw new Error(`allowed_cidrs ${quote(text)}: ${problem}`);
    if (networks.includes(network)) throw new Error(`allowed_cidrs: ${quote(network)} is listed twice`);
    networks.push(network);
  }
  return networks;
}

export function checkCountries(written: readonly string[]): string[] {
  if (written.length > maxCountries) throw new Error(`allowed_countries: at most ${maxCountries} countries`);
  const countries: string[] = [];
  for (const text of written) {
    if (!/^[A-Za-z]{2}$/.test(text)) throw new Error(`allowed_countries ${quote(text)}: use a two-letter ISO 3166-1 code such as US`);
    const country = text.toUpperCase();
    if (countries.includes(country)) throw new Error(`allowed_countries: ${quote(country)} is listed twice`);
    countries.push(country);
  }
  return countries;
}

function networkOf(text: string): { network?: string; problem?: string } {
  if (text === "") return { problem: "a network is not empty" };
  const slash = text.indexOf("/");
  const address = parseAddress(slash < 0 ? text : text.slice(0, slash));
  const masked = slash < 0 ? address && network(address.bytes, 8 * address.bytes.length) : parseNetwork(text);
  if (!address || address.zone !== "" || !masked) return { problem: "use an address or a network such as 203.0.113.0/24" };
  if (plain(address).length !== address.bytes.length) return { problem: "write an IPv4 network as IPv4, such as 203.0.113.0/24: kman sees an IPv4 client as one" };
  if (masked.bits === 0) return { problem: "this is every address; to allow every address, leave the lock out" };
  if (Buffer.compare(masked.bytes, address.bytes) !== 0) return { problem: `it has bits set past its prefix; did you mean ${formatNetwork(masked)}?` };
  return { network: formatNetwork(masked) };
}

export const holds = (within: Network, bytes: Uint8Array) => bytes.length === within.bytes.length && Buffer.compare(network(bytes, within.bits).bytes, within.bytes) === 0;
