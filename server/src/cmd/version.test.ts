import assert from "node:assert/strict";
import { once } from "node:events";
import net from "node:net";
import { test } from "node:test";
import { httpsGet, newerRelease, type Get } from "./update.ts";
import { version } from "./version.ts";

const latest = { status: 200, statusText: "OK", body: `{"tag_name":"v0.2.0","html_url":"https://github.com/kiranscript/kman/releases/tag/v0.2.0","draft":false}` };

// Runs kman version as a build of the given version, with get in place of the network.
async function run(current: string, args: string[], get: Get) {
  const result = { code: 0, stdout: "", stderr: "" };
  const sys = {
    stdout: { write: (s: string | Uint8Array) => void (result.stdout += s.toString()) },
    stderr: { write: (s: string | Uint8Array) => void (result.stderr += s.toString()) },
    get,
  };
  result.code = await version(args, sys, { version: current, commit: "abc", built: "2026-12-01T00:00:00Z", modified: false });
  return result;
}

const printed = (v: string) => `kman ${v}\ncommit: abc\nbuilt:  2026-12-01T00:00:00Z\n`;

test("version asks GitHub only when told to, and sends only its own name", async () => {
  const asked: unknown[] = [];
  const get: Get = async (url, headers) => (asked.push([url, headers]), latest);
  await run("v0.1.0", [], get);
  await run("v0.1.0", ["--json"], get);
  assert.deepEqual(asked, []);
  assert.deepEqual(await run("v0.1.0", ["--check"], get), {
    code: 0,
    stdout: `${printed("v0.1.0")}\nA newer kman is available: v0.2.0 (you have v0.1.0). https://github.com/kiranscript/kman/releases/tag/v0.2.0\n`,
    stderr: "",
  });
  assert.deepEqual(asked, [["https://api.github.com/repos/kiranscript/kman/releases/latest", { "User-Agent": "kman/v0.1.0", Accept: "application/vnd.github+json" }]]);
});

test("version --check says when there is nothing newer, and when it cannot tell", async () => {
  assert.equal((await run("v0.2.0", ["--check"], async () => latest)).stdout, `${printed("v0.2.0")}\nkman is up to date: v0.2.0 is the latest release.\n`);
  assert.equal(
    (await run("(devel)", ["--check"], async () => latest)).stdout,
    `${printed("(devel)")}\nThis build is not a release, so it cannot be compared. The latest release is v0.2.0: https://github.com/kiranscript/kman/releases/tag/v0.2.0\n`,
  );
});

test("version --check --json has the version and what is latest", async () => {
  const { stdout } = await run("v0.1.0", ["--check", "--json"], async () => ({ ...latest, body: `{"tag_name":"v0.2.0","html_url":"https://x/?a&b"}` }));
  assert.equal(
    stdout,
    `{\n  "built": "2026-12-01T00:00:00Z",\n  "commit": "abc",\n  "latest": "v0.2.0",\n  "update_available": true,\n  "url": "https://x/?a\\u0026b",\n  "version": "v0.1.0"\n}\n`,
  );
});

test("version --check fails with the reason, and still prints the version", async () => {
  const cases: [string, Get, RegExp][] = [
    ["an error status", async () => ({ status: 500, statusText: "Internal Server Error", body: "" }), /GitHub answered 500 Internal Server Error for the latest release/],
    ["not JSON", async () => ({ ...latest, body: "<html>" }), /GitHub's answer is not the releases JSON: /],
    ["another JSON", async () => ({ ...latest, body: `{"tag_name":5}` }), /GitHub's answer is not the releases JSON: /],
    ["no tag", async () => ({ ...latest, body: "{}" }), /GitHub's answer names no release/],
    ["an odd tag", async () => ({ ...latest, body: `{"tag_name":"nightly"}` }), /GitHub's latest release "nightly" is not a version/],
    ["no network", () => Promise.reject(new Error("no route to host")), /ask GitHub for the latest release: no route to host/],
  ];
  for (const [name, get, want] of cases) {
    const { code, stdout, stderr } = await run("v0.1.0", ["--check"], get);
    assert.deepEqual({ code, stdout }, { code: 1, stdout: printed("v0.1.0") }, name);
    assert.match(stderr, /^kman version --check: .*\n$/, name);
    assert.match(stderr, want, name);
  }
});

test("release versions compare by number, not by text", () => {
  const cases: [string, string, boolean | undefined][] = [
    ["v0.1.0", "v0.2.0", true],
    ["v0.9.0", "v0.10.0", true],
    ["v0.10.0", "v0.9.0", false],
    ["v1.0.0", "v1.0.0", false],
    ["v1.0.0-rc.1", "v1.0.0", true], // a prerelease is older than its release
    ["v1.0.0", "v1.0.0-rc.1", false],
    ["0.1.0", "v0.1.1", true], // a missing v is still a version
    ["(devel)", "v0.1.0", undefined],
    ["", "v0.1.0", undefined],
    ["v0.2.0-5-gabcdef", "v0.2.0", undefined], // a build between releases
    ["v1.2", "v1.3.0", undefined],
  ];
  for (const [current, last, want] of cases) assert.equal(newerRelease(current, last), want, `${current} and ${last}`);
});

test("a request nobody answers ends at its time limit, and lets go of its connection", { timeout: 5000 }, async (t) => {
  const silent = net.createServer().listen(0, "127.0.0.1");
  await once(silent, "listening");
  t.after(() => silent.close());
  const { port } = silent.address() as net.AddressInfo;
  for (const env of [{}, { HTTPS_PROXY: `127.0.0.1:${port}` }]) {
    const closed = once(silent, "connection").then(([socket]: net.Socket[]) => once(socket.on("error", () => {}).resume(), "close"));
    await assert.rejects(httpsGet(env, 100)(`https://127.0.0.1:${port}/`, {}), /^Error: no answer within 0.1 seconds$/);
    await closed;
  }
});
