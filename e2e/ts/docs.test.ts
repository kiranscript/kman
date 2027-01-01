// The docs match the product. The quickstart has a group of its own.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { serveWithAdmin } from "./lib/kman.ts";
import { needsUnix } from "./lib/program.ts";
import { behindKman } from "./lib/proxied.ts";
import { docSteps, repo, runSteps } from "./lib/repo.ts";
import type { Schemas } from "./lib/admin.ts";
import { testdata } from "./lib/servers.ts";
import { snippets } from "./lib/snippets.ts";
import { group } from "./lib/suite.ts";

/** A text file, with LF line ends: a Windows checkout may have CRLF. */
async function text(...path: string[]): Promise<string> {
  return (await readFile(join(...path), "utf8")).replaceAll("\r\n", "\n");
}

/** Replaces what docs/sdks.md has between two of its markers with body. */
function regenerate(doc: string, open: string, close: string, body: string): string {
  const start = doc.indexOf(open) + open.length;
  assert.ok(start >= open.length, `docs/sdks.md has no ${open}`);
  const end = doc.indexOf(close, start);
  assert.ok(end >= 0, `docs/sdks.md has no ${close} after ${open}`);
  return `${doc.slice(0, start)}\n${body}\n${doc.slice(end)}`;
}

/** Each preset, with the variable its SDK reads the key from and its base URL with kman at its default address. */
function presetTable(presets: Schemas["Preset"][]): string {
  const rows = presets.map(({ name, title, host, sdk_env, sdk_base_path = "" }) => {
    const variable = sdk_env ? `\`${sdk_env}\`` : "";
    return `| \`${name}\` | ${title} (\`${host}\`) | ${variable} | \`http://127.0.0.1:8080${sdk_base_path}\` |`;
  });
  return ["| Preset | Upstream | Key variable | Base URL |", "|---|---|---|---|", ...rows].join("\n");
}

group("docs", (test) => {
  test("the README's quickstart is the quickstart", async (t) => {
    needsUnix(t); // for doc-steps.sh
    assert.deepEqual(await docSteps("README.md", "quickstart"), await docSteps("docs/quickstart.md", "quickstart"));
  });

  // One after the other: each replaces the key's whole policy, as the page says.
  test("the policy page's examples are accepted", async (t) => {
    needsUnix(t, "curl");
    const p = await behindKman(t, { transcript: "openai-chat", profile: "openai" });
    const lines = await docSteps("docs/policy.md", "policy");
    assert.ok(lines.length >= 5, `docs/policy.md has only ${lines.length} example lines: ${JSON.stringify(lines)}`);
    await runSteps(p.home.with({ KMAN_ADMIN_URL: `http://${p.api.addr}`, KMAN_ADMIN_TOKEN: p.api.token, KEY_ID: p.keyId }), lines);
    const policy = (await p.key()).policy as Record<string, unknown>;
    const { daily_cap_micro, monthly_cap_micro, rpm_limit } = policy;
    assert.deepEqual([daily_cap_micro, monthly_cap_micro, rpm_limit], [5_000_000, 50_000_000, 120], "want the last policy shown");
  });

  // Generated between its markers; the rest of the page is prose. The snippets are the
  // files the sdk group runs, and the presets are the ones this kman has.
  test("the SDK page is current", async (t) => {
    const page = join(repo, "docs", "sdks.md");
    const current = await text(page);
    let want = current;
    for (const [name, path] of Object.entries(snippets)) {
      const code = (await text(testdata, "sdk", path)).trimEnd();
      const language = { ".sh": "sh", ".py": "python", ".mjs": "js" }[extname(path)];
      want = regenerate(want, `<!-- snippet:${name} -->`, "<!-- /snippet -->", `\`\`\`${language}\n${code}\n\`\`\``);
    }
    const { api } = await serveWithAdmin(t);
    want = regenerate(want, "<!-- presets -->", "<!-- /presets -->", presetTable((await api.listPresets()).presets));
    if (process.env.KMAN_E2E_UPDATE) await writeFile(page, want);
    else assert.equal(current, want, "docs/sdks.md is stale: run this test with KMAN_E2E_UPDATE=1 to rewrite it");
  });
});
