import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import { test } from "node:test";
import { builtin } from "../pricing/builtin.ts";
import { checkPathRule } from "../policy/paths.ts";
import type { Auth, Preset } from "../registry/spec.ts";
import { presets } from "./presets.ts";
import { profileOf, type Headers } from "./profile.ts";

const header = (template: string): Auth => ({ style: "header", header: template, basicUsername: "" });
const basic = (basicUsername: string): Auth => ({ style: "basic", header: "", basicUsername });

test("every profile presents the credential the way the upstream asks", () => {
  const cases: [Auth, string, string, string][] = [
    [header("Authorization: Bearer {key}"), "sk-real", "authorization", "Bearer sk-real"],
    [header("Authorization: {key}"), "lin-real", "authorization", "lin-real"],
    [header("x-api-key: {key}"), "sk-ant", "x-api-key", "sk-ant"],
    [header("X-Thing: a {key} b"), "s", "x-thing", "a s b"],
    [header("X-Thing: {key} {key}"), "$&$'", "x-thing", "$&$' {key}"], // no pattern, and only the first is replaced
    [basic("api"), "s3cret", "authorization", "Basic YXBpOnMzY3JldA=="], // printf 'api:s3cret' | base64
    [basic(""), "AC123:tok", "authorization", "Basic QUMxMjM6dG9r"], // the secret is the whole user:password
  ];
  for (const name of ["openai", "anthropic", "generic"]) {
    for (const [auth, secret, at, want] of cases) {
      const headers: Headers = { [at]: ["Bearer from-the-app", "another"], other: "kept" };
      const vault = Buffer.from(secret);
      profileOf(name).authorize(headers, auth, vault);
      vault.fill(0); // the vault wipes its copy in place
      assert.deepEqual(headers, { [at]: want, other: "kept" });
    }
  }
});

test("a secret's bytes are sent as they are", () => {
  const headers: Headers = {};
  profileOf("generic").authorize(headers, header("X-Key: {key}"), Buffer.from([0x61, 0xe9, 0xff]));
  assert.equal(Buffer.from(String(headers["x-key"]), "latin1").toString("hex"), "61e9ff");
});

// As Go's encoding/json writes a registry.Preset, whose digest internal/profiles/testdata/presets.json records.
function goJSON({ name, title, version, spec }: Preset): string {
  const { auth } = spec;
  return JSON.stringify({
    Name: name, Title: title, Version: version,
    Spec: {
      Profile: spec.profile, Host: spec.host, Port: spec.port, TLS: spec.tls, ServerName: spec.serverName, Paths: spec.paths, InjectUsage: spec.injectUsage,
      Auth: { Style: auth.style, Header: auth.header, BasicUsername: auth.basicUsername },
      SDKEnv: spec.sdkEnv, SDKBasePath: spec.sdkBasePath,
    },
  });
}

test("the presets are Go's, to the byte: a changed one needs a new version and a new record", () => {
  const record = JSON.parse(fs.readFileSync(new URL("../../../internal/profiles/testdata/presets.json", import.meta.url), "utf8")) as unknown;
  const got = Object.fromEntries(presets().map((p) => [p.name, { version: p.version, sha256: crypto.hash("sha256", goJSON(p)) }]));
  assert.deepEqual(got, record);
});

test("the presets come in the order the dashboard shows", () => {
  assert.deepEqual(presets().map(({ name }) => name), ["openai", "anthropic", "openrouter", "gemini", "groq", "mistral", "deepseek", "xai", "together", "fireworks", "cerebras",
    "stripe", "github", "slack", "twilio", "sendgrid", "resend", "postmark", "cloudflare", "linear", "notion"]);
});

test("a preset's routes are good rules, and leave out what SPEC §7 excludes", () => {
  for (const { name, spec } of presets()) {
    for (const rule of spec.paths) {
      checkPathRule(rule);
      if (spec.profile !== "generic") assert.doesNotMatch(rule, /batch|\/files|fine_tuning|fine-tun|audio\/trans|images\/(edits|variations)/, name);
    }
    if (spec.sdkBasePath !== "") assert.ok(spec.paths.some((rule) => rule.split(" ")[1].startsWith(`${spec.sdkBasePath}/`)), `${name} allows nothing under its base path`);
  }
});

test("changing what presets gives changes nothing for the next caller", () => {
  const [first] = presets();
  first.spec.paths[0] = "POST /changed";
  first.spec.auth.header = "changed";
  assert.notDeepEqual(presets()[0], first);
  assert.equal(presets()[0].spec.auth.header, "Authorization: Bearer {key}");
});

// An upstream records its preset's name, and pricing looks a model up by it: a preset that misses its section would
// price nothing from it.
test("the metered presets and the price table's sections name the same things", () => {
  const sections = new Set(builtin().all().map(({ preset }) => preset));
  const metered = presets().filter(({ spec }) => spec.profile !== "generic").map(({ name }) => name);
  // OpenAI's and Anthropic's rows are the global section, which every lookup falls back to (#38).
  assert.deepEqual([...sections].sort((a, b) => a.localeCompare(b)), ["", ...metered.filter((name) => name !== "openai" && name !== "anthropic")].sort());
});
