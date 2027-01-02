// The upstream profiles, OpenAI, Anthropic and generic: how a credential is presented, and how requests and responses
// are read for what they cost.
import type { Auth } from "../registry/spec.ts";
import { ask, askForReservation, askForUsage, asksNothing, type Asked } from "./request.ts";
import { UsageReader } from "./usage.ts";

export type { Asked } from "./request.ts";
export type { ToolCalls, Usage, UsageReader } from "./usage.ts";

// A message's headers as Node has them: by name in lower case.
export type Headers = Record<string, string | string[] | number | undefined>;

// What the gateway needs from one kind of upstream.
export type Profile = {
  // Whether its upstreams are metered: every request has spend, capped or not. Generic is not.
  meters: boolean;
  // Puts a credential on an outbound request's headers, in place of anything there under that name.
  authorize(headers: Headers, auth: Auth, secret: Buffer): void;
  // Readies a request so that its response can be metered: sets headers and returns the body to send, which is the one
  // given if nothing changes. injectUsage is the upstream's setting.
  prepare(headers: Headers, path: string, body: Buffer, injectUsage: boolean): Buffer;
  // What reads usage out of a response with these headers, or undefined when kman can't read it or doesn't meter it.
  usageReader(headers: Headers): UsageReader | undefined;
  // What a request body says about what it will cost. A profile that doesn't meter reads nothing.
  ask(body: Buffer): Readonly<Asked>;
  // Endpoint-aware conservative version of ask() used for spend reservations.
  askForReservation(path: string, body: Buffer): Readonly<Asked>;
  // Whether a route costs nothing and reports no usage, so that a response with none isn't charged as one that ran.
  free(path: string): boolean;
};

const generic: Profile = {
  meters: false,
  authorize,
  prepare: (_headers, _path, body) => body,
  usageReader: () => undefined,
  ask: () => asksNothing,
  askForReservation: () => asksNothing,
  free: () => false,
};

const openai: Profile = {
  meters: true,
  authorize,
  prepare(headers, path, body, injectUsage) {
    askForIdentity(headers);
    // Chat and legacy completions. The Responses API always reports usage, and refuses the option as unknown.
    return injectUsage && endsIn(path, "/completions") ? askForUsage(body) : body;
  },
  usageReader: (headers) => reader("openai", headers),
  ask,
  askForReservation: (path, body) => askForReservation("openai", path, body),
  // Token counting and moderation report no usage, and bill nothing.
  free: (path) => endsIn(path, "/input_tokens") || endsIn(path, "/moderations"),
};

const anthropic: Profile = {
  meters: true,
  authorize,
  prepare(headers, _path, body) {
    askForIdentity(headers); // its streams report usage unasked
    return body;
  },
  usageReader: (headers) => reader("anthropic", headers),
  ask,
  askForReservation: (path, body) => askForReservation("anthropic", path, body),
  free: (path) => endsIn(path, "/count_tokens"),
};

// The profile with this name, which is an upstream's profile and not its name or preset. An unknown name is generic.
export function profileOf(name: string): Profile {
  return name === "openai" ? openai : name === "anthropic" ? anthropic : generic;
}

function authorize(headers: Headers, auth: Auth, secret: Buffer): void {
  if (auth.style === "basic") {
    const pair = auth.basicUsername === "" ? secret : Buffer.concat([Buffer.from(`${auth.basicUsername}:`), secret]);
    try {
      headers["authorization"] = `Basic ${pair.toString("base64")}`;
    } finally {
      if (pair !== secret) pair.fill(0);
    }
    return;
  }
  // The registry holds the template to "Name: value {key}".
  const colon = auth.header.indexOf(":");
  // Node sends one byte for each character, and a function's result, unlike a text, holds no patterns such as "$&".
  const value = auth.header.slice(colon + 1).trim().replace("{key}", () => secret.toString("latin1"));
  headers[auth.header.slice(0, colon).trim().toLowerCase()] = value;
}

// Asks for an uncompressed response, because the reader can't see usage in a compressed one, and an app could ask for
// one for that reason alone. No header would mean any encoding is fine (RFC 9110), so it is stated.
function askForIdentity(headers: Headers): void {
  headers["accept-encoding"] = "identity";
}

function endsIn(path: string, suffix: string): boolean {
  return path.endsWith(suffix) || path.endsWith(`${suffix}/`);
}

// kman asks for no content encoding, so a response that comes encoded anyway goes through unread.
function reader(profile: "openai" | "anthropic", headers: Headers): UsageReader | undefined {
  const encoding = first(headers["content-encoding"]).toLowerCase();
  if (encoding !== "" && encoding !== "identity") return undefined;
  const media = first(headers["content-type"]).split(";", 1)[0].trim().toLowerCase();
  if (media === "text/event-stream") return new UsageReader(profile, true);
  return media === "application/json" || media.endsWith("+json") ? new UsageReader(profile, false) : undefined;
}

const first = (header: Headers[string]) => String((Array.isArray(header) ? header[0] : header) ?? "");
