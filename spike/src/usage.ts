// A port of internal/profiles: what a request says it will cost, and what a
// response reports it used. A chunk may split anywhere.
const QUOTE = 34, BACKSLASH = 92, LBRACE = 123, RBRACE = 125, LBRACK = 91, RBRACK = 93, COMMA = 44, COLON = 58, LF = 10, CR = 13;
const MAX_COUNT = 2 ** 53;
const isSpace = (b: number) => b === 32 || b === 9 || b === LF || b === CR;

export interface Asked { model: string; metered: boolean; maxTokens: number; tier: string }
export interface Tool { name: string; calls: number }
export interface Usage {
  seen: boolean; model: string; tier: string;
  input: number; output: number; cached: number; cacheWrite: number; cacheWrite1h: number;
  audioIn: number; audioOut: number; audioCached: number;
  tools: Tool[]; reported: boolean; reportedMicro: bigint;
}

function skipSpace(b: Buffer, i: number): number {
  while (i < b.length && isSpace(b[i])) i++;
  return i;
}

/** Finds the end of strings with native searches, so that a long body costs little even with no JIT. */
class Strings {
  b: Buffer;
  slash = -2; // the next backslash at or after the last search; -2 is unknown
  constructor(b: Buffer) { this.b = b; }
  end(i: number): number { // i is the opening quote
    let at = i + 1;
    for (;;) {
      const q = this.b.indexOf(QUOTE, at);
      if (q < 0) return -1;
      if (this.slash !== -1 && this.slash < at) this.slash = this.b.indexOf(BACKSLASH, at);
      if (this.slash < 0 || this.slash > q) return q;
      at = this.slash + 2;
    }
  }
}

function stringValue(raw: Buffer): string | null {
  if (raw.length < 2 || raw[0] !== QUOTE) return null;
  if (!raw.includes(BACKSLASH)) return raw.toString("utf8", 1, raw.length - 1);
  try { return JSON.parse(raw.toString()); } catch { return null; }
}

const NUMBER = /^-?[0-9]+(\.[0-9]+)?([eE][+-]?[0-9]+)?$/;
function tokenLimit(raw: Buffer): number {
  if (raw.length > 400) return 0;
  const s = raw.toString("latin1");
  if (!NUMBER.test(s)) return 0;
  const f = Number(s);
  return f <= 0 || f > MAX_COUNT ? 0 : Math.ceil(f);
}

function endOfValue(b: Buffer, i: number, strings: Strings): number {
  if (i >= b.length) return -1;
  if (b[i] === QUOTE) { const e = strings.end(i); return e < 0 ? -1 : e + 1; }
  if (b[i] === LBRACE || b[i] === LBRACK) {
    let depth = 0;
    for (; i < b.length; i++) {
      const c = b[i];
      if (c === QUOTE) { i = strings.end(i); if (i < 0) return -1; }
      else if (c === LBRACE || c === LBRACK) depth++;
      else if ((c === RBRACE || c === RBRACK) && --depth === 0) return i + 1;
    }
    return -1;
  }
  let j = i;
  while (j < b.length && b[j] !== COMMA && b[j] !== RBRACE && b[j] !== RBRACK && !isSpace(b[j])) j++;
  return j === i ? -1 : j;
}

export function ask(body: Buffer): Asked {
  const a: Asked = { model: "", metered: false, maxTokens: 0, tier: "" };
  let have = false;
  const strings = new Strings(body);
  let i = skipSpace(body, 0);
  if (body[i] === LBRACE) {
    i++;
    for (;;) {
      i = skipSpace(body, i);
      if (body[i] !== QUOTE) break;
      let end = strings.end(i);
      if (end < 0) break;
      const key = stringValue(body.subarray(i, end + 1));
      if (key === null) break;
      i = skipSpace(body, end + 1);
      if (body[i] !== COLON) break;
      i = skipSpace(body, i + 1);
      end = endOfValue(body, i, strings);
      if (end < 0) break;
      const value = body.subarray(i, end);
      switch (key) {
        case "model": { const v = stringValue(value); a.model = v ?? ""; have = v !== null; break; }
        case "max_tokens": case "max_completion_tokens": case "max_output_tokens":
          a.maxTokens = Math.max(a.maxTokens, tokenLimit(value)); break;
        case "service_tier": { const v = stringValue(value); if (v !== null) a.tier = v; break; }
        case "speed": if (stringValue(value) === "fast") a.tier = "fast"; break;
      }
      i = skipSpace(body, end);
      if (body[i] !== COMMA) break;
      i++;
    }
  }
  a.metered = have && a.model !== "";
  return a;
}

