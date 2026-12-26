// Moves the pinned Node to the release kman should be built with next. .github/workflows/node-version.yml runs it every
// day and opens a pull request with what it changed, because Dependabot does not update Node itself. Moving to a new
// major is a decision, and is made by hand.
import fs from "node:fs";
import path from "node:path";
import { runtimeFile, runtimeOf } from "./node-runtime.ts";

type Release = { version: string; date: string; security: boolean };

// As Dependabot's cooldown: time for a bad release to be noticed. A security release does not wait.
const settleMs = 7 * 24 * 60 * 60 * 1000;

// The newest release of current's major that is newer than current and either old enough or a security release.
export function nextNode(current: string, releases: Release[], now: Date): Release | undefined {
  const parts = (version: string) => version.replace(/^v/, "").split(".").map(Number);
  const compare = (a: number[], b: number[]) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
  const pinned = parts(current);
  return releases
    .filter((r) => parts(r.version)[0] === pinned[0] && compare(parts(r.version), pinned) > 0)
    .filter((r) => r.security || now.getTime() - Date.parse(r.date) >= settleMs)
    .sort((a, b) => compare(parts(b.version), parts(a.version)))[0];
}

if (import.meta.main) {
  const files = ["package.json", "package-lock.json"].map((name) => path.join(import.meta.dirname, "..", name));
  const { engines } = JSON.parse(fs.readFileSync(files[0], "utf8")) as { engines: { node: string } };
  const res = await fetch("https://nodejs.org/dist/index.json", { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`nodejs.org answered ${res.status}`);
  const releases = (await res.json()) as Release[];
  const next = nextNode(engines.node, releases, new Date());
  if (next) {
    const [from, to] = [engines.node, next.version.slice(1)];
    for (const file of files) {
      const text = fs.readFileSync(file, "utf8");
      const pin = `"node": "${from}"`;
      if (text.split(pin).length !== 2) throw new Error(`${file} does not name ${pin} once`);
      fs.writeFileSync(file, text.replace(pin, `"node": "${to}"`));
    }
    fs.writeFileSync(runtimeFile, `${JSON.stringify(await runtimeOf(to), null, 2)}\n`);
    const since = releases.slice(0, releases.findIndex((r) => r.version === `v${from}`));
    const fixes = since.filter((r) => r.security && r.version.startsWith(`v${to.split(".")[0]}.`)).map((r) => r.version);
    console.log(`Node ${from} to ${to}, which kman carries inside its executable.\n`);
    console.log(fixes.length > 0 ? `**Security releases since ${from}: ${fixes.join(", ")}.** If one affects kman, release kman too.` : "No security release in between.");
    console.log(`\nhttps://github.com/nodejs/node/releases/tag/v${to}`);
  }
}
