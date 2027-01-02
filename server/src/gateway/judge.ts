// Whether a request may be sent, by what it asks for: the paths and models that its key and its upstream allow, and what it
// may spend. The proxy asks it of each request, and the preview of a policy of those that were sent before, so that the two
// can't disagree.
import type { Meter, Reservation } from "../meter/meter.ts";
import { evaluate } from "../policy/evaluate.ts";
import { modelOf } from "../policy/model.ts";
import { profileOf } from "../profiles/profile.ts";
import type { LiveKey, LiveUpstream } from "../registry/registry.ts";
import { nothing } from "./body.ts";
import type { Refusal } from "./errors.ts";
import { safeModel } from "./event.ts";

type Ruled = { key: Pick<LiveKey, "id" | "compiled">; upstream: LiveUpstream };

// The path is matched as it was sent, so what is matched is what is forwarded.
export function policyRefusal({ method, path, body }: { method: string; path: string; body: Buffer }, { key, upstream }: Ruled): Refusal | undefined {
  const model = key.compiled.needsModel ? modelOf(body) : undefined;
  const code = evaluate({ method, path, model, upstream: upstream.rules }, key.compiled);
  if (code === "allow") return undefined;
  return code === "unmetered_request" ? { code, message: "This virtual key is limited to certain models, and kman cannot read a model from this request." } : { code };
}

// Takes a reservation against the key's spend, or says why the request is refused. Without either there is nothing to
// reserve.
export function reserve(meter: Meter, now: number, body: Buffer, { key, upstream }: Ruled, path = ""): { model: string; reservation?: Reservation; refusal?: Refusal } {
  const { dailyCapMicro, monthlyCapMicro, requiresMetering: strict } = key.compiled;
  const profile = profileOf(upstream.profile);
  const asked = profile.askForReservation(path, body);
  let { model, metered } = asked;
  const { maxTokens, serviceTier } = asked;
  // Cap-only keys must parse "model" with the same strictness as model-allowlisted keys so duplicate keys,
  // case variants, invalid UTF-8, or malformed trailing JSON cannot hide or confuse the metered model.
  if (strict && profile.meters) {
    const exact = modelOf(body);
    if (!exact) {
      model = "";
      metered = false;
    } else {
      model = exact;
      metered = true;
    }
  }
  const got = meter.reserve(now, {
    keyId: key.id, upstreamId: upstream.id, preset: upstream.preset, multiplierPPM: upstream.priceMultiplierPPM,
    meters: profile.meters, metered, model, maxTokens, serviceTier, requestBytes: body.length,
    dailyCapMicro, monthlyCapMicro, strict,
  });
  switch (got) {
    case "cap reached":
      return { model, refusal: { code: "spend_cap_reached" } };
    case "unmetered":
      return { model, refusal: { code: "unmetered_request" } };
    case "unknown price":
      return { model, refusal: { code: "unknown_model_price", message: unknownPrice(model, upstream.name) } };
    case "store unavailable":
      return { model, refusal: { code: "store_unavailable" } };
    default:
      return { model, reservation: got };
  }
}

// Says which model has no price, and where the operator can set one. A model name that isn't a plain id is the app's to
// choose, and isn't repeated.
function unknownPrice(model: string, upstream: string): string {
  if (!safeModel.test(model)) return `kman has no price for this model on upstream ${upstream}. Ask the operator to set a price override in the dashboard Pricing page or via PUT /admin/v1/price-overrides.`;
  return `kman has no price for model ${model} on upstream ${upstream}. Set a price override in the dashboard Pricing page or via PUT /admin/v1/price-overrides.`;
}

// The code the proxy would refuse a request with, for what it asks, or "" for one that it would let through. path is
// decoded, as an event has it, and model empty when it named none. Who sends it, how often and what is already spent are
// not judged, so a spend cap is never the answer. Nothing is spent but in meter, which must be the caller's own.
export function wouldRefuse(ruled: Ruled, meter: Meter, now: number, method: string, path: string, model: string): string {
  const body = model === "" ? nothing : Buffer.from(JSON.stringify({ model }));
  const refusal = policyRefusal({ method, path: escaped(path), body }, ruled) ?? reserve(meter, now, body, ruled, path).refusal;
  return refusal === undefined || refusal.code === "spend_cap_reached" ? "" : refusal.code;
}

const escaped = (path: string) =>
  path.replace(/[^A-Za-z0-9\-_.~$&+,/:;=@]+/g, (text) => Array.from(Buffer.from(text), (byte) => `%${byte.toString(16).toUpperCase().padStart(2, "0")}`).join(""));