export const meters = (profile: string) => profile === "openai" || profile === "anthropic";

export function isFree(profile: string, path: string): boolean {
  if (path.endsWith("/")) path = path.slice(0, -1);
  if (profile === "openai") return path.endsWith("/input_tokens") || path.endsWith("/moderations");
  return profile === "anthropic" && path.endsWith("/count_tokens");
}

// ---- What a response reports.

class RawNumber { src: string; constructor(src: string) { this.src = src; } }
const keepCost = function (this: unknown, key: string, value: unknown, ctx?: { source: string }) {
  return key === "cost" && typeof value === "number" && ctx ? new RawNumber(ctx.source) : value;
};

/** Dollars, as text, to microdollars rounded up, exactly. */
function costMicro(src: string): bigint | null {
  if (src.length > 64) return null;
  const f = Number(src);
  if (!(f >= 0) || f > 1e9) return null;
  if (f === 0) return 0n;
  const m = /^([0-9]+)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]+))?$/.exec(src);
  if (!m) return null;
  const digits = BigInt(m[1] + (m[2] ?? ""));
  const exp = Number(m[3] ?? 0) - (m[2]?.length ?? 0) + 6;
  if (exp >= 0) return digits * 10n ** BigInt(exp);
  const div = 10n ** BigInt(-exp);
  return (digits + div - 1n) / div;
}

const COUNTS = ["prompt_tokens", "completion_tokens", "input_tokens", "output_tokens", "prompt_cache_hit_tokens",
  "cache_read_input_tokens", "cache_creation_input_tokens", "cost_in_usd_ticks"];
const NESTED: Record<string, string[]> = {
  prompt_tokens_details: ["cached_tokens", "audio_tokens"], input_tokens_details: ["cached_tokens", "audio_tokens"],
  completion_tokens_details: ["audio_tokens"], output_tokens_details: ["audio_tokens"],
  cache_creation: ["ephemeral_5m_input_tokens", "ephemeral_1h_input_tokens"], server_tool_use: ["web_search_requests"],
};

/** What a response has said. A later event's fields replace an earlier one's, and one it leaves out stays. */
class Reported {
  model = ""; tier = "";
  counts = new Map<string, number>();
  usageTier = ""; speed = ""; cost: bigint | null = null;
  tools = [0, 0, 0];

  setString(field: "model" | "tier", raw: Buffer) {
    if (raw[0] !== QUOTE) return;
    const v = stringValue(raw);
    if (v) this[field] = v;
  }
  private count(name: string, v: unknown) {
    if (typeof v === "number" && v >= 0 && v <= MAX_COUNT) this.counts.set(name, Math.ceil(v));
  }
  setUsage(raw: Buffer) {
    if (raw[0] !== LBRACE) return;
    let o: any;
    try { o = JSON.parse(raw.toString(), keepCost as any); } catch { return; }
    for (const k of COUNTS) this.count(k, o[k]);
    for (const k in NESTED) {
      const d = o[k];
      if (d === null || typeof d !== "object" || Array.isArray(d)) continue;
      for (const f of NESTED[k]) this.count(k + "." + f, d[f]);
      if (k === "prompt_tokens_details" || k === "input_tokens_details") this.count(k + ".cached.audio_tokens", d.cached_tokens_details?.audio_tokens);
    }
    if (typeof o.service_tier === "string") this.usageTier = o.service_tier;
    if (typeof o.speed === "string") this.speed = o.speed;
    if (o.cost instanceof RawNumber) { const c = costMicro(o.cost.src); if (c !== null) this.cost = c; }
  }
  setTool(raw: Buffer) {
    switch (raw.toString("latin1")) {
      case '"web_search_call"': this.tools[0]++; break;
      case '"file_search_call"': this.tools[1]++; break;
      case '"code_interpreter_call"': this.tools[2]++; break;
    }
  }

