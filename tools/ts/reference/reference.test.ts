import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { openAPI } from "../../../server/src/adminapi/openapi.ts";
import { endpointList } from "../../../server/src/adminapi/spec.ts";
import { summaries } from "../../../server/src/cmd/help.ts";
import { adminAPIReference, type OpenAPI } from "./admin-api.ts";
import { cliReference, commandsOf } from "./cli.ts";
import { isCurrent, page } from "./main.ts";

const docs = path.join(import.meta.dirname, "../../../docs");
const openapi = JSON.parse(openAPI(endpointList)) as OpenAPI;

test("the OpenAPI document is current", () => {
  assert.ok(isCurrent(page("openapi")), "docs/admin-api/openapi.json is stale: run node tools/ts/reference/main.ts openapi --write");
});

test("the admin API page is current", () => {
  assert.ok(isCurrent(page("admin-api")), "docs/admin-api/README.md is stale: run node tools/ts/reference/main.ts admin-api --write");
});

// An operation or a schema the generator dropped would make the page quietly short.
test("the admin API page names every operation and schema", () => {
  const text = adminAPIReference(openapi);
  const operations = Object.entries(openapi.paths).flatMap(([route, methods]) => Object.entries(methods).map(([method, op]) => ({ route, method, op })));
  assert.ok(operations.length >= 30, `only ${operations.length} operations: the document is broken`);
  for (const { route, method, op } of operations) {
    assert.ok(text.includes(`### \`${method.toUpperCase()} ${route}\``) && text.includes(`\`${op.operationId}\``), `${method} ${route}`);
  }
  for (const name of Object.keys(openapi.components.schemas)) assert.ok(text.includes(`\n### \`${name}\`\n`), name);
});

test("a document that changed makes the page stale", () => {
  const changed = structuredClone(openapi);
  changed.paths["/admin/v1/audit"].get.summary = "Something else";
  assert.ok(!isCurrent({ ...page("admin-api"), text: adminAPIReference(changed) }));
});

test("the CLI page is written from a command table", () => {
  const text = cliReference([
    { name: "keygen", summary: "print a key", help: "usage: kman keygen\n", subcommands: [] },
    { name: "service", summary: "manage a service", help: "usage: kman service <start>\n", subcommands: [{ name: "start", help: "usage: kman service start\n" }] },
  ]);
  assert.ok(
    text.endsWith(`
| [\`kman keygen\`](#kman-keygen) | print a key |
| [\`kman service\`](#kman-service) | manage a service |

## \`kman keygen\`

Print a key.

\`\`\`
usage: kman keygen
\`\`\`

## \`kman service\`

Manage a service.

### \`kman service start\`

\`\`\`
usage: kman service start
\`\`\`
`),
    text,
  );
});

// KMAN_BIN is a kman of either build. CI sets it, and asks the Node build for the page in the server job.
const kman = process.env.KMAN_BIN;
const skip = !kman && !process.env.CI && "set KMAN_BIN to a kman executable";

test("the CLI page is current, and has every command kman lists", { skip }, () => {
  assert.ok(kman, "CI must set KMAN_BIN");
  assert.equal(cliReference(commandsOf(kman)), fs.readFileSync(path.join(docs, "cli.md"), "utf8"), "docs/cli.md is stale: run go test ./cmd/kman -run CLIReferenceIsCurrent -update");
  const { stdout } = spawnSync(kman, ["--help"], { encoding: "utf8", env: { HOME: os.tmpdir() } });
  const listed = [...stdout.matchAll(/^ {2}(\S+) /gm)].map(([, name]) => name);
  assert.deepEqual(listed.sort(), summaries.map(([name]) => name).sort());
});

test("as a program it says whether a page is current", () => {
  const run = (...args: string[]) => spawnSync(process.execPath, [path.join(import.meta.dirname, "main.ts"), ...args], { encoding: "utf8" });
  assert.deepEqual([run("openapi").status, run("openapi").stderr], [0, ""]);
  assert.deepEqual([run("admin-api").status, run("admin-api").stderr], [0, ""]);
  assert.equal(run("nonsense").status, 1);
  assert.match(run("cli").stderr, /usage: reference/);
});
