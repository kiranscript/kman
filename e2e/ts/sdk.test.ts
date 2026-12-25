// The official SDKs, pinned under testdata/sdk and installed by its install.sh.
// Without them these tests skip; KMAN_E2E_SDK=required, which CI sets, makes a
// missing SDK a failure instead.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { sentinel, type Schemas } from "./lib/admin.ts";
import { header } from "./lib/http.ts";
import { behindKman, type Proxied } from "./lib/proxied.ts";
import { runProgram } from "./lib/program.ts";
import { testdata, type Received } from "./lib/servers.ts";
import { group, windows, type T } from "./lib/suite.ts";
import { eventually } from "./lib/wait.ts";

type Runtime = "python" | "node";
type Profile = "openai" | "anthropic";

const sdks = join(testdata, "sdk");

/** The program that runs a language's scripts, once its SDKs are there. */
function interpreter(t: T, runtime: Runtime): string {
  const python = join(sdks, "python", ".venv", ...(windows ? ["Scripts", "python.exe"] : ["bin", "python"]));
  const needed = runtime === "python" ? python : join(sdks, "node", "node_modules", "openai");
  if (!existsSync(needed)) {
    const message = `${needed} is missing: run e2e/testdata/sdk/install.sh`;
    if (process.env.KMAN_E2E_SDK) throw new Error(message);
    t.skip(message);
  }
  return runtime === "python" ? python : process.execPath;
}

/** Runs an app's program with nothing in its environment but what vars says. */
async function runApp(t: T, command: string, args: string[], vars: Record<string, string>): Promise<string> {
  const env = { PATH: process.env.PATH, HOME: await t.tempDir(), SYSTEMROOT: process.env.SYSTEMROOT, ...vars };
  const { stdout, stderr, code } = await runProgram(command, args, { env, timeout: 60_000 });
  assert.equal(code, 0, `${args.join(" ")} exited ${code}:\n${stdout}\n${stderr}`);
  return stdout;
}

/**
 * spend is what the key must be charged, in microdollars. Every model costs 1 µ$ an
 * input token and 2 an output token, cached and cache-write tokens at the input
 * price, so each is worked out by hand from the transcript's usage rather than from
 * kman's own sums. models are what the scenario asks for and what the response names.
 */
interface Scenario {
  name: string;
  models: string[];
  text?: string;
  usage?: Record<string, number>;
  spend: number;
  /** kman must ask the upstream for the stream's usage. */
  asks?: boolean;
}

const chat = { models: ["gpt-4o-mini", "gpt-4o-mini-2024-07-18"], usage: { prompt_tokens: 12, completion_tokens: 5 }, spend: 22 };
const completions = { models: ["gpt-3.5-turbo-instruct"], usage: { prompt_tokens: 3, completion_tokens: 2 }, spend: 7 };
const responses = { models: ["gpt-5", "gpt-5-2026-01-01"], usage: { input_tokens: 20, output_tokens: 7 }, spend: 34 };
const messages = {
  models: ["claude-sonnet-5-5"],
  usage: { input_tokens: 25, output_tokens: 9, cache_read_input_tokens: 10 },
  spend: 59,
};
const scenarios: Scenario[] = [
  { name: "openai-chat", ...chat },
  { name: "openai-chat-stream", ...chat, asks: true },
  { name: "openai-completions", ...completions },
  { name: "openai-completions-stream", ...completions, asks: true },
  {
    name: "openai-embeddings",
    models: ["text-embedding-3-small"],
    text: "0.5,-0.25",
    usage: { prompt_tokens: 6, total_tokens: 6 },
    spend: 6,
  },
  { name: "openai-responses", ...responses },
  { name: "openai-responses-stream", ...responses },
  { name: "anthropic-messages", ...messages },
  { name: "anthropic-messages-stream", ...messages },
  { name: "anthropic-error", models: ["claude-sonnet-5-5"], text: "rate_limit_error", spend: 0 },
];

/**
 * The client kman records for each SDK: its own User-Agent, reduced to a product and
 * a major version (ADR 0012). The versions are the pinned ones' majors, so bumping a
 * pin across a major fails here until this is updated.
 */
const clients: Record<Runtime, Record<Profile, string>> = {
  python: { openai: "openai-python/3", anthropic: "anthropic-python/2" },
  node: { openai: "openai-js/7", anthropic: "anthropic-js/1" },
};