  private n(...names: string[]): number { // the first that was reported
    for (const k of names) { const v = this.counts.get(k); if (v !== undefined) return v; }
    return 0;
  }
  usage(profile: string): Usage {
    const c = this.counts;
    const u: Usage = {
      seen: c.size > 0 || this.usageTier !== "" || this.speed !== "" || this.cost !== null,
      model: this.model, tier: this.tier || this.usageTier,
      input: 0, output: 0, cached: 0, cacheWrite: 0, cacheWrite1h: 0, audioIn: 0, audioOut: 0, audioCached: 0,
      tools: [], reported: false, reportedMicro: 0n,
    };
    const ticks = c.get("cost_in_usd_ticks");
    if (ticks !== undefined) { u.reported = true; u.reportedMicro = (BigInt(ticks) + 9999n) / 10000n; }
    else if (this.cost !== null) { u.reported = true; u.reportedMicro = this.cost; }
    ["web_search", "file_search", "code_interpreter"].forEach((name, i) => { if (this.tools[i] > 0) u.tools.push({ name, calls: this.tools[i] }); });
    if (profile === "anthropic") {
      u.input = this.n("input_tokens"); u.output = this.n("output_tokens"); u.cached = this.n("cache_read_input_tokens");
      u.cacheWrite1h = this.n("cache_creation.ephemeral_1h_input_tokens");
      u.cacheWrite = Math.max(this.n("cache_creation.ephemeral_5m_input_tokens"), this.n("cache_creation_input_tokens") - u.cacheWrite1h);
      const web = this.n("server_tool_use.web_search_requests");
      if (web > 0) u.tools.push({ name: "web_search", calls: web });
      if (this.speed === "fast") u.tier = "fast";
      return u;
    }
    const din = c.has("prompt_tokens_details.cached_tokens") || c.has("prompt_tokens_details.audio_tokens") ? "prompt_tokens_details" : "input_tokens_details";
    u.audioCached = this.n(din + ".cached.audio_tokens");
    u.cached = Math.max(this.n(din + ".cached_tokens", "prompt_cache_hit_tokens") - u.audioCached, 0);
    u.audioIn = Math.max(this.n(din + ".audio_tokens") - u.audioCached, 0);
    u.input = Math.max(this.n("prompt_tokens", "input_tokens") - u.cached - u.audioCached - u.audioIn, 0);
    u.audioOut = this.n("completion_tokens_details.audio_tokens", "output_tokens_details.audio_tokens");
    u.output = Math.max(this.n("completion_tokens", "output_tokens") - u.audioOut, 0);
    return u;
  }
}

const enum_ = { Document: 0, Ignore: 1, KeyOrEnd: 2, Key: 3, Colon: 4, ValueHead: 5, Value: 6, Item: 7 } as const;
const F = { Document: 0, Record: 1, Output: 2, Item: 3 } as const;
const W = { Nothing: 0, Model: 1, Tier: 2, Usage: 3, ItemType: 4 } as const;
const MAX_KEY = 16, MAX_FIELD = 64 << 10;

/** Picks a response's own fields out of JSON as it goes by. A port of Go's fieldScanner. */
class FieldScanner {
  state: number = enum_.Document;
  stack: number[] = [];
  key = ""; keyLong = false; keyEsc = false;
  want: number = W.Nothing;
  nest = 0; inString = false; escaped = false;
  capture: Buffer[] = []; captured = 0; tooLong = false;

