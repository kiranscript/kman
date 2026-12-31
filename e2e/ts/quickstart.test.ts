import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import { AdminClient } from "./lib/admin.ts";
import { DashboardSession } from "./lib/dashboard.ts";
import { bearer, send } from "./lib/http.ts";
import { Home, kman, kmanArgs, notInContainer, safeMode, type Server } from "./lib/kman.ts";
import { linkTools, needsUnix, runProgram } from "./lib/program.ts";
import { Proxied, wantError } from "./lib/proxied.ts";
import { unixRelease } from "./lib/release.ts";
import { docSteps, repo, runSteps } from "./lib/repo.ts";
import { freePort, MockUpstream } from "./lib/servers.ts";
import { Sink } from "./lib/sink.ts";
import { group, type T } from "./lib/suite.ts";

/**
 * Makes the PATH the quickstart's lines run under: a curl that answers the GitHub
 * addresses the quickstart uses from disk and refuses every other, the system tools
 * install.sh needs (and no cosign or gh, which would try to verify the fake release),
 * and the folder kman is installed to.
 */
async function quickstartPath(root: string, bin: string): Promise<string> {
  const [shims, tools, download] = [join(root, "shims"), join(root, "tools"), join(root, "release")];
  for (const dir of [shims, download, bin]) await mkdir(dir);
  await linkTools(tools, "sh", "env");
  const { tag, files } = await unixRelease("v0.1.0");
  for (const [name, data] of files) await writeFile(join(download, name), data);
  const github = "https://github.com/kiranscript/kman/releases";
  await writeFile(
    join(shims, "curl"),
    `#!/bin/sh
out=; url=
while [ $# -gt 0 ]; do
	case $1 in
	-o) out=$2; shift ;;
	--proto | --proto-redir | -w) shift ;;
	-*) ;;
	*) url=$1 ;;
	esac
	shift
done
case $url in
https://raw.githubusercontent.com/kiranscript/kman/main/install.sh) cat '${join(repo, "install.sh")}' ;;
${github}/latest) printf %s ${github}/tag/${tag} ;;
${github}/download/${tag}/*) cp '${download}'/"\${url##*/}" "$out" ;;
*) echo "curl: the quickstart test has no network for $url" >&2; exit 22 ;;
esac
`,
  );
  await chmod(join(shims, "curl"), 0o755);
  return [shims, tools, bin].join(delimiter);
}

/**
 * Types the lines between the page's quickstart markers as a new operator does: the install line, then kman. They run as
 * written, but for --no-open. Then follows the setup link and sets the operator's password.
 */
