// What stands in for the policy module until #310: it can tell that there is nothing to enforce, and allows only that.
import type { Key, Upstream } from "../registry/registry.ts";

const policyVersion = 1;

// Why this build can't hold a request to its key's policy: undefined when it can, because the key has none and its upstream
// allows every path, and empty for a path that is refused under any policy.
export function interimPolicy({ policy, policyVersion: version }: Key, { paths }: Upstream, path: string): string | undefined {
  if (version !== policyVersion || policy.trim() !== "{}") return "the key has a policy";
  if (!paths.includes("* /**")) return "its upstream allows only certain paths";
  // One the upstream might read otherwise than kman does.
  return /\/\/|\/\.{1,2}(?:\/|$)|\\|%(?:2e|2f|5c|7f|[01][0-9a-f])|%(?![0-9a-f]{2})/i.test(path) ? "" : undefined;
}
