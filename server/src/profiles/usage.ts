// What a response reports it used, read as it passes through. A reader holds no more of a response than the few small
// fields it wants, however long the response is and however it is split into chunks.
import { decodeUTF8, Finder, foldName, isSpace, readJSON, unquote, type Value } from "../token/json.ts";
import { maxCount } from "./request.ts";

// What a response reports about itself. Token counts are disjoint: an input token that was cached or audio is counted
// there and not in inputTokens, whichever way the provider counts it, so that nothing is priced twice.
export type Usage = {
  seen: boolean; // the response reported usage; model and serviceTier can be set without it
  model: string; // the model the response names
  serviceTier: string; // the tier it reports having run at
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  cacheWrite1hTokens: number;
  audioInputTokens: number;
  audioOutputTokens: number;
  audioCachedTokens: number;
  tools: ToolCalls[]; // the server-tool calls in the response
  reportedMicro: bigint | undefined; // the cost the provider reported, in microdollars rounded up; it can be 0
};

// The calls of one server tool, named as the price table names its fee.
export type ToolCalls = { name: string; calls: number };

const toolNames = ["web_search", "file_search", "code_interpreter"];
const toolItems = ['"web_search_call"', '"file_search_call"', '"code_interpreter_call"'];

// The usage objects of every provider on the metered profiles. A field not named here is not read.
type Kinds = { [name: string]: "count" | "text" | "cost" | Kinds };
const inputDetails: Kinds = { cached_tokens: "count", audio_tokens: "count", cached_tokens_details: { audio_tokens: "count" } };
const wireUsage: Kinds = {
  prompt_tokens: "count",
  completion_tokens: "count",
  input_tokens: "count",
  output_tokens: "count",
  prompt_tokens_details: inputDetails,
  input_tokens_details: inputDetails,
  completion_tokens_details: { audio_tokens: "count" },
  output_tokens_details: { audio_tokens: "count" },
  prompt_cache_hit_tokens: "count", // DeepSeek
  // Anthropic
  cache_read_input_tokens: "count",
  cache_creation_input_tokens: "count",
  cache_creation: { ephemeral_5m_input_tokens: "count", ephemeral_1h_input_tokens: "count" },
  server_tool_use: { web_search_requests: "count" },
  service_tier: "text",
  speed: "text",
  cost: "cost", // OpenRouter: dollars
  cost_in_usd_ticks: "count", // xAI: 10^10 to the dollar
};

// What a response has said, as it said it. A later event's fields replace an earlier one's, and a field it leaves out
// stays: an Anthropic stream gives its input counts at the start, and its output counts at the end.
class Reported {
  readonly model = new WireString();
  readonly tier = new WireString();
  tools = [0, 0, 0];
  readonly #counts = new Map<string, number>();
  readonly #texts = new Map<string, string>();
  #cost: string | undefined; // as it was written

  setUsage(raw: Buffer): void {
    if (raw[0] !== 0x7b) return;
    let usage;
    try {
      usage = readJSON(decodeUTF8(raw)).value;
    } catch {
      return; // bad syntax says nothing
    }
    this.#merge(usage, wireUsage, "");
  }