function wantForwarded(req: Received, p: Proxied, profile: Profile, asks: boolean): void {
  const [name, value] = profile === "openai" ? ["authorization", `Bearer ${sentinel}`] : ["x-api-key", sentinel];
  assert.deepEqual(req.headers[name], [value]);
  assert.ok(!JSON.stringify(req.headers).includes(p.secret), "a header reached the upstream holding the virtual key");
  assert.ok(!req.body.includes(p.secret), "the body reached the upstream holding the virtual key");
  assert.equal(header(req, "Accept-Encoding"), "identity");
  const body = JSON.parse(req.body) as { stream_options?: { include_usage?: boolean } };
  assert.equal(body.stream_options?.include_usage ?? false, asks, `asked for usage: ${req.body}`);
}

/** Waits for the key to show client as its one client. Events reach the store every 5 seconds. */
async function wantClient(p: Proxied, client: string): Promise<void> {
  const places = await eventually(async (): Promise<Schemas["Place"][] | undefined> => {
    const got = await p.api.places(p.keyId, { kind: "client" });
    return got.places.length > 0 ? got.places : undefined;
  }, "the key never showed a client");
  assert.deepEqual(places.map((place) => [place.value, place.requests]), [[client, 1]]);
}

group("sdk", (test) => {
  // With the virtual key as their API key and kman's address as their base URL, and no
  // other change. The transcripts' notes say where each came from.
  for (const runtime of ["python", "node"] as const) {
    for (const { name, models, text = "Hello there", usage = {}, spend, asks = false } of scenarios) {
      test(`the ${runtime} SDK works: ${name}`, async (t) => {
        const program = interpreter(t, runtime);
        const profile = name.startsWith("openai") ? "openai" : "anthropic";
        const p = await behindKman(t, { transcript: name, profile });
        await p.setPrices(...models);
        const out = await runApp(t, program, [join(sdks, runtime, runtime === "python" ? "run.py" : "run.mjs"), name], {
          KMAN_BASE_URL: `http://${p.server.proxy}${profile === "openai" ? "/v1" : ""}`,
          KMAN_KEY: p.secret,
        });
        const got = JSON.parse(out) as { text: string; usage?: Record<string, unknown> };
        assert.equal(got.text, text, "what the SDK made of the answer");
        for (const [field, want] of Object.entries(usage)) assert.equal(got.usage?.[field], want, `the SDK's usage.${field}`);

        wantForwarded(p.mock.only, p, profile, asks);
        const { today, month } = (await p.settled(1)).spend;
        assert.deepEqual([today.cost_micro, month.cost_micro, today.estimated_micro], [spend, spend, 0], "what the key was charged");
        await wantClient(p, clients[runtime][profile]);
      });
    }
  }

  // docs/sdks.md shows these snippets. Each runs as written, with only the environment
  // that page tells an app to set.
  for (const [name, path] of Object.entries({
    curl: "curl.sh",
    "openai-python": "python/snippets/openai_chat.py",
    "openai-node": "node/snippets/openai.mjs",
    "anthropic-python": "python/snippets/anthropic_message.py",
    "anthropic-node": "node/snippets/anthropic.mjs",
  })) {
    test(`the documented snippet runs: ${name}`, async (t) => {
      const program = path === "curl.sh" ? shell(t) : interpreter(t, dirname(dirname(path)) as Runtime);
      const profile = name.startsWith("anthropic") ? "anthropic" : "openai";
      const p = await behindKman(t, { transcript: profile === "openai" ? "openai-chat" : "anthropic-messages", profile });
      await p.setPrices("gpt-4o-mini", "gpt-4o-mini-2024-07-18", "claude-sonnet-5-5");
      const prefix = profile.toUpperCase();
      const out = await runApp(t, program, [join(sdks, path)], {
        [`${prefix}_API_KEY`]: p.secret,
        [`${prefix}_BASE_URL`]: `http://${p.server.proxy}${profile === "openai" ? "/v1" : ""}`,
      });
      assert.ok(out.includes("Hello there"), `the snippet printed ${JSON.stringify(out)}, want the transcript's answer`);
      assert.equal(p.mock.requests.length, 1);
      assert.ok((await p.settled(1)).spend.today.cost_micro > 0, "the snippet's request was not metered");
    });
  }
});

/** A Unix shell, for the curl snippet. */
function shell(t: T): string {
  if (windows) t.skip("the curl snippet is for a Unix shell");
  const has = (program: string) => (process.env.PATH ?? "").split(delimiter).some((dir) => existsSync(join(dir, program)));
  if (!has("curl")) t.skip("curl is not installed");
  return "sh";
}
