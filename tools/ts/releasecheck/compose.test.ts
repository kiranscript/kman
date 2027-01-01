import assert from "node:assert/strict";
import { test } from "node:test";
import { readYAML, slug } from "./repo.ts";

type Service = {
  image: string;
  command: string[];
  read_only: boolean;
  environment: Record<string, unknown>;
  secrets: { source: string; target?: string }[];
  volumes: string[];
  tmpfs: string[];
  ports: string[];
  cap_drop: string[];
  security_opt: string[];
  healthcheck: { test: string[] };
};

type Compose = { services: Record<string, Service>; secrets: Record<string, { file: string }>; volumes: Record<string, unknown> };

function readCompose(): Compose & { kman: Service } {
  const compose = readYAML("examples/compose/compose.yaml") as Compose;
  assert.deepEqual(Object.keys(compose.services), ["kman"]);
  return { ...compose, kman: compose.services.kman };
}

// SPEC §3: the key is a secret, mounted where KMAN_MASTER_KEY_FILE points, from the master.key that kman keygen wrote
// next to compose.yaml.
test("compose mounts the key as a secret", () => {
  const { kman, secrets } = readCompose();
  assert.equal(kman.secrets.length, 1);
  const [{ source, target }] = kman.secrets;
  assert.equal(kman.environment.KMAN_MASTER_KEY_FILE, target ?? `/run/secrets/${source}`);
  assert.equal(secrets[source].file, "./master.key");
});

// SPEC §3: the data directory is on a volume and the root filesystem is read-only. The image is distroless, so a named
// volume starts owned by UID 65532 only when it is mounted on a directory the image already has: the nonroot home,
// which holds kman's default config and data directories.
test("compose keeps the data on a volume and the root read only", () => {
  const { kman, volumes } = readCompose();
  assert.equal(kman.read_only, true);
  const named = kman.volumes.find((volume) => volume.split(":")[1] === "/home/nonroot")?.split(":")[0];
  assert.ok(named && named in volumes, `volumes = ${kman.volumes.join(", ")}, want a named volume on /home/nonroot`);
  assert.ok(kman.tmpfs.includes("/tmp"), "SQLite's temporary files need /tmp on a read-only root");
  assert.deepEqual(kman.cap_drop, ["ALL"]);
  assert.ok(kman.security_opt.includes("no-new-privileges:true"));
  assert.ok(kman.image.startsWith(`ghcr.io/${slug}`), kman.image);
  assert.deepEqual(kman.command, ["serve"]);
});

// SPEC §3 and invariant 8: admin is published on host 127.0.0.1:8081 only, and so is the proxy. Inside the container
// kman listens on every interface, so the port mappings are what keeps it off the network, and auto-init writes those
// settings explicitly.
test("compose publishes on host loopback only", () => {
  const { kman } = readCompose();
  assert.ok(kman.ports.includes("127.0.0.1:8081:8081") && kman.ports.includes("127.0.0.1:8080:8080"), kman.ports.join(", "));
  assert.deepEqual(kman.ports.filter((port) => !port.startsWith("127.0.0.1:")), []);
  const { KMAN_PROXY_LISTEN: proxy, KMAN_ADMIN_LISTEN: admin, KMAN_ALLOW_PLAIN_HTTP: plain } = kman.environment;
  assert.deepEqual([proxy, admin, String(plain)], ["0.0.0.0:8080", "0.0.0.0:8081", "true"]);
});

// #285: a dependent service can wait on kman with depends_on: condition: service_healthy.
test("compose checks that kman is ready", () => {
  assert.deepEqual(readCompose().kman.healthcheck.test, ["CMD", "/usr/bin/kman", "healthcheck"]);
});
