// What a request costs on one entry of the price table. Money is in whole microdollars, rounded up, and exact.
import type { Entry, Rates, Schedule } from "./table.ts";

// A whole number of at most 64 bits. A plain number must be exact, so at most 2^53.
export type Int = number | bigint;

// What a response reported, as profiles reads it, and what is known about its request. Token counts are disjoint:
// inputTokens holds neither cached, cache-write nor audio tokens.
export type Usage = Counts & {
  upstreamId: string; // finds its overrides; empty sees only the install's
  preset: string;
  multiplierPPM: Int; // the upstream's price multiplier; 1,000,000 is ×1, as is 0
  model: string; // the model the response names, or the requested one when it names none
  requestedModel: string; // what to charge when the table doesn't know model
  serviceTier: string; // the tier reported; empty when none is
  reportedMicro?: Int; // the response's cost as the provider reported it, zero included, which is final
};

export type Counts = {
  inputTokens?: Int;
  outputTokens?: Int;
  cachedTokens?: Int;
  cacheWriteTokens?: Int;
  cacheWrite1hTokens?: Int;
  audioInputTokens?: Int;
  audioOutputTokens?: Int;
  audioCachedTokens?: Int;
  durationNs?: Int; // voice: the session time billed
  textInputs?: Int; // voice: the text inputs billed
  tools?: readonly { name: string; calls: Int }[]; // the server-tool calls: web_search, file_search, code_interpreter, maps_grounding
};

const most = 2n ** 63n - 1n; // what the database holds
const million = 1_000_000n;
const minuteNs = 60_000_000_000n;

// Keeps an amount within what can be stored: one too large stays at the largest, rather than turning into a small one.
export const held = (micro: bigint) => (micro < 0n ? 0n : micro > most ? most : micro);

// a×b÷c, rounded up. A negative argument counts as zero.
function mulDivCeil(a: Int, b: Int, c: bigint): bigint {
  if (a <= 0 || b <= 0) return 0n;
  return held((BigInt(a) * BigInt(b) + c - 1n) / c);
}

// The tokens a request of this many bytes is taken for: a quarter, and a started one counts.
export const wholeTokens = (bytes: Int) => mulDivCeil(bytes, 1, 4n);

// Applies an upstream's price multiplier to a charge. It scales the whole charge, not each rate.
export const multiplied = (micro: bigint, ppm: Int) => (BigInt(ppm) === 0n ? micro : mulDivCeil(micro, ppm, million));

// Chooses the schedule for a named tier. The names default and standard mean the base schedule, and so does no name
// unless unnamedIsDearest. Any other name the entry doesn't know is priced at whichever schedule charges the most.
export function pick(entry: Entry, name: string, unnamedIsDearest: boolean, counts: Counts): { schedule: Schedule; tier: string } {
  if (name === "default" || name === "standard" || (name === "" && !unnamedIsDearest)) return { schedule: entry, tier: "" };
  const known = entry.tiers.get(name);
  if (known) return { schedule: known, tier: name };
  let best = { schedule: entry as Schedule, tier: "" };
  if (entry.tiers.size === 0) return best;
  let dearest = charge(entry, entry, counts);
  for (const [tier, schedule] of entry.tiers) {
    const micro = charge(entry, schedule, counts);
    // Of tiers that cost the same it is the first by name, and the base schedule before any.
    if (micro > dearest || (micro === dearest && best.tier !== "" && tier < best.tier)) {
      best = { schedule, tier };
      dearest = micro;
    }
  }
  return best;
}

// Prices what was used on one schedule of an entry.
export function charge(entry: Entry, schedule: Schedule, counts: Counts): bigint {
  const { inputTokens = 0, outputTokens = 0, cachedTokens = 0, cacheWriteTokens = 0, cacheWrite1hTokens = 0, audioInputTokens = 0, audioOutputTokens = 0, audioCachedTokens = 0 } = counts;
  const rates = band(schedule, [inputTokens, cachedTokens, cacheWriteTokens, cacheWrite1hTokens, audioInputTokens, audioCachedTokens]);
  const { input, output, cached = input, cacheWrite = input, cacheWrite1h = cacheWrite, audioInput = input, audioOutput = output, audioCached = audioInput } = rates;
  let total =
    mulDivCeil(inputTokens, input, million) +
    mulDivCeil(outputTokens, output, million) +
    mulDivCeil(cachedTokens, cached, million) +
    mulDivCeil(cacheWriteTokens, cacheWrite, million) +
    mulDivCeil(cacheWrite1hTokens, cacheWrite1h, million) +
    mulDivCeil(audioInputTokens, audioInput, million) +
    mulDivCeil(audioOutputTokens, audioOutput, million) +
    mulDivCeil(audioCachedTokens, audioCached, million) +
    mulDivCeil(counts.durationNs ?? 0, entry.perMinute, minuteNs) +
    mulDivCeil(counts.textInputs ?? 0, entry.perTextInput, 1n);
  for (const { name, calls } of counts.tools ?? []) total += mulDivCeil(calls, entry.toolFees.get(name) ?? 0, 1n);
  return held(total);
}

// The rates for a request with this much input, of every kind together.
function band(schedule: Schedule, inputs: Int[]): Rates {
  if (schedule.long.length === 0) return schedule;
  let input = 0n;
  for (const n of inputs) if (n > 0) input += BigInt(n);
  return schedule.long.findLast(({ above }) => input > above) ?? schedule;
}
