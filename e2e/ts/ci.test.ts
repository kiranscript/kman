// The browser tests are Playwright's, in web/, and CI runs them. This suite and the
// Go one beside it drive no browser.
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { repo } from "./lib/repo.ts";
import { group } from "./lib/suite.ts";

const e2e = join(repo, "e2e");

group("ci", (test) => {
  test("no legacy browser or templ test is left in the end-to-end suites", async () => {
    for (const file of (await readdir(e2e)).filter((name) => name.endsWith("_test.go"))) {
      const source = await readFile(join(e2e, file), "utf8");
      const imports = [...source.matchAll(/^(?:import)?\s*(?:[\w.]+\s+)?"([^"]+)"\r?$/gm)].map(([, path]) => path!);
      assert.ok(imports.length > 0, `found no import in ${file}`);
      for (const path of imports) assert.doesNotMatch(path, /chromedp|a-h\/templ/, `${file} still imports it`);
    }
    const { dependencies = {}, devDependencies = {} } = JSON.parse(await readFile(join(e2e, "ts", "package.json"), "utf8")) as Record<
      string,
      Record<string, string> | undefined
    >;
    for (const name of Object.keys({ ...dependencies, ...devDependencies })) assert.doesNotMatch(name, /playwright|puppeteer|selenium|webdriver/);
  });

  test("CI runs the Playwright browser tests, and no templ", async () => {
    const workflow = (await readFile(join(repo, ".github", "workflows", "ci.yml"), "utf8")).replaceAll("\r\n", "\n");
    assert.ok(!workflow.includes("templ generate"), "ci.yml still runs templ generate");
    const [, rest] = workflow.split("\n  dashboard-browser:\n");
    assert.ok(rest !== undefined, "ci.yml has no dashboard-browser job");
    const [job] = rest.split(/\n {2}\S.*:\s*\n/); // up to the next job
    for (const command of ["npm --prefix web ci", "npm --prefix web run test:e2e"]) {
      assert.ok(job!.includes(command), `the dashboard-browser job lacks ${JSON.stringify(command)}`);
    }
  });
});
