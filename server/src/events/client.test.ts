import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { bytes, golden, type Text } from "../../testing/golden.ts";
import { clientOf, isClient } from "./client.ts";

const recorded = golden<{ clients: { name: string; user_agent: Text; want: string; is_client: boolean }[]; is_client: { text: Text; want: boolean }[] }>("clients");
const header = (t: Text) => bytes(t).toString("latin1"); // as Node gives one

test("User-Agents are reduced to the clients Go recorded", () => {
  assert.ok(recorded.clients.length > 0);
  for (const { name, user_agent, want, is_client } of recorded.clients) {
    const got = clientOf(header(user_agent));
    assert.equal(got, want, name);
    assert.equal(isClient(got), is_client, `${name}: ${got}`);
  }
});

test("a text is a client when Go recorded that it is", () => {
  assert.ok(recorded.is_client.length > 0);
  for (const { text, want } of recorded.is_client) assert.equal(isClient(header(text)), want, header(text));
});

test("whatever it is given, a client is a product and a major version and nothing else, and never a key", () => {
  const parts = ["", " ", "\t", "curl", "/", "8", ".5", "OpenAI/Python 3.71.0", "kmn_", "KMN_", "ek_", "a", "a1", "-", "_", "@", ":", "\x00", "\xff", "(", "x".repeat(30), "9".repeat(5), " ".repeat(200), "sk-ant-api03-", "Abcdefghijklmnop 1"];
  let seed = 1;
  const next = (n: number) => (seed = (seed * 48271) % 0x7fffffff) % n;
  for (let i = 0; i < 20_000; i++) {
    const userAgent = Array.from({ length: next(8) }, () => parts[next(parts.length)]).join("");
    const got = clientOf(userAgent);
    const what = `${JSON.stringify(userAgent)} gives ${got}`;
    assert.match(got, /^(none|unknown|[a-z][a-z0-9_-]*(\/[0-9]{1,4})?)$/, what);
    assert.ok(got.length <= 32 && !got.includes("kmn_"), what);
    if (got === "none" || got === "unknown") continue;
    assert.ok(isClient(got), `${what}, which isn't itself a client`);
    assert.ok((got.split("/")[0].match(/[0-9]+/g) ?? []).join("").length <= 3, what);
  }
});

test("a header of any length costs the same", { timeout: 5000 }, () => {
  for (const repeated of ["a", " ", "a-", "/", "a/1 ", "9"]) {
    const userAgent = repeated.repeat(1 << 20);
    for (let i = 0; i < 20_000; i++) clientOf(userAgent);
  }
});

// The recorded User-Agents of the SDKs are those the pinned versions send. A bump of a pin fails here until the case in
// golden/ and this are brought up to date, so that they can't drift from what the end-to-end tests run.
test("the pinned SDKs are the ones whose User-Agents were recorded", () => {
  const sdk = new URL("../../../e2e/testdata/sdk/", import.meta.url);
  const python = fs.readFileSync(new URL("python/requirements.txt", sdk), "utf8");
  const { dependencies } = JSON.parse(fs.readFileSync(new URL("node/package.json", sdk), "utf8")) as { dependencies: Record<string, string> };
  const pinned = (name: string) => new RegExp(`^${name}==([0-9.]+)`, "m").exec(python)?.[1];
  const sent = [`OpenAI/Python ${pinned("openai")}`, `Anthropic/Python ${pinned("anthropic")}`, `OpenAI/JS ${dependencies["openai"]}`, `Anthropic/JS ${dependencies["@anthropic-ai/sdk"]}`];
  const cases = new Set(recorded.clients.map(({ user_agent }) => header(user_agent)));
  assert.deepEqual(sent.filter((userAgent) => !cases.has(userAgent)), []);
});
