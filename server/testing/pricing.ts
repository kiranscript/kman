// Prices as the recorded results write them.
import fs from "node:fs";
import type { Usage } from "../src/pricing/price.ts";
import { parse, tableOf, type Override, type Request, type Table } from "../src/pricing/table.ts";

type Row<Names extends string> = { [name in Names]?: string };

export type RecordedOverride = Row<"upstream_id" | "model" | "max_output" | "input" | "output" | "cached" | "cache_write" | "cache_write_1h" | "audio_input" | "audio_output" | "audio_cached">;
export type RecordedRequest = Row<"upstream_id" | "preset" | "model" | "service_tier" | "multiplier_ppm" | "request_bytes" | "max_tokens" | "duration_ns">;
export type RecordedUsage = Row<
  | "upstream_id" | "preset" | "model" | "requested_model" | "service_tier" | "multiplier_ppm" | "input_tokens" | "output_tokens" | "cached_tokens" | "cache_write_tokens"
  | "cache_write_1h_tokens" | "audio_input_tokens" | "audio_output_tokens" | "audio_cached_tokens" | "duration_ns" | "text_inputs" | "reported_micro"
> & { reported_cost?: boolean; tools?: { name: string; calls: string }[] };
export type RecordedTable = { name: string; table?: unknown; file?: string; overrides: RecordedOverride[] };

const int = (n: string | undefined) => BigInt(n ?? 0);
const optional = (n: string | undefined) => (n === undefined ? undefined : BigInt(n));

export const override = (o: RecordedOverride): Override => ({
  upstreamId: o.upstream_id ?? "",
  model: o.model ?? "",
  maxOutput: int(o.max_output),
  input: int(o.input),
  output: int(o.output),
  cached: optional(o.cached),
  cacheWrite: optional(o.cache_write),
  cacheWrite1h: optional(o.cache_write_1h),
  audioInput: optional(o.audio_input),
  audioOutput: optional(o.audio_output),
  audioCached: optional(o.audio_cached),
});

export const request = (r: RecordedRequest): Request => ({
  upstreamId: r.upstream_id ?? "",
  preset: r.preset ?? "",
  model: r.model ?? "",
  multiplierPPM: int(r.multiplier_ppm),
  requestBytes: int(r.request_bytes),
  maxTokens: int(r.max_tokens),
  serviceTier: r.service_tier ?? "",
  durationNs: int(r.duration_ns),
});

export const usage = (u: RecordedUsage): Usage => ({
  upstreamId: u.upstream_id ?? "",
  preset: u.preset ?? "",
  multiplierPPM: int(u.multiplier_ppm),
  model: u.model ?? "",
  requestedModel: u.requested_model ?? "",
  serviceTier: u.service_tier ?? "",
  inputTokens: int(u.input_tokens),
  outputTokens: int(u.output_tokens),
  cachedTokens: int(u.cached_tokens),
  cacheWriteTokens: int(u.cache_write_tokens),
  cacheWrite1hTokens: int(u.cache_write_1h_tokens),
  audioInputTokens: int(u.audio_input_tokens),
  audioOutputTokens: int(u.audio_output_tokens),
  audioCachedTokens: int(u.audio_cached_tokens),
  durationNs: int(u.duration_ns),
  textInputs: int(u.text_inputs),
  tools: u.tools?.map(({ name, calls }) => ({ name, calls: BigInt(calls) })),
  reportedMicro: u.reported_cost ? int(u.reported_micro) : undefined,
});

// The table the recorded results were priced by.
export const pinned = () => parse(fs.readFileSync(new URL("../../golden/data/price-table.json", import.meta.url), "utf8"));

export const recordedTable = ({ table, file, overrides }: RecordedTable): Table => (file ? pinned() : tableOf(table)).withOverrides(overrides.map(override));
