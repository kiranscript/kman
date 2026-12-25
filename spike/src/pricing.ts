// A port of internal/pricing. Money is exact: big integers, rounded up, held at int64's largest.
import type { Tool } from "./usage.ts";
const MAX = 2n ** 63n - 1n;
type Rates = { input?: number; output?: number; cached?: number; cache_write?: number; cache_write_1h?: number; audio_input?: number; audio_output?: number; audio_cached?: number };
type Schedule = Rates & { long?: (Rates & { above: number })[] };
type Entry = Schedule & { mode: string; max_output?: number; tiers?: Record<string, Schedule>; tools?: Record<string, number> };
export interface PriceData { global: Record<string, Entry>; presets: Record<string, Record<string, Entry>> }

export interface Billed {
  input: number; output: number; cached: number; cacheWrite: number; cacheWrite1h: number;
  audioIn: number; audioOut: number; audioCached: number; tools: Tool[];
}

const cap = (n: bigint) => (n > MAX ? MAX : n);
export function mulDivCeil(a: bigint, b: bigint, c: bigint): bigint {
  return a <= 0n || b <= 0n ? 0n : cap((a * b + c - 1n) / c);
}
const tokens = (n: number, perMillion: number) => (n <= 0 || perMillion <= 0 ? 0n : mulDivCeil(BigInt(n), BigInt(perMillion), 1_000_000n));

function charge(e: Entry, s: Schedule, u: Billed): bigint {
  const all = BigInt(u.input) + BigInt(u.cached) + BigInt(u.cacheWrite) + BigInt(u.cacheWrite1h) + BigInt(u.audioIn) + BigInt(u.audioCached);
  let r: Rates = s;
  for (const band of s.long ?? []) if (all > BigInt(band.above)) r = band;
  const input = r.input ?? 0, output = r.output ?? 0;
  const write = r.cache_write ?? input, audio = r.audio_input ?? input;
  let total = tokens(u.input, input) + tokens(u.output, output) + tokens(u.cached, r.cached ?? input) + tokens(u.cacheWrite, write)
    + tokens(u.cacheWrite1h, r.cache_write_1h ?? write) + tokens(u.audioIn, audio) + tokens(u.audioOut, r.audio_output ?? output)
    + tokens(u.audioCached, r.audio_cached ?? audio);
  for (const t of u.tools) total += mulDivCeil(BigInt(t.calls), BigInt(e.tools?.[t.name] ?? 0), 1n);
  return cap(total);
}

function pick(e: Entry, name: string, unnamedIsHighest: boolean, u: Billed): bigint {
  if (name === "default" || name === "standard" || (name === "" && !unnamedIsHighest)) return charge(e, e, u);
  if (e.tiers && Object.hasOwn(e.tiers, name)) return charge(e, e.tiers[name], u);
  let most = charge(e, e, u);
  for (const s of Object.values(e.tiers ?? {})) { const c = charge(e, s, u); if (c > most) most = c; }
  return most;
}

export class Prices {
  private global: Map<string, Entry>; private presets: Map<string, Map<string, Entry>>;
  constructor(d: PriceData) {
    this.global = new Map(Object.entries(d.global));
    this.presets = new Map(Object.entries(d.presets).map(([k, v]) => [k, new Map(Object.entries(v))]));
  }
  private entry(preset: string, model: string): Entry | undefined { return this.presets.get(preset)?.get(model) ?? this.global.get(model); }
  private times(micro: bigint, ppm: number): bigint { return ppm === 0 ? micro : mulDivCeil(micro, BigInt(ppm), 1_000_000n); }

  estimate(preset: string, model: string, ppm: number, bytes: number, maxTokens: number, tier: string): bigint | null {
    const e = this.entry(preset, model);
    if (!e) return null;
    let output = e.max_output ?? 0;
    if (maxTokens > 0 && maxTokens < output) output = maxTokens;
    const u: Billed = { input: Math.ceil(bytes / 4), output, cached: 0, cacheWrite: 0, cacheWrite1h: 0, audioIn: 0, audioOut: 0, audioCached: 0, tools: [] };
    return this.times(pick(e, tier, true, u), ppm);
  }
  cost(preset: string, model: string, requested: string, ppm: number, tier: string, u: Billed): bigint | null {
    const e = this.entry(preset, model) ?? this.entry(preset, requested);
    return e ? this.times(pick(e, tier, false, u), ppm) : null;
  }
}
