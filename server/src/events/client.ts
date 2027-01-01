// The client an event records: the one thing kept of a request's User-Agent (SPEC §9).

const maxLength = 32;

// How much of a User-Agent is looked at, so that it costs the same however long an app's header is.
const windowLength = 256;

// How long a product name with a digit has to be to be taken for a credential. No product in use is named in twenty
// characters with a digit in them, and a random token almost always has both.
const secretLength = 20;

// The digits of a product name of any length. A product names itself in words, with a digit or a short number at most
// (urllib3, aws-sdk-go-v2, k6). A host label (ip-10-0-3-7, node-0042) or a short token (a1b2c3) has several runs of
// digits, or a long one.
const maxDigitRuns = 1;
const maxDigits = 3;

// A longer major version is a date or a build number.
const maxMajorDigits = 4;

// Reduces a User-Agent to its first product and that product's major version, in lower case: openai-python/3, curl/8 or
// python-requests/2. The text has a character for each byte, as Node gives a header.
//
// What survives is only a name of letters, digits, "_" and "-" that starts with a letter, and a major version of one to four
// digits. The rest is dropped: the minor version, the build, a comment, every product after the first. A first word that
// isn't a clean product name isn't cut down to one: an address, a host name, an email, a URL, a key or a token is no
// product, so the client is "unknown". So it is for a first word that fills the whole window read. No User-Agent at all is
// "none".
//
// An SDK that names itself "Vendor/Language 1.2.3", as the official OpenAI and Anthropic SDKs do, is read as
// vendor-language/1.
export function clientOf(userAgent: string): string {
  const cut = userAgent.length > windowLength;
  const text = userAgent.slice(0, windowLength).replace(/^[ \t]+/, "");
  if (text === "" && !cut) return "none";
  const name = /^[A-Za-z][A-Za-z0-9_-]*/.exec(text)?.[0];
  if (name === undefined) return "unknown";
  const after = text.slice(name.length);
  // A word that goes on past the window can't be told from the start of an email or a host name.
  if (after === "" ? cut : !/^[ \t/(;,]/.test(after)) return "unknown";
  if (/kmn_/i.test(name)) return "unknown";
  const runs = name.match(/[0-9]+/g) ?? [];
  if (runs.length > maxDigitRuns || runs.join("").length > maxDigits) return "unknown";

  const version = /^\/(?:([A-Za-z]{1,16}) )?([0-9]+)/.exec(after);
  let [word = "", major = ""] = version?.slice(1) ?? [];
  if (major.length > maxMajorDigits) major = "";
  // A version that ends with the window may be the start of a longer number.
  else if (cut && version?.[0] === after) [word, major] = ["", ""];

  const product = word === "" ? name : `${name}-${word}`;
  // The name as it is recorded is what is judged, so that a recorded client is one again.
  if (runs.length > 0 && product.length >= secretLength) return "unknown";
  const suffix = major === "" ? "" : `/${major}`;
  return product.slice(0, maxLength - suffix.length).toLowerCase() + suffix;
}

// Whether a text is a client that clientOf records for some User-Agent, other than "none" and "unknown".
export const isClient = (text: string) => text !== "" && text !== "none" && text !== "unknown" && clientOf(text) === text;