  reset() { this.state = enum_.Document; this.stack.length = 0; }
  private push(f: number) { this.stack.push(f); this.resume(); }
  private pop() { this.stack.pop(); this.resume(); }
  private resume() {
    const n = this.stack.length;
    this.state = n === 0 ? enum_.Document : this.stack[n - 1] === F.Output ? enum_.Item : enum_.KeyOrEnd;
  }
  private begin() {
    this.state = enum_.Value; this.nest = 0; this.inString = false; this.escaped = false; this.tooLong = false;
    this.capture = []; this.captured = 0;
  }

  feed(p: Buffer, got: Reported) {
    for (let i = 0; i < p.length;) {
      const b = p[i];
      switch (this.state) {
        case enum_.Ignore: return;
        case enum_.Document:
          if (b === LBRACE) this.push(F.Document); else if (!isSpace(b)) this.state = enum_.Ignore;
          i++; break;
        case enum_.KeyOrEnd:
          if (b === QUOTE) { this.state = enum_.Key; this.key = ""; this.keyLong = false; this.keyEsc = false; }
          else if (b === RBRACE) this.pop();
          else if (!isSpace(b) && b !== COMMA) this.state = enum_.Ignore;
          i++; break;
        case enum_.Key:
          i++;
          if (this.keyEsc) this.keyEsc = false;
          else if (b === BACKSLASH) { this.keyEsc = true; this.keyLong = true; }
          else if (b === QUOTE) this.state = enum_.Colon;
          else if (this.key.length < MAX_KEY) this.key += String.fromCharCode(b);
          else this.keyLong = true;
          break;
        case enum_.Colon:
          if (b === COLON) this.state = enum_.ValueHead; else if (!isSpace(b)) this.state = enum_.Ignore;
          i++; break;
        case enum_.ValueHead:
          if (isSpace(b)) { i++; break; }
          if (this.enter(b, got)) { i++; break; }
          this.begin(); break;
        case enum_.Item:
          if (isSpace(b) || b === COMMA) i++;
          else if (b === RBRACK) { this.pop(); i++; }
          else if (b === LBRACE) { this.push(F.Item); i++; }
          else { this.want = W.Nothing; this.begin(); }
          break;
        default: i = this.value(p, i, got);
      }
    }
  }

  private enter(b: number, got: Reported): boolean {
    this.want = W.Nothing;
    if (this.keyLong) return false;
    const key = this.key, frame = this.stack[this.stack.length - 1];
    if (frame === F.Item) { if (key === "type") this.want = W.ItemType; return false; }
    if (frame === F.Document && (key === "response" || key === "message") && b === LBRACE) { this.push(F.Record); return true; }
    if (key === "model") this.want = W.Model;
    else if (key === "service_tier") this.want = W.Tier;
    else if (key === "usage") this.want = W.Usage;
    else if (key === "output" && b === LBRACK) { got.tools = [0, 0, 0]; this.push(F.Output); return true; }
    return false;
  }

  /** Reads a value from p[i], and returns where it stopped. It searches strings natively and looks at the rest a byte at a time. */
  private value(p: Buffer, start: number, got: Reported): number {
    let i = start;
    let slash = -2;
    for (; i < p.length; i++) {
      if (this.inString) {
        if (this.escaped) { this.escaped = false; continue; }
        const q = p.indexOf(QUOTE, i);
        if (slash !== -1 && slash < i) slash = p.indexOf(BACKSLASH, i);
        if (slash >= 0 && (q < 0 || slash < q)) { i = slash; this.escaped = true; continue; }
        if (q < 0) { i = p.length; break; }
        i = q;
        this.inString = false;
        if (this.nest === 0) { this.keep(p, start, i + 1); this.finish(got); return i + 1; }
        continue;
      }
      switch (p[i]) {
        case QUOTE: this.inString = true; break;
        case LBRACE: case LBRACK: this.nest++; break;
        case RBRACE: case RBRACK:
          if (this.nest === 0) { this.keep(p, start, i); this.finish(got); return i; }
          if (--this.nest === 0) { this.keep(p, start, i + 1); this.finish(got); return i + 1; }
          break;
        case COMMA: case 32: case 9: case CR: case LF:
          if (this.nest === 0) { this.keep(p, start, i); this.finish(got); return i; }
      }
    }
    this.keep(p, start, p.length);
    return p.length;
  }