async function follow(t: T): Promise<{ home: Home; server: Server; admin: number; dashboard: DashboardSession }> {
  needsUnix(t, "curl", "tar", "gzip", "uname", "mktemp");
  notInContainer(t);
  const lines = await docSteps("docs/quickstart.md", "quickstart");
  assert.ok(lines.length > 1, `the quickstart must install and then run kman: ${JSON.stringify(lines)}`);
  assert.deepEqual(lines.flatMap((line, i) => (line.trim() === "kman" ? [i] : [])), [lines.length - 1], `it must end with kman: ${JSON.stringify(lines)}`);

  const fresh = await Home.create(t);
  const bin = join(fresh.root, "bin");
  const admin = await freePort();
  const home = fresh.with({
    PATH: await quickstartPath(fresh.root, bin),
    KMAN_INSTALL_DIR: bin,
    KMAN_PROXY_LISTEN: `127.0.0.1:${await freePort()}`,
    KMAN_ADMIN_LISTEN: `127.0.0.1:${admin}`,
  });

  // The install line.
  const { stderr } = await runSteps(home, lines.slice(0, -1));
  const installed = join(bin, "kman");
  assert.ok(stderr.includes(`installed ${installed}`), `it did not say where it installed kman:\n${stderr}`);
  assert.ok(stderr.includes("signature was NOT verified"), `with no cosign or gh it must say the signature was not checked:\n${stderr}`);
  assert.ok(existsSync(installed), "it left no kman");
  assert.ok((await readFile(installed)).equals(await readFile(kman)), "the installed kman is not the release's");
  if (safeMode) {
    const harden = [join(dirname(kman), "kman-harden.node"), "/usr/lib/kman/kman-harden.node"].find((file) => existsSync(file));
    assert.ok(harden, "safe mode needs kman-harden.node beside KMAN_E2E_BIN or at /usr/lib/kman/kman-harden.node");
    await symlink(harden, join(bin, "kman-harden.node"));
  }

  // kman, found in PATH as the operator's shell finds it.
  const link = new RegExp(`http://kman\\.localhost:${admin}/ui/setup/\\S+(?=\\r?\\n)`);
  const server = await home.start(["--no-open"], { program: "kman", ready: ({ output, proxy }) => proxy !== "" && link.test(output) });
  // Typed again, it opens the running dashboard.
  const again = await runProgram(installed, kmanArgs(["--no-open"]), { cwd: home.root, env: home.env });
  assert.equal(again.code, 0, again.stderr);
  assert.ok(again.stdout.includes(`http://kman.localhost:${admin}/ui/`) && !again.stdout.includes("/ui/setup/"), again.stdout);

  const dashboard = await DashboardSession.follow(`127.0.0.1:${admin}`, server.output.match(link)![0]);
  const keys = await dashboard.get("/ui/api/v1/keys");
  assert.equal(keys.status, 200, keys.body);
  return { home, server, admin, dashboard };
}

group("quickstart", (test) => {
  test("the quickstart's lines install kman and open its dashboard", async (t) => {
    const { server } = await follow(t);
    await server.stop();
    assert.equal(await server.wait(), 0, `the exit code:\n${server.logs}`);
  });

  // The page's later steps go through the API the dashboard uses.
  test("the quickstart runs as written", async (t) => {
    const { home, server, admin, dashboard } = await follow(t);

    // The guided onboarding: an upstream, a virtual key, an alert channel.
    const api = new AdminClient(`127.0.0.1:${admin}`, await dashboard.mintAdminToken("owner"));
    await api.addUpstream({ preset: "openai", credential: { name: "openai", secret: "sk-quickstart-not-a-real-credential" } });
    const { key, secret } = await api.createKey({ name: "my-app", upstream: "openai" });
    const slack = await Sink.start(t, 200);
    await api.addChannel({ name: "ops", kind: "slack", url: `${slack.url}/services/T000/B000/not-a-real-address` });
    assert.equal((await api.testChannel("ops")).ok, true);
    assert.ok(slack.received.length > 0, "the test alert did not arrive");

    // Cap it, kill it.
    const batch = () => send(server.proxy, "/v1/batches", { method: "POST", body: "{}", headers: bearer(secret) });
    wantError(await batch(), 403, "path_not_allowed");
    await api.updateKey(key.id, { policy: { daily_cap_micro: 5_000_000 } });
    await api.revokeKey(key.id);
    wantError(await batch(), 401, "key_revoked");

    // Use it: the page's chat request, against a mock in OpenAI's place.
    const mock = await MockUpstream.start(t, "openai-chat");
    await api.addPlainUpstream("mock", mock.host, mock.port, { profile: "openai" });
    const app = new Proxied({ home, server, api }, await api.createKey({ name: "mock-app", upstream: "mock" }));
    await app.setPrices("gpt-4o-mini", "gpt-4o-mini-2024-07-18");
    const answer = await app.chat();
    assert.equal(answer.status, 200, answer.body);
    assert.ok(answer.body.includes("Hello there"), answer.body);
    // 12 input tokens at 1 µ$ and 5 output at 2 µ$, from the transcript.
    assert.equal((await app.settled(1)).spend.today.cost_micro, 22);

    await server.stop();
    assert.equal(await server.wait(), 0, `the exit code:\n${server.logs}`);
  });
});
