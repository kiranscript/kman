// Country locks and GeoIP databases in the built executable: what it starts with, and what it refuses to.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { databaseOf } from "../../testing/golden.ts";
import { adoptOpenAI, install, serve, type Install } from "../../testing/install.ts";
import { exe, run, cleanEnv } from "../../testing/kman.ts";
import { adminToken, request } from "../../testing/dashboard.ts";

const go = process.env["KMAN_GO_BIN"];
const nowhere = { host: "127.0.0.1", port: 1, tls: false };
const good = "IPv6 with records of 28 bits";

type Setup = (home: Install, file: (name: string, database: string) => string, configure: (lines: string) => void) => void;

const lock = (...policies: string[]): Setup => (home) => void adoptOpenAI(home, nowhere, ...policies);
const online = (home: Install, databases: Record<string, string>, ...markers: string[]) => {
  const dir = path.join(home.data, "geoip");
  fs.mkdirSync(dir);
  for (const [name, database] of Object.entries(databases)) fs.writeFileSync(path.join(dir, name), databaseOf(database));
  for (const marker of markers) fs.writeFileSync(path.join(dir, marker), "online\n");
};

// Installs that kman refuses to start.
const refused: [what: string, setup: Setup, says: RegExp][] = [
  ["a country lock and no database", lock('{"allowed_countries":["US"]}'), /^kman serve: these keys are locked to countries, and kman\.yaml sets no geoip country_db to check them against: \w{8}\. Download GeoIP databases in Settings -> GeoIP \(\/ui\/settings\/geoip\) \(or set geoip\.country_db\), or remove the country lock$/m],
  ["country locks and a database of ASNs", (home, file, configure) => {
    adoptOpenAI(home, nowhere, '{"allowed_countries":["US"]}', "{}", '{"allowed_countries":["DE"],"allowed_cidrs":["10.0.0.0/8"]}');
    configure(`asn_db: ${file("asn.mmdb", good)}`);
  }, /against: (\w{8}), (?!\1)\w{8}\. Download/],
  ["a database that is not there", (home, _file, configure) => configure(`country_db: ${path.join(home.dir, "none.mmdb")}`), /^kman serve: geoip: (.*none\.mmdb) is not a GeoIP database kman can read: open \1: no such file or directory: download the GeoIP databases in Settings -> GeoIP \(\/ui\/settings\/geoip\), or supply your own \.mmdb files$/m],
  ["an ASN database that is not there", (home, file, configure) => configure(`country_db: ${file("country.mmdb", good)}\n  asn_db: ${path.join(home.dir, "none.mmdb")}`), /^kman serve: geoip: .*none\.mmdb is not a GeoIP database/m],
  ["a file that is no database", (_home, file, configure) => configure(`country_db: ${file("text.mmdb", "a text file")}`), /^kman serve: geoip: .*text\.mmdb is not a GeoIP database kman can read: error opening database: invalid MaxMind DB file$/m],
  ["an empty file", (_home, file, configure) => configure(`country_db: ${file("empty.mmdb", "an empty file")}`), /: file is empty$/m],
  ["a database of a later format", (_home, file, configure) => configure(`country_db: ${file("later.mmdb", "format 3")}`), /: unsupported binary format major version: 3$/m],
  ["a database cut short", (_home, file, configure) => configure(`country_db: ${file("short.mmdb", "more nodes than the file holds")}`), /: the MaxMind DB contains invalid metadata$/m],
  ["a downloaded database that is broken", (home) => online(home, { "dbip-country-lite.mmdb": "a text file" }, ".online-country"), /^kman serve: geoip: .*dbip-country-lite\.mmdb is not a GeoIP database/m],
  ["a country lock and a download nobody finished", (home) => {
    lock('{"allowed_countries":["US"]}')(home, () => "", () => {});
    online(home, { "dbip-country-lite.mmdb": good });
  }, /^kman serve: these keys are locked/m],
];

function prepared(t: TestContext, setup: Setup): Install {
  const home = install(t, "v0.4.0.db");
  const file = (name: string, database: string) => {
    const at = path.join(home.dir, name);
    fs.writeFileSync(at, databaseOf(database));
    return at;
  };
  setup(home, file, (lines) => fs.appendFileSync(path.join(home.config, "kman.yaml"), `geoip:\n  ${lines}\n`));
  return home;
}

const start = (home: Install, file: string) => run(file, ["serve", "--config-dir", home.config], { env: cleanEnv(home.env) });

for (const [what, setup, says] of refused) {
  test(`kman does not start with ${what}`, async (t) => {
    const home = prepared(t, setup);
    const { code, stderr } = await start(home, exe);
    assert.equal(code, 1, stderr);
    assert.match(stderr, says);
    assert.doesNotMatch(stderr, /listening/);
    if (go) {
      // Windows' own words for a missing file are Go's, and kman's are the same everywhere.
      const last = (text: string) => text.trimEnd().split("\n").at(-1)!.replace("The system cannot find the file specified.", "no such file or directory");
      assert.equal(last(stderr), last((await start(home, go)).stderr), "as Go says it");
    }
  });
}

// What a policy can be set to, by what databases there are.
const countries = async (t: TestContext, setup: Setup, file = exe) => {
  const kman = serve(t, prepared(t, setup), [], file);
  const address = await kman.address("admin");
  const headers = { Authorization: `Bearer ${await adminToken(kman, address)}` };
  const make = async (policy: object) => {
    const { status, body } = await request(address, "/admin/v1/keys", { method: "POST", headers, body: { upstream: "openai", policy } });
    const { key, error } = JSON.parse(body) as { key?: { policy: unknown }; error?: { message: string } };
    return [status, key ? key.policy : error!.message];
  };
  return [await make({ allowed_countries: ["us", "DE"] }), await make({ allowed_countries: ["USA"] }), await make({ allowed_cidrs: ["10.0.0.0/8"] })];
};

const databases: [what: string, setup: Setup, locks: boolean][] = [
  ["no database", () => {}, false],
  ["a country database", (_home, file, configure) => configure(`country_db: ${file("country.mmdb", good)}`), true],
  ["one file for both", (_home, file, configure) => configure(`country_db: ${file("both.mmdb", good)}\n  asn_db: ${file("both.mmdb", good)}`), true],
  ["a database of ASNs", (_home, file, configure) => configure(`asn_db: ${file("asn.mmdb", good)}`), false],
  ["databases that were downloaded", (home) => online(home, { "dbip-country-lite.mmdb": good, "dbip-asn-lite.mmdb": good }, ".online-country", ".online-asn"), true],
  ["a download that left no file", (home) => online(home, {}, ".online-country"), false],
];

for (const [what, setup, locks] of databases) {
  test(`with ${what} a country lock is ${locks ? "kept" : "refused where it is set"}`, async (t) => {
    const [ours, theirs] = await Promise.all([countries(t, setup), go && countries(t, setup, go)]);
    const [lock, bad, networks] = ours;
    if (locks) assert.deepEqual(lock, [201, { allowed_countries: ["US", "DE"] }]);
    else assert.match(String(lock), /^400,the policy: allowed_countries needs a GeoIP country database, and this kman has none: download GeoIP databases in Settings -> GeoIP \(\/ui\/settings\/geoip\) \(or set geoip\.country_db in kman\.yaml and restart kman\), then set the policy again$/);
    assert.match(String(bad), /^400,.*USA/);
    assert.deepEqual(networks, [201, { allowed_cidrs: ["10.0.0.0/8"] }]);
    if (theirs) assert.deepEqual(ours, theirs, "as Go answers");
  });
}