  private keep(p: Buffer, from: number, to: number) {
    if (this.want === W.Nothing || this.tooLong || to <= from) return;
    this.captured += to - from;
    if (this.captured > MAX_FIELD) { this.tooLong = true; this.capture = []; return; }
    this.capture.push(Buffer.from(p.subarray(from, to))); // a copy: the chunk's memory is not kept
  }
  private finish(got: Reported) {
    this.resume();
    if (this.want === W.Nothing || this.tooLong) return;
    const raw = this.capture.length === 1 ? this.capture[0] : Buffer.concat(this.capture);
    this.capture = [];
    if (this.want === W.Model) got.setString("model", raw);
    else if (this.want === W.Tier) got.setString("tier", raw);
    else if (this.want === W.Usage) got.setUsage(raw);
    else got.setTool(raw);
  }
}

const NL = Buffer.from("\n");
const S = { LineStart: 0, Field: 1, DataHead: 2, Data: 3, Skip: 4 } as const;

/** Finds the JSON in a server-sent event stream. A port of Go's sseLines. */
class SSELines {
  state: number = S.LineStart; fieldLen = 0; afterCR = false;
  private endLine(b: number) { this.state = S.LineStart; this.afterCR = b === CR; }
  feed(p: Buffer, s: FieldScanner, got: Reported) {
    let cr = -2;
    for (let i = 0; i < p.length;) {
      const b = p[i];
      switch (this.state) {
        case S.LineStart:
          if (this.afterCR) { this.afterCR = false; if (b === LF) { i++; continue; } }
          if (b === LF || b === CR) { s.reset(); this.afterCR = b === CR; i++; continue; }
          this.state = S.Field; this.fieldLen = 0; break;
        case S.Field:
          i++;
          if (b === LF || b === CR) this.endLine(b);
          else if (b === COLON && this.fieldLen === 4) this.state = S.DataHead;
          else if (b === COLON) this.state = S.Skip;
          else if (this.fieldLen < 4 && b === "data".charCodeAt(this.fieldLen)) this.fieldLen++;
          else this.state = S.Skip;
          break;
        case S.DataHead: if (b === 32) i++; this.state = S.Data; break;
        default: {
          let end = p.indexOf(LF, i);
          if (cr !== -1 && cr < i) cr = p.indexOf(CR, i);
          if (cr >= 0 && (end < 0 || cr < end)) end = cr;
          const to = end < 0 ? p.length : end;
          if (this.state === S.Data) s.feed(p.subarray(i, to), got);
          i = to;
          if (end >= 0) { if (this.state === S.Data) s.feed(NL, got); this.endLine(p[i]); i++; }
        }
      }
    }
  }
}

export class UsageReader {
  private profile: string; private stream: boolean;
  private scanner = new FieldScanner(); private lines = new SSELines(); private got = new Reported();
  constructor(profile: string, stream: boolean) { this.profile = profile; this.stream = stream; }
  feed(p: Buffer) { if (this.stream) this.lines.feed(p, this.scanner, this.got); else this.scanner.feed(p, this.got); }
  usage(): Usage { return this.got.usage(this.profile); }
}

export function usageReader(profile: string, headers: Record<string, string | string[] | undefined>): UsageReader | null {
  if (!meters(profile)) return null;
  const enc = headers["content-encoding"];
  if (enc && String(enc).toLowerCase() !== "identity") return null;
  const media = String(headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
  if (media === "text/event-stream") return new UsageReader(profile, true);
  return media === "application/json" || media.endsWith("+json") ? new UsageReader(profile, false) : null;
}
