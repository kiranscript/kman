export interface Upstream { id: string; name: string; preset: string; profile: string; host: string; port: number; tls: boolean; serverName: string; paths: string[]; injectUsage: boolean; header: string; ppm: number }
export interface Key { id: string; status: string; expiresAt: number; secrets: { hash: Uint8Array; until: number }[]; credentialId: string; upstreamId: string; policy: any; gen: number }
export interface Event { ts: number; keyId: string; kind: "request" | "blocked"; ip: string; upstreamId: string; model: string; op: string; status: number; code: string; latency: number; reqBytes: number; respBytes: number; tokensIn: number; tokensOut: number; cached: number; cost: bigint | null; estimated: boolean; client: string }
export type ToGateway =
  | { type: "snapshot"; gen: number; keys: Key[]; upstreams: Upstream[]; credentials: [string, Uint8Array][]; spend: { keyId: string; day: string; cost: bigint; requests: number }[] }
  | { type: "key"; gen: number; key: Key } | { type: "saved"; id: number; ok: boolean } | { type: "stats"; id: number };
export type ToControl =
  | { type: "applied"; gen: number } | { type: "events"; list: Event[] } | { type: "spend"; id: number; incs: import("./meter.ts").Increment[] }
  | { type: "stats"; id: number; stats: unknown } | { type: "listening"; port: number } | { type: "stop" };
