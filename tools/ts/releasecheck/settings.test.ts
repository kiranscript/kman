import assert from "node:assert/strict";
import { test } from "node:test";
import { assertIncludes, read, readWorkflow, readYAML, stepsUsing } from "./repo.ts";

// Dependabot keeps the pins fresh, and the 7-day cooldown keeps a freshly compromised release of a dependency out until
// it has had time to be noticed. The github-actions entry covers the workflows and the composite actions.
test("dependabot updates every ecosystem after a cooldown", () => {
  type Update = { "package-ecosystem": string; directory?: string; directories?: string[]; schedule?: { interval?: string }; cooldown?: { "default-days"?: number } };
  const config = readYAML(".github/dependabot.yml") as { version: number; updates: Update[] };
  assert.equal(config.version, 2);
  const found: Record<string, string[]> = {};
  for (const update of config.updates) {
    const ecosystem = update["package-ecosystem"];
    (found[ecosystem] ??= []).push(...(update.directories ?? []), ...(update.directory ? [update.directory] : []));
    assert.equal(update.cooldown?.["default-days"], 7, `${ecosystem}: cooldown`);
    assert.ok(update.schedule?.interval, `${ecosystem}: schedule`);
  }
  for (const directories of Object.values(found)) directories.sort();
  assert.deepEqual(found, {
    gomod: ["/", "/tools"],
    "github-actions": ["/", "/.github/actions/*"],
    docker: ["/", "/packaging/node"],
    npm: ["/e2e/testdata/sdk/node", "/e2e/ts", "/server", "/tools/ts"],
    pip: ["/e2e/testdata/sdk/python"],
  });
});

test("scorecard runs weekly and publishes", () => {
  const { on, jobs } = readWorkflow("scorecard.yml");
  const schedule = on.schedule as { cron: string }[];
  assert.equal(schedule.length, 1);
  assert.match(schedule[0].cron, /^\d{1,2} \d{1,2} \* \* [0-6]$/);
  const runs = Object.values(jobs).flatMap((job) => stepsUsing(job, "ossf/scorecard-action"));
  assert.ok(runs.length > 0, "scorecard.yml does not run ossf/scorecard-action");
  for (const run of runs) assert.equal(run.with.publish_results, "true", "the badge needs it");
  for (const job of Object.values(jobs)) assert.deepEqual(job.env, {}, "Scorecard rejects published results from a job with env vars");
});

type Ruleset = {
  target: string;
  enforcement: string;
  conditions: { ref_name: { include: string[]; exclude: string[] } };
  rules: { type: string }[];
  bypass_actors: { actor_id: number; actor_type: string; bypass_mode: string }[];
};

function readRuleset(name: string): { rules: string[]; bypass: Ruleset["bypass_actors"] } {
  const ruleset = JSON.parse(read(`.github/rulesets/${name}.json`)) as Ruleset;
  assert.deepEqual([ruleset.target, ruleset.enforcement], ["tag", "active"], name);
  assert.deepEqual(ruleset.conditions.ref_name, { include: ["refs/tags/v*"], exclude: [] }, name);
  return { rules: ruleset.rules.map((rule) => rule.type).sort(), bypass: ruleset.bypass_actors };
}

// Only a maintainer creates a v* tag, and no one, the maintainer included, moves or deletes one, so
// "release.yml@refs/tags/<tag>" names one commit for good. Bypass actors skip every rule of a ruleset, hence two.
test("the tag rulesets lock release tags", () => {
  const admin = { actor_id: 5, actor_type: "RepositoryRole", bypass_mode: "always" };
  assert.deepEqual(readRuleset("release-tags-create"), { rules: ["creation"], bypass: [admin] });
  assert.deepEqual(readRuleset("release-tags-locked"), { rules: ["deletion", "non_fast_forward", "update"], bypass: [] });
  assertIncludes(
    read("scripts/apply-repo-settings.sh"),
    [".github/rulesets/release-tags-create.json", ".github/rulesets/release-tags-locked.json", "immutable-releases", "sha_pinning_required"],
    "scripts/apply-repo-settings.sh",
  );
});

// SECURITY.md promises it, and it is a repository setting, so the script the maintainer runs before the tag turns it on.
test("the settings script turns on private vulnerability reporting", () => {
  assertIncludes(read("scripts/apply-repo-settings.sh"), ["repos/$repo/private-vulnerability-reporting"], "scripts/apply-repo-settings.sh");
});
