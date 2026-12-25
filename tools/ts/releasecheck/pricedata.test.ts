import assert from "node:assert/strict";
import { test } from "node:test";
import { assertIncludes, read, readJob, readWorkflow, scriptOf } from "./repo.ts";

// ADR 0007: a weekly job regenerates the table and opens a pull request with the diff, and nothing is merged without a
// person.
test("the price data job opens a pull request every week", () => {
  const { on } = readWorkflow("price-data.yml");
  const schedule = on.schedule as { cron: string }[];
  assert.equal(schedule.length, 1);
  assert.match(schedule[0].cron, /^\S+ \S+ \* \* [^*\s]\S*$/, "not weekly");
  assert.ok("workflow_dispatch" in on, "a maintainer can't run it on demand");
  const job = readJob("price-data.yml", "update");
  assert.deepEqual(job.permissions, { contents: "write", "pull-requests": "write" });
  const script = scriptOf(job);
  assertIncludes(script, ["scripts/update-price-data.sh", "node tools/ts/pricegen/main.ts check --base", "gh pr create", "git diff --quiet -- internal/pricing/table.json"], "the job");
  assert.deepEqual(["gh pr merge", "--admin", "git push origin main"].filter((banned) => script.includes(banned)), [], "merging is left to a person");
});

// Any max output equal to the context window, and any changed value.
test("CI flags price data on every pull request", () => {
  assertIncludes(scriptOf(readJob("ci.yml", "price-flags")), ["node tools/ts/pricegen/main.ts check --base", "--github", "GITHUB_STEP_SUMMARY", "BASE_SHA"], "the job");
  assert.ok(readJob("ci.yml", "required").needs.includes("price-flags"));
});

test("the repo settings let the weekly job open a pull request", () => {
  assertIncludes(read("scripts/apply-repo-settings.sh"), ["can_approve_pull_request_reviews=true"], "scripts/apply-repo-settings.sh");
});

test("only the update script downloads price data", () => {
  assertIncludes(
    read("scripts/update-price-data.sh"),
    ["BerriAI/litellm", "pydantic/genai-prices/main/prices/new_data/v2/data.json", "models.dev/api.json", "node tools/ts/pricegen/main.ts generate"],
    "scripts/update-price-data.sh",
  );
});
