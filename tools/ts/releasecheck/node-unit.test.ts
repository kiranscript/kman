import assert from "node:assert/strict";
import { test } from "node:test";
import { assertIncludes, readJob, scriptOf } from "./repo.ts";
import { nodeUnitFile, one, readUnit } from "./unit.ts";

const command = "/usr/bin/kman serve --config-dir %S/kman";

// The Node build's unit is today's with safe mode and the no-outside-programs rule. A line of today's that is lost or
// changed shows here, and so does one that is only in the new unit.
test("the unit of the Node build keeps every line of today's", () => {
  const [today, node] = [readUnit(), readUnit(nodeUnitFile)];
  assert.equal(one(today, "Service", "MemoryDenyWriteExecute"), "yes");
  assert.deepEqual(node, {
    ...today,
    Service: {
      ...today.Service,
      ExecStart: [command.replace("kman ", "kman --node-options=--jitless ")],
      SystemCallFilter: [...today.Service["SystemCallFilter"], "~memfd_create:EPERM"],
      NoExecPaths: ["/ /run -/dev/hugepages /etc/kman /tmp /var/tmp /dev/shm %S/kman"],
      ExecPaths: ["/usr/bin/kman /usr/lib/kman -/usr/lib/x86_64-linux-gnu -/usr/lib/aarch64-linux-gnu -/usr/lib64"],
    },
  });
});

test("fast mode changes the command and the memory restriction, and nothing else", () => {
  assert.deepEqual(readUnit("packaging/node/fast-mode.conf"), { Service: { MemoryDenyWriteExecute: ["no"], ExecStart: ["", command] } });
});

test("CI runs the unit under systemd on both architectures", () => {
  const job = readJob("ci.yml", "systemd-unit");
  assert.deepEqual(job.strategy, { "fail-fast": false, matrix: { os: ["ubuntu-24.04", "ubuntu-24.04-arm"] } });
  assertIncludes(scriptOf(job), ["npm --prefix server run build", "server/testing/unit/unit.check.ts"], "the job");
  assert.ok(readJob("ci.yml", "required").needs.includes("systemd-unit"));
});
