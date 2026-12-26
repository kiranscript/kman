// The settings an operator changes while kman runs.
import type { Network } from "../token/address.ts";
import { parseProxy } from "./proxies.ts";

// The networks of trusted_proxies: as an operator set them, or else as kman.yaml has them. One that can't be read is left
// out, so that no proxy is trusted by mistake.
export function trustedProxies(settings: ReadonlyMap<string, string>, configured: readonly string[]): Network[] {
  const stored = settings.get("trusted_proxies");
  let list = configured;
  if (stored !== undefined) {
    try {
      list = (JSON.parse(stored) as string[] | null) ?? [];
    } catch (err) {
      throw new Error(`setting trusted_proxies: ${(err as Error).message}`, { cause: err });
    }
  }
  return list.flatMap((text) => {
    try {
      return [parseProxy("trusted_proxies", text)];
    } catch {
      return [];
    }
  });
}
