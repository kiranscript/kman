// The browser tests that e2e/node-tests.json switches on for the Node build (server/), by spec and title. The others need
// data that it does not serve yet: the ticket that ports it adds them there.
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";
import all from "./playwright.config.ts";

const local = (name: string) => fileURLToPath(new URL(name, import.meta.url));
const on = JSON.parse(fs.readFileSync(local("e2e/node-tests.json"), "utf8")) as Record<string, string[]>;
for (const [spec, titles] of Object.entries(on)) {
  const source = fs.readFileSync(local(`e2e/${spec}.spec.ts`), "utf8");
  const gone = titles.find((title) => !source.includes(`test("${title}"`));
  if (gone) throw new Error(`e2e/node-tests.json: ${spec} has no test "${gone}"`);
}
process.env.KMAN_BIN ||= local("../server/build/kman");

export default defineConfig({
  ...all,
  testMatch: Object.keys(on).map((spec) => `**/${spec}.spec.ts`),
  grep: Object.values(on).flat().map((title) => new RegExp(`${title.replace(/[$()*+.?[\\\]^{|}]/g, "\\$&")}$`)),
});
