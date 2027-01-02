import assert from "node:assert/strict";
import { test } from "node:test";
import { type Nfpm, only, readGoreleaser } from "./goreleaser.ts";
import { assertIncludes, readJob, readWorkflow, scriptOf } from "./repo.ts";
import { one, readUnit, unitFile } from "./unit.ts";

// SPEC §3: the packaged unit runs as a dynamic user, with systemd owning the state and config directories and the master
// key an encrypted credential.
test("the unit runs kman as a dynamic user with an encrypted key", () => {
  const unit = readUnit();
  const service = (key: string): string => one(unit, "Service", key);
  assert.deepEqual(["DynamicUser", "StateDirectory", "ConfigurationDirectory", "LoadCredentialEncrypted"].map(service), ["yes", "kman", "kman", "master.key:/etc/kman/master.key.cred"]);
  assert.ok(!("User" in unit.Service) && !("Group" in unit.Service), "DynamicUser picks the user");
  assert.equal(one(unit, "Install", "WantedBy"), "multi-user.target");
});

// DynamicUser=yes gives the unit /var/lib/kman as a writable directory and passes the encrypted master key in
// $CREDENTIALS_DIRECTORY. serve sets up kman.yaml and kman.db there on first start.
test("the unit uses state dir and encrypted master key credential", () => {
  const unit = readUnit();
  assert.ok(!("LoadCredential" in unit.Service), "LoadCredential should not pre-mount kman.yaml");
  assert.equal(one(unit, "Service", "ExecStart"), "/usr/bin/kman --node-options=--jitless serve --config-dir %S/kman");
});

// Nothing in the unit may hand the service a way back to root or to write outside its state directory.
test("the unit is sandboxed", () => {
  const unit = readUnit();
  const want = { CapabilityBoundingSet: "", ProtectSystem: "strict", NoNewPrivileges: "yes", PrivateDevices: "yes", LimitCORE: "0" };
  for (const [key, value] of Object.entries(want)) assert.equal(one(unit, "Service", key), value, key);
  assert.deepEqual(one(unit, "Service", "RestrictAddressFamilies").split(/\s+/), ["AF_INET", "AF_INET6", "AF_UNIX"]);
});

const packages = (): Nfpm => only(readGoreleaser().nfpms, "nfpms");

// SPEC §3: a .deb and an .rpm of the released Linux executable, shipping kman.service, the launcher, and safe-mode support.
test("the deb and RPM ship the binary and the unit", () => {
  const p = packages();
  assert.deepEqual([p.formats.toSorted(), p.ids, p.bindir, p.package_name], [["deb", "rpm"], ["kman"], "/usr/lib/kman", "kman"]);
  // deb and rpm have their own naming rules (kman_0.1.0_amd64.deb, kman-0.1.0-1.x86_64.rpm).
  assert.equal(p.file_name_template, "{{ .ConventionalFileName }}");
  const units = p.contents.filter((content) => content.src === unitFile);
  assert.deepEqual(units.map((u) => [u.dst, u.file_info?.mode]), [["/usr/lib/systemd/system/kman.service", 0o644]]);
  assert.deepEqual(
    p.contents.map((c) => [c.dst, c.file_info?.mode]),
    [
      ["/usr/lib/systemd/system/kman.service", 0o644],
      ["/usr/bin/kman", 0o755],
      ["/usr/lib/kman/kman-harden.node", 0o644],
      ["/usr/lib/kman/fast-mode.conf", 0o644],
      ["/usr/share/doc/kman/NOTICE-third-party", 0o644],
      ["/usr/share/doc/kman/kman.spdx.json", 0o644],
    ],
  );
  assert.deepEqual(p.overrides?.deb, { dependencies: ["libc6 (>= 2.28)", "libstdc++6 (>= 5.2)", "libgcc-s1", "libatomic1"] });
  assert.deepEqual(p.overrides?.rpm, { dependencies: ["libc.so.6(GLIBC_2.28)(64bit)", "libstdc++.so.6(GLIBCXX_3.4.21)(64bit)", "libgcc_s.so.1()(64bit)", "libatomic.so.1()(64bit)"] });
});

// SPEC §3: systemd makes the user and the directories when the unit starts, so the packages carry only files.
test("the packages have no scripts and create nothing", () => {
  const p = packages();
  for (const scripts of [p.scripts, p.rpm?.scripts, p.deb?.scripts, p.deb?.triggers]) assert.deepEqual(Object.keys(scripts ?? {}), []);
  for (const [format, override] of Object.entries(p.overrides ?? {})) {
    assert.ok(!("scripts" in override) && !("contents" in override), `${format}: every format ships the same files and no scripts`);
  }
  for (const { dst, type = "" } of p.contents) {
    assert.ok(["", "config", "config|noreplace"].includes(type), `${dst} has type ${type}`);
    assert.doesNotMatch(dst, /^\/(etc|var)\//, "/etc/kman and /var/lib/kman belong to systemd and kman");
  }
});

// The rebuild job compares every rebuilt file with the release, so the packages take their times from the commit and
// the RPM a fixed build host (nfpm defaults to the runner's hostname).
test("the packages are reproducible", () => {
  const p = packages();
  assert.equal(p.mtime, "{{ .CommitDate }}");
  assert.ok(p.rpm?.buildhost && !p.rpm.buildhost.includes("{{"), "rpm.buildhost must be a fixed name");
  for (const { dst, file_info: info } of p.contents) assert.deepEqual([info?.mtime, info?.owner, info?.group], ["{{ .CommitDate }}", "root", "root"], dst);
});

// The release dry run checks every best-effort channel it built, and runs whenever one of their files changes.
test("the dry run checks the documented setup of every package", () => {
  const { paths } = readWorkflow("release-node.yml").on.pull_request as { paths: string[] };
  for (const want of ["packaging/**", "examples/compose/**", "docs/operator-guide/docker.md", "docs/operator-guide/systemd.md"]) assert.ok(paths.includes(want), want);
  assertIncludes(
    scriptOf(readJob("release-node.yml", "package")),
    [
      "sh scripts/doc-steps.sh docs/operator-guide/docker.md compose",
      "dnf install",
      "sh scripts/homebrew-formula.sh",
      "ruby -c",
      "amd64.deb",
      "x86_64.rpm",
    ],
    "the package job",
  );
  assertIncludes(scriptOf(readJob("release-node.yml", "upgrade")), ["server/testing/unit/package.check.ts"], "the upgrade job");
});
