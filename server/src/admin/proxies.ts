import { network, parseAddress, parseNetwork, plain, type Network } from "../token/address.ts";
import { quote } from "../token/text.ts";

// Reads an address or a network of trusted_proxies, or of the dashboard's own list. An address is a network of one.
export function parseProxy(setting: string, text: string): Network {
  const proxies = parseNetwork(text);
  if (proxies) return proxies;
  const address = parseAddress(text);
  if (!address || address.zone !== "") throw new Error(`${setting} ${quote(text)}: use an address or a network such as 10.0.0.0/8`);
  const bytes = plain(address);
  return network(bytes, 8 * bytes.length);
}
