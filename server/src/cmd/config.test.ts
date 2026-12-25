import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { tempDir, write } from "../../testing/files.ts";
import { configFile, configText, fullConfig, loadConfig, type FirstConfig } from "./config.ts";

// testdata/config.json has Go's answer to each file: what it says, or nothing when it accepts the file.
type Case = { name: string; yaml: string; says: string };
const cases = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "testdata", "config.json"), "utf8")) as Case[];
const posix = { skip: process.platform === "win32" && "the paths in the cases are not absolute there" };

test("every kman.yaml is accepted, or refused with the same words, as by Go's kman", posix, (t) => {
  const dir = tempDir(t);
  for (const { name, yaml, says } of cases) {
    const file = write(dir, configFile, yaml);
    let said = "";
    try {
      loadConfig(file, {});
    } catch (err) {
      said = (err as Error).message.replace(`${file}: `, "");
    }
    // Text that is no YAML at all is refused in the words of the parser, which names the line.
    if (says.startsWith("yaml: line ")) assert.match(said, /^yaml: line \d+: ./, name);
    else assert.equal(said, says, name);
  }
});

const go = process.env["KMAN_GO_BIN"];
test("the recorded answers are Go's", { skip: !go && "set KMAN_GO_BIN to a kman built with go build", timeout: 60_000 }, async (t) => {
  const root = tempDir(t);
  await Promise.all(
    cases.map(async ({ name, yaml, says }, i) => {
      const dir = path.join(root, String(i));
      fs.mkdirSync(dir);
      const file = write(dir, configFile, yaml);
      // It reads kman.yaml, and then finds no database in the directory the file names.
      const said = await new Promise<string>((resolve) => execFile(go!, ["serve", "--allow-debug", "--config-dir", dir], { env: { HOME: dir } }, (_, _stdout, stderr) => resolve(stderr)));
      if (says === "") assert.match(said, /holds no kman database/, name);
      else assert.equal(said, `kman serve: ${file}: ${says}\n`, name);
    }),
  );
});

const full = `
data_dir: /var/lib/kman
key_source: file
master_key_file: /etc/kman/master.key
allow_key_in_data_dir: yes
proxy_listen: 0.0.0.0:8080
admin_listen: unix:/run/kman/admin.sock
allow_plain_http: true
tls:
  proxy: &pair
    cert_file: /c.pem
    key_file: /k.pem
  dashboard:
    <<: *pair
    key_file: /other.pem
metrics_listen: 127.0.0.1:9090
trusted_proxies: [10.0.0.0/8, 192.0.2.7]
retention: keep_everything
update_check: on
geoip:
  country_db: /var/lib/geo.mmdb
dashboard:
  url: https://kman.example.com
  trusted_proxies:
    - 127.0.0.1
dashboard_listen: 0.0.0.0:8443
`;

test("each setting is read into its place", posix, (t) => {
  const [none, pair] = [{ cert_file: "", key_file: "" }, { cert_file: "/c.pem", key_file: "/k.pem" }];
  assert.deepEqual(loadConfig(write(tempDir(t), configFile, full), {}), {
    data_dir: "/var/lib/kman",
    key_source: "file",
    master_key_file: "/etc/kman/master.key",
    allow_key_in_data_dir: true,
    proxy_listen: "0.0.0.0:8080",
    admin_listen: "unix:/run/kman/admin.sock",
    allow_plain_http: true,
    tls: { proxy: pair, admin: none, dashboard: { ...pair, key_file: "/other.pem" } },
    metrics_listen: "127.0.0.1:9090",
    trusted_proxies: ["10.0.0.0/8", "192.0.2.7"],
    retention: "keep_everything",
    update_check: true,
    geoip: { country_db: "/var/lib/geo.mmdb", asn_db: "", source: "" },
    dashboard: { url: "https://kman.example.com", trusted_proxies: ["127.0.0.1"], disabled: false },
    dashboard_listen: "0.0.0.0:8443",
  });
});

const first: FirstConfig = { data_dir: "/var/lib/kman", key_source: "file", master_key_file: "/etc/kman/master.key", proxy_listen: "127.0.0.1:0", admin_listen: "[::1]:8081", allow_plain_http: false };

test("what kman writes on its first start, it reads back", posix, (t) => {
  const dir = tempDir(t);
  for (const config of [first, { ...first, data_dir: "/var/lib/it's: kman #1", master_key_file: "/~", allow_plain_http: true }, { ...first, key_source: "env", master_key_file: "" }]) {
    assert.deepEqual(loadConfig(write(dir, configFile, configText(config)), {}), fullConfig(config));
  }
  assert.equal(
    configText({ ...first, admin_listen: "0.0.0.0:8081", allow_plain_http: true }),
    `# kman configuration. kman serve reads it once, at startup.
data_dir: /var/lib/kman
key_source: file
master_key_file: /etc/kman/master.key
proxy_listen: 127.0.0.1:0
admin_listen: 0.0.0.0:8081
allow_plain_http: true
`,
  );
});

test("the environment names the key file of the file source, and the GeoIP source", posix, (t) => {
  const env = { KMAN_MASTER_KEY_FILE: "/run/secrets/key", KMAN_GEOIP_SOURCE: "https://geo.example.com/" };
  const load = (config: FirstConfig) => loadConfig(write(tempDir(t), configFile, configText(config)), env);
  const { master_key_file, geoip } = load({ ...first, master_key_file: "" });
  assert.deepEqual([master_key_file, geoip.source], ["/run/secrets/key", "https://geo.example.com/"]);
  assert.equal(load({ ...first, key_source: "env", master_key_file: "" }).master_key_file, "");
});

test("a file that is missing or not text is refused", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, configFile);
  assert.throws(() => loadConfig(file, {}), { message: `${file} does not exist: start kman or kman serve to initialize it` });
  assert.throws(() => loadConfig(write(dir, configFile, new Uint8Array([0x61, 0xff])), {}), { message: `${file}: yaml: invalid UTF-8` });
});
