// Usage and requests as the recorded results write them.
import type { Asked, Usage } from "../src/profiles/profile.ts";
import { bytes, encoded, type Text } from "./golden.ts";

type Counts = "input_tokens" | "output_tokens" | "cached_tokens" | "cache_write_tokens" | "cache_write_1h_tokens" | "audio_input_tokens" | "audio_output_tokens" | "audio_cached_tokens";
export type RecordedUsage = Partial<Record<Counts, string>> & {
  seen?: true;
  model?: Text;
  service_tier?: Text;
  tools?: { name: string; calls: string }[];
  reported_cost?: true;
  reported_micro?: string;
};
export type RecordedAsked = { metered?: true; model?: Text; max_tokens?: string; service_tier?: Text };

const text = (t: Text | undefined) => bytes(t ?? "").toString("hex");
const kept = (s: string) => encoded(s).toString("hex");

export function recordedUsage(want: RecordedUsage): unknown {
  return {
    seen: want.seen ?? false,
    model: text(want.model),
    serviceTier: text(want.service_tier),
    inputTokens: Number(want.input_tokens ?? 0),
    outputTokens: Number(want.output_tokens ?? 0),
    cachedTokens: Number(want.cached_tokens ?? 0),
    cacheWriteTokens: Number(want.cache_write_tokens ?? 0),
    cacheWrite1hTokens: Number(want.cache_write_1h_tokens ?? 0),
    audioInputTokens: Number(want.audio_input_tokens ?? 0),
    audioOutputTokens: Number(want.audio_output_tokens ?? 0),
    audioCachedTokens: Number(want.audio_cached_tokens ?? 0),
    tools: (want.tools ?? []).map(({ name, calls }) => ({ name, calls: Number(calls) })),
    reportedMicro: want.reported_cost ? BigInt(want.reported_micro ?? 0) : undefined,
  };
}

export const gotUsage = (u: Usage): unknown => ({ ...u, model: kept(u.model), serviceTier: kept(u.serviceTier) });

export const recordedAsked = (want: RecordedAsked): unknown => ({
  metered: want.metered ?? false,
  model: text(want.model),
  maxTokens: Number(want.max_tokens ?? 0),
  serviceTier: text(want.service_tier),
});

export const gotAsked = (a: Asked): unknown => ({ ...a, model: kept(a.model), serviceTier: kept(a.serviceTier) });

// A response's headers as Node has them.
export const nodeHeaders = (headers: Record<string, string[]>) => Object.fromEntries(Object.entries(headers).map(([name, values]) => [name.toLowerCase(), values]));