  // A value that isn't usable counts as absent, so that a provider's odd field costs that field and not the usage.
  #merge(value: Value, kinds: Kinds, under: string): void {
    if (value.type !== "object") return;
    for (const [written, member] of value.members) {
      const name = Object.hasOwn(kinds, written) ? written : foldName(written);
      if (!Object.hasOwn(kinds, name)) continue;
      const kind = kinds[name];
      if (typeof kind === "object") this.#merge(member, kind, `${under}${name}.`);
      else if (kind === "text") {
        if (member.type === "string") this.#texts.set(name, member.text);
      } else if (member.type === "number") {
        const n = Number(member.text);
        if (kind === "cost") {
          if (member.text.length <= 64 && n >= 0 && n <= 1e9) this.#cost = member.text;
        } else if (n >= 0 && n <= maxCount) this.#counts.set(under + name, Math.ceil(n));
      }
    }
  }

  setTool(raw: Buffer): void {
    const i = toolItems.indexOf(raw.toString("latin1"));
    if (i >= 0) this.tools[i]++;
  }

  // The first of these counts that was reported.
  #count(...names: string[]): number {
    for (const name of names) {
      const n = this.#counts.get(name);
      if (n !== undefined) return n;
    }
    return 0;
  }

  // What both profiles read alike.
  #common(): Usage {
    const tier = this.#texts.get("service_tier") ?? "";
    const ticks = this.#counts.get("cost_in_usd_ticks");
    return {
      seen: this.#counts.size > 0 || tier !== "" || Boolean(this.#texts.get("speed")) || this.#cost !== undefined,
      model: this.model.value,
      serviceTier: this.tier.value || tier,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      cacheWriteTokens: 0,
      cacheWrite1hTokens: 0,
      audioInputTokens: 0,
      audioOutputTokens: 0,
      audioCachedTokens: 0,
      tools: toolNames.map((name, i) => ({ name, calls: this.tools[i] })).filter(({ calls }) => calls > 0),
      reportedMicro: ticks !== undefined ? (BigInt(ticks) + 9_999n) / 10_000n : this.#cost === undefined ? undefined : microdollars(this.#cost),
    };
  }

  // Makes the counts disjoint. prompt_tokens (or the Responses API's input_tokens) includes cached and audio tokens, and
  // completion_tokens includes audio.
  openai(): Usage {
    const u = this.#common();
    const details = this.#counts.has("prompt_tokens_details.cached_tokens") || this.#counts.has("prompt_tokens_details.audio_tokens") ? "prompt_tokens_details" : "input_tokens_details";
    u.audioCachedTokens = this.#count(`${details}.cached_tokens_details.audio_tokens`);
    u.cachedTokens = Math.max(this.#count(`${details}.cached_tokens`, "prompt_cache_hit_tokens") - u.audioCachedTokens, 0);
    u.audioInputTokens = Math.max(this.#count(`${details}.audio_tokens`) - u.audioCachedTokens, 0);
    u.inputTokens = Math.max(this.#count("prompt_tokens", "input_tokens") - u.cachedTokens - u.audioCachedTokens - u.audioInputTokens, 0);
    u.audioOutputTokens = this.#count("completion_tokens_details.audio_tokens", "output_tokens_details.audio_tokens");
    u.outputTokens = Math.max(this.#count("completion_tokens", "output_tokens") - u.audioOutputTokens, 0);
    return u;
  }

  // Anthropic's counts are disjoint already, and cache_creation_input_tokens is the two lifetimes together.
  anthropic(): Usage {
    const u = this.#common();
    u.inputTokens = this.#count("input_tokens");
    u.outputTokens = this.#count("output_tokens");
    u.cachedTokens = this.#count("cache_read_input_tokens");
    u.cacheWrite1hTokens = this.#count("cache_creation.ephemeral_1h_input_tokens");
    u.cacheWriteTokens = Math.max(this.#count("cache_creation.ephemeral_5m_input_tokens"), this.#count("cache_creation_input_tokens") - u.cacheWrite1hTokens);
    const searches = this.#count("server_tool_use.web_search_requests");
    if (searches > 0) u.tools.push({ name: "web_search", calls: searches });
    // Fast mode is a price of its own, reported apart from the service tier.
    if (this.#texts.get("speed") === "fast") u.serviceTier = "fast";
    return u;
  }
}

// A string field. A chunk of a stream usually repeats the last value, which then costs next to nothing to read.
class WireString {
  value = "";
  #raw = Buffer.alloc(0);

  set(raw: Buffer): void {
    if (raw.equals(this.#raw)) return;
    this.#raw = Buffer.from(raw);
    if (raw[0] === 0x22) this.value = unquote(decodeUTF8(raw)) || this.value;
  }
}

// A cost written in dollars, in microdollars rounded up. It is read exactly, because the float nearest to $0.0038 is a
// hair over it, and rounding up would charge another microdollar. The cost is in range, which bounds its exponent.
function microdollars(dollars: string): bigint {
  if (Number(dollars) === 0) return 0n;
  const [, whole, fraction = "", exponent = "0"] = /^([0-9]+)(?:\.([0-9]+))?(?:e([+-]?[0-9]+))?$/i.exec(dollars)!;
  const digits = BigInt(whole + fraction);
  const power = Number(exponent) - fraction.length + 6;
  if (power >= 0) return digits * 10n ** BigInt(power);
  const divisor = 10n ** BigInt(-power);
  return (digits + divisor - 1n) / divisor;
}

// One piece of a response, with what has been found in it.
class Chunk {
  readonly bytes: Buffer;
  readonly quotes: Finder;
  readonly escapes: Finder;
  readonly returns: Finder;
  readonly feeds: Finder;

  constructor(bytes: Buffer) {
    this.bytes = bytes;
    this.quotes = new Finder(bytes, 0x22);
    this.escapes = new Finder(bytes, 0x5c);
    this.returns = new Finder(bytes, 0x0d);
    this.feeds = new Finder(bytes, 0x0a);
  }
}

// Where a FieldScanner is. Constants, as an enum isn't erasable syntax.
const inDocument = 0; // waiting for a document to begin
const ignoring = 1; // not a document it can read: nothing more until a reset
const inObject = 2;
const inName = 3;
const afterName = 4;
const beforeValue = 5; // after the colon
const inValue = 6; // in a value it isn't looking inside
const inOutput = 7; // in the output array

// What it is inside of.
const document = 0; // the top object: a record, which may hold another
const record = 1; // the object under "response" or "message"
const output = 2; // the array under "output"
const item = 3; // an object in it

// What the value being read is for.
const nothing = 0;
const forModel = 1;
const forTier = 2;
const forUsage = 3;
const forItemType = 4;

const maxName = 16; // long enough for every name wanted
const maxField = 64 << 10; // the most of one wanted value that is held; a usage object is small

// Picks a response's own fields out of JSON as it goes by, in any size of chunk. It keeps only the values it wants, and
// skips everything else without holding it: a Responses API stream's last event holds the whole response, and an
// embeddings response can run to many megabytes.
//
// It knows only the shapes it reads, with the depth of each. A response's fields are at the top of the document, or one
// level down in the "response" or "message" object of a stream's event. So what a model writes (in a string), or what
// an API nests elsewhere, is never taken for them.
//
// JSON it doesn't expect can only cost it the fields: nothing here fails.
class FieldScanner {
  #state = inDocument;
  readonly #inside: number[] = []; // at most a document, a record, an output and an item

  #name = Buffer.alloc(maxName);
  #nameLength = 0; // over maxName when it can't be one of those wanted

  // The value being read.
  #want = nothing;
  #nested = 0;
  #inString = false;
  #escaped = false; // the last byte was a backslash, in a name or a value
  #held = Buffer.alloc(0); // what came of it in earlier chunks
  #heldLength = 0; // over maxField when it is too long

  // Readies it for the next document.
  reset(): void {
    this.#state = inDocument;
    this.#inside.length = 0;
  }

  // Reads the chunk's bytes from one place to another.
  feed(chunk: Chunk, from: number, to: number, got: Reported): void {
    const { bytes } = chunk;
    for (let i = from; i < to; ) {
      const b = bytes[i];
      switch (this.#state) {
        case ignoring:
          return;
        case inDocument:
          if (b === 0x7b) this.#enter(document);
          else if (!isSpace(b)) this.#state = ignoring;
          i++;
          break;
        case inObject:
          if (b === 0x22) {
            this.#state = inName;
            this.#nameLength = 0;
            this.#escaped = false;
          } else if (b === 0x7d) this.#leave();
          else if (!isSpace(b) && b !== 0x2c) this.#state = ignoring;
          i++;
          break;
        case inName:
          if (this.#escaped) this.#escaped = false;
          else if (b === 0x5c) {
            // A name written with an escape isn't one that is wanted: no provider does it.
            this.#escaped = true;
            this.#nameLength = maxName + 1;
          } else if (b === 0x22) this.#state = afterName;
          else if (this.#nameLength < maxName) this.#name[this.#nameLength++] = b;
          else this.#nameLength = maxName + 1;
          i++;
          break;
        case afterName:
          if (b === 0x3a) this.#state = beforeValue;
          else if (!isSpace(b)) this.#state = ignoring;
          i++;
          break;
        case beforeValue:
          if (isSpace(b) || this.#open(b, got)) i++;
          else this.#begin();
          break;
        case inOutput:
          if (b === 0x5d) this.#leave();
          else if (b === 0x7b) this.#enter(item);
          else if (!isSpace(b) && b !== 0x2c) {
            this.#want = nothing;
            this.#begin();
            break;
          }
          i++;
          break;
        default:
          i = this.#value(chunk, i, to, got);
      }
    }
  }

  #enter(what: number): void {
    this.#inside.push(what);
    this.#resume();
  }

  #leave(): void {
    this.#inside.pop();
    this.#resume();
  }

  // Continues in what it is inside of.
  #resume(): void {
    const inside = this.#inside.at(-1);
    this.#state = inside === undefined ? inDocument : inside === output ? inOutput : inObject;
  }

  #begin(): void {
    this.#state = inValue;
    this.#nested = 0;
    this.#inString = false;
    this.#escaped = false;
    this.#heldLength = 0;
  }

  // Goes into the value of the name just read, if it's one to look inside, and otherwise says what's wanted from it.
  #open(first: number, got: Reported): boolean {
    this.#want = nothing;
    const inside = this.#inside.at(-1);
    if (inside === item) {
      if (this.#named("type")) this.#want = forItemType;
    } else if (this.#named("model")) this.#want = forModel;
    else if (this.#named("usage")) this.#want = forUsage;
    else if (this.#named("service_tier")) this.#want = forTier;
    else if (first === 0x5b && this.#named("output")) {
      got.tools = [0, 0, 0]; // the last list is the whole list
      this.#enter(output);
      return true;
    } else if (first === 0x7b && inside === document && (this.#named("response") || this.#named("message"))) {
      this.#enter(record);
      return true;
    }
    return false;
  }

  #named(name: string): boolean {
    if (this.#nameLength !== name.length) return false;
    for (let i = 0; i < name.length; i++) if (this.#name[i] !== name.charCodeAt(i)) return false;
    return true;
  }

  // Reads a value, up to its end, and returns where it stopped. Most of a response is a string nobody wants, so strings
  // are searched for their end natively, and only the rest is looked at a byte at a time.
  #value(chunk: Chunk, start: number, to: number, got: Reported): number {
    const { bytes, quotes, escapes } = chunk;
    for (let i = start; i < to; i++) {
      if (this.#inString) {
        if (this.#escaped) {
          this.#escaped = false;
          continue;
        }
        i = Math.min(quotes.next(i), escapes.next(i));
        if (i >= to) break;
        if (bytes[i] === 0x5c) this.#escaped = true;
        else {
          this.#inString = false;
          if (this.#nested === 0) return this.#finish(bytes, start, i + 1, got);
        }
        continue;
      }
      switch (bytes[i]) {
        case 0x22:
          this.#inString = true;
          break;
        case 0x7b:
        case 0x5b:
          this.#nested++;
          break;
        case 0x7d:
        case 0x5d:
          if (this.#nested === 0) return this.#finish(bytes, start, i, got); // the end of a number or a word, and of what holds it
          if (--this.#nested === 0) return this.#finish(bytes, start, i + 1, got);
          break;
        case 0x2c:
        case 0x20:
        case 0x09:
        case 0x0d:
        case 0x0a:
          if (this.#nested === 0) return this.#finish(bytes, start, i, got);
      }
    }
    if (this.#want !== nothing) this.#hold(bytes, start, to);
    return to;
  }

  // Copies part of a value that goes on in the next chunk.
  #hold(bytes: Buffer, from: number, to: number): void {
    const length = this.#heldLength + to - from;
    if (length <= maxField) {
      if (length > this.#held.length) {
        const larger = Buffer.alloc(Math.min(maxField, Math.max(256, 2 * length)));
        this.#held.copy(larger, 0, 0, this.#heldLength);
        this.#held = larger;
      }
      bytes.copy(this.#held, this.#heldLength, from, to);
    }
    this.#heldLength = Math.min(length, maxField + 1);
  }

  // Hands over a value, whole, and continues after it. What it hands over is good only during the call.
  #finish(bytes: Buffer, from: number, to: number, got: Reported): number {
    this.#resume();
    if (this.#want === nothing) return to;
    let raw = bytes.subarray(from, to);
    if (this.#heldLength > 0) {
      this.#hold(bytes, from, to);
      raw = this.#held.subarray(0, this.#heldLength);
    }
    if (raw.length > maxField || this.#heldLength > maxField) return to;
    if (this.#want === forModel) got.model.set(raw);
    else if (this.#want === forTier) got.tier.set(raw);
    else if (this.#want === forUsage) got.setUsage(raw);
    else got.setTool(raw);
    return to;
  }
}

const newline = new Chunk(Buffer.from("\n"));

const atLineStart = 0;
const inField = 1;
const beforeData = 2; // just after "data:", where one space is ignored
const inData = 3;
const skippingLine = 4;

// Finds the JSON in a server-sent event stream, by the format's rules: lines end in LF, CR or CRLF, a blank line ends an
// event, and an event's data lines are one value. It passes a data line on as it arrives, rather than holding it until
// its end, because one event can hold a whole response.
class EventLines {
  #state = atLineStart;
  #matched = 0; // how much of the field's name has matched "data"
  #afterReturn = false; // the last line ended in CR, so an LF now is part of that

  feed(chunk: Chunk, json: FieldScanner, got: Reported): void {
    const { bytes, returns, feeds } = chunk;
    for (let i = 0; i < bytes.length; ) {
      const b = bytes[i];
      switch (this.#state) {
        case atLineStart:
          if (this.#afterReturn) {
            this.#afterReturn = false;
            if (b === 0x0a) {
              i++;
              break;
            }
          }
          if (b === 0x0a || b === 0x0d) {
            json.reset(); // a blank line ends the event
            this.#afterReturn = b === 0x0d;
            i++;
            break;
          }
          this.#state = inField;
          this.#matched = 0;
          break;
        case inField:
          if (b === 0x0a || b === 0x0d) this.#endLine(b); // a field with no value: nothing wanted has none
          else if (b === 0x3a) this.#state = this.#matched === 4 ? beforeData : skippingLine;
          else if (this.#matched < 4 && b === "data".charCodeAt(this.#matched)) this.#matched++;
          else this.#state = skippingLine;
          i++;
          break;
        case beforeData:
          if (b === 0x20) i++;
          this.#state = inData;
          break;
        default: {
          const end = Math.min(returns.next(i), feeds.next(i));
          if (this.#state === inData) json.feed(chunk, i, end, got);
          i = end;
          if (end === bytes.length) break;
          if (this.#state === inData) json.feed(newline, 0, 1, got); // how data lines are joined
          this.#endLine(bytes[i++]);
        }
      }
    }
  }

  #endLine(b: number): void {
    this.#state = atLineStart;
    this.#afterReturn = b === 0x0d;
  }
}

// Reads usage out of one response as it passes through.
export class UsageReader {
  readonly #profile: "openai" | "anthropic";
  readonly #lines: EventLines | undefined; // for a stream
  readonly #json = new FieldScanner();
  readonly #got = new Reported();

  constructor(profile: "openai" | "anthropic", isStream: boolean) {
    this.#profile = profile;
    this.#lines = isStream ? new EventLines() : undefined;
  }

  // Reads the next piece of the response. It keeps no reference to it.
  feed(bytes: Buffer): void {
    const chunk = new Chunk(bytes);
    if (this.#lines) this.#lines.feed(chunk, this.#json, this.#got);
    else this.#json.feed(chunk, 0, bytes.length, this.#got);
  }

  // What the response has reported so far.
  usage(): Usage {
    return this.#got[this.#profile]();
  }
}
