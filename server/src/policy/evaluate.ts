// The decision about a request: a pure function of it and its key's policy.
import { parseNetwork, plain, type Address, type Network } from "../token/address.ts";
import { holds } from "./locks.ts";
import { Paths } from "./paths.ts";
import { parsePolicy, requiresMetering, version as readable, type Policy } from "./policy.ts";

// What policy says to do with a request. All but allow are refusals, by SPEC §6's codes.
export type Decision = "allow" | "path_not_allowed" | "model_not_allowed" | "unmetered_request" | "address_not_allowed";

// A key's policy ready for the request path. Make it once, when the registry's snapshot is made; it never changes.
export type Compiled = {
  readonly error: Error | undefined; // why the policy can't be read, if it can't. Such a policy allows no request.
  readonly rpm: number; // the requests a minute, 0 for no limit
  readonly dailyCapMicro: bigint; // 0 for none
  readonly monthlyCapMicro: bigint;
  readonly requiresMetering: boolean; // the key may send only requests kman can meter
  readonly needsModel: boolean; // evaluate reads Facts.model, so whoever has to read it from a body may skip that otherwise
  readonly addressLocked: boolean; // the key is locked to networks or countries
  readonly countryLocked: boolean; // to countries, which needs a GeoIP database to hold anything to
  readonly rules: Rules;
};

type Rules = {
  readonly paths: Paths | undefined; // the key's own list, or undefined for its upstream's
  readonly models: ReadonlySet<string>;
  readonly modelPrefixes: readonly string[];
  readonly networks: readonly Network[];
  readonly countries: readonly string[];
};

// Makes the compiled form of a stored policy: the version and the JSON that normalize gave. A policy that can't be read,
// such as one from a newer kman, still gives one that can be used, which allows no request: failing open would drop a
// key's limits. Its error says why, for a log.
export function compile(version: number, stored: string): Compiled {
  try {
    if (version !== readable) throw new Error(`policy version ${version}: this kman reads version ${readable}`);
    if (stored === "") throw new Error("a policy is a JSON object");
    const policy = parsePolicy(stored);
    return { ...compiled(policy), error: undefined, requiresMetering: requiresMetering(policy) };
  } catch (err) {
    return { ...compiled(parsePolicy("")), error: err as Error, requiresMetering: true };
  }
}

function compiled(policy: Policy) {
  const isPrefix = (model: string) => model.endsWith("*");
  return {
    rpm: policy.rpmLimit,
    dailyCapMicro: policy.dailyCapMicro,
    monthlyCapMicro: policy.monthlyCapMicro,
    needsModel: policy.allowedModels.length > 0,
    addressLocked: policy.allowedCIDRs.length > 0 || policy.allowedCountries.length > 0,
    countryLocked: policy.allowedCountries.length > 0,
    rules: {
      paths: policy.allowedPaths.length > 0 ? new Paths(policy.allowedPaths) : undefined,
      models: new Set(policy.allowedModels.filter((model) => !isPrefix(model))),
      modelPrefixes: policy.allowedModels.filter(isPrefix).map((model) => model.slice(0, -1)),
      networks: policy.allowedCIDRs.map((text) => parseNetwork(text)!),
      countries: policy.allowedCountries,
    },
  };
}

// What evaluate decides from.
export type Facts = {
  method: string; // as sent
  path: string; // as sent, escapes and all, with a character for each byte
  model: string | undefined; // the request's model, or undefined when kman could read none (modelOf)
  upstream: Paths | undefined; // the upstream's path allowlist
};

// Decides whether a request may go on.
//
// The path is held to the upstream's allowlist, or to the key's own when it has one. A key with a model allowlist or a spend
// cap must satisfy both, so that neither can be got round by a route kman reads no model from. A request with no model to
// hold to a key's allowlist is an unmetered request, since it could name any model upstream.
export function evaluate(facts: Facts, policy: Compiled): Decision {
  if (policy.error) return "path_not_allowed";
  const { paths, models, modelPrefixes } = policy.rules;
  if (paths && !paths.match(facts.method, facts.path)) return "path_not_allowed";
  if ((!paths || policy.requiresMetering) && !facts.upstream?.match(facts.method, facts.path)) return "path_not_allowed";
  if (!policy.needsModel) return "allow";
  const { model } = facts;
  if (model === undefined) return "unmetered_request";
  return models.has(model) || modelPrefixes.some((prefix) => model.startsWith(prefix)) ? "allow" : "model_not_allowed";
}

// Where a request came from.
export type Origin = {
  address: Address | undefined; // the client's, or undefined when kman has none
  // The address's ISO 3166-1 code in capitals, empty when no GeoIP database says. Only a policy with a country lock reads
  // it (countryLocked), so a caller may skip the lookup without one.
  country: string;
};

// Holds a request to its key's address locks: it gives allow or address_not_allowed. An address kman can't place, or a
// country no database names, fails the lock it is held to: a lock never lets through what it can't check.
//
// It is apart from evaluate so that a gateway can refuse an address before it reads the request's body. A policy that can't
// be read is left to evaluate, which refuses everything.
export function evaluateOrigin({ address, country }: Origin, policy: Compiled): Decision {
  const { networks, countries } = policy.rules;
  if (networks.length > 0) {
    const bytes = address && plain(address);
    if (!bytes || !networks.some((network) => holds(network, bytes))) return "address_not_allowed";
  }
  return countries.length > 0 && !countries.includes(country) ? "address_not_allowed" : "allow";
}
