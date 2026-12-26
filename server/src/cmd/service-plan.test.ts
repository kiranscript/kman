import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { refusal } from "../../testing/golden.ts";
import { planService, type ServiceOptions, type ServicePlan } from "./service-plan.ts";

// go test ./cmd/kman -run RecordedServicePlans -update writes the file.
type Recorded = { platform: string; options: ServiceOptions; plan?: ServicePlan; error?: string };
const recorded = JSON.parse(fs.readFileSync(new URL("testdata/service-plans.json", import.meta.url), "utf8")) as Recorded[];

test("every kman service command writes and runs what the Go build does", () => {
  assert.ok(recorded.length >= 45);
  for (const { platform, options, plan, error } of recorded) {
    const what = `${platform} ${JSON.stringify(options)}`;
    const refused = platform === "win32" && options.system && ["install", "start"].includes(options.action);
    if (refused) assert.match(refusal(() => planService(platform, options))!, /^this kman does not run as a Windows service\. /, what);
    else if (error === undefined) assert.deepEqual(planService(platform, options), plan, what);
    else assert.equal(refusal(() => planService(platform, options)), error, what);
  }
});

test("the way from a Windows service to Task Scheduler names what the operator has", () => {
  const { options } = recorded.find(({ platform, options }) => platform === "win32" && options.system && options.allowDebug)!;
  const steps = refusal(() => planService("win32", { ...options, configDir: "C:\\kman b" }));
  for (const line of ["kman service uninstall --system --name kman-2.b_c", 'kman service install --config-dir "C:\\kman b" --name kman-2.b_c --allow-debug', "kman service start --name kman-2.b_c"]) {
    assert.ok(steps?.split("\n").includes(`       ${line}`), steps);
  }
});

test("a system kman service doesn't know is refused", () => {
  assert.throws(() => planService("freebsd", recorded[0].options), { message: "kman service is not supported on freebsd" });
});
