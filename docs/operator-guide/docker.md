# Docker and Compose

Multi-arch container images (`linux/amd64`, `linux/arm64`) ship on GHCR with the release executable (`gcr.io/distroless/base-nossl-debian13:nonroot`, user `65532`, plus `libstdc++`, `libgcc_s`, and `libatomic` from `gcr.io/distroless/nodejs26-debian13:nonroot`; ~54 MB compressed / ~152 MB unpacked). The container image is the supported way to run kman on musl systems such as Alpine Linux, and runs in **fast mode** (measured at 128 concurrent streams; see [Safe mode and fast mode](systemd.md#safe-mode-and-fast-mode)). Signatures and provenance attestations verify via `cosign` or `gh` ([Verify a kman release](../verify.md)).

## Compose quickstart

[`examples/compose/compose.yaml`](../../examples/compose/compose.yaml) runs headless `kman serve` behind a mounted master key secret, persisting state on a named volume (`kman-data`) and listening on `8080` (proxy) and `8081` (admin/dashboard):

```sh
curl -fsSLO https://raw.githubusercontent.com/kiranscript/kman/main/examples/compose/compose.yaml
```

Generate the master key on the host, then start the stack:

<!-- compose:begin -->

```sh
docker run --rm ghcr.io/kiranscript/kman keygen > master.key
docker compose up -d
```

<!-- compose:end -->

Read the one-time browser onboarding link from logs (`docker compose logs kman`), open `http://kman.localhost:8081/ui/setup/...` (port-forward `8081` over SSH when running on a remote host; see [Dashboard](dashboard.md)), and complete the setup wizard in your browser.

`master.key` stays on the host beside `compose.yaml` (`0444` inside the container as a Docker secret, outside `/data`). Keep an offline backup of `master.key`; do not delete it.

## Health check

The image's `HEALTHCHECK` runs `kman healthcheck` every 30 seconds, which asks the proxy listener's `/kman/readyz`; `compose.yaml` spells it out, so `docker compose ps` shows `healthy` once kman can serve, and another service can wait for it with `depends_on: { kman: { condition: service_healthy } }`. See [Availability, health checks and break-glass](availability.md).

## Auto-initialization in containers

Inside a container, `kman serve` never creates an ephemeral master key on container-local storage (since losing the container would wipe the key). Supply the key in one of two ways:

- **Mounted file (`KMAN_MASTER_KEY_FILE`):** recommended (as in `compose.yaml`), mounted outside `/data`.
- **Environment variable (`KMAN_MASTER_KEY`):** supported for managed container orchestrators where file secrets are unavailable (note orchestrator inspection APIs can expose process environment variables).

Both auto-initialize `/data/kman.db` and `kman.yaml` automatically on first boot. Set `allow_plain_http: true` (or `KMAN_ALLOW_PLAIN_HTTP=1`) when terminating TLS in front of the admin listener inside a private Docker bridge network, and configure `dashboard.url` and `trusted_proxies` / `dashboard.trusted_proxies` when behind Caddy or nginx ([TLS and reverse proxies](tls.md)).

## Backups and automation

Use the [dashboard](dashboard.md) **Maintenance** page or an admin token (`kma_…`) against `http://127.0.0.1:8081/admin/v1`:

```sh
curl -sfS -X POST http://127.0.0.1:8081/admin/v1/backup \
  -H "Authorization: Bearer $KMAN_ADMIN_TOKEN" \
  -o kman-backup.db
```

## Upgrade

Pull the new tag and recreate the container; startup runs any forward schema migration automatically after taking a `kman.db.pre-<NNNN>` snapshot inside `/data`:

```sh
docker compose pull && docker compose up -d
```

## Replace the master key

When `master.key` is mounted read-only (`/run/secrets/master_key`), generate a replacement key on the host (`docker run --rm ghcr.io/kiranscript/kman keygen > master.key.next`), mount it writable at `/config/master.key` (or copy it over a writable key file location), run **Maintenance → Rekey master key** (or `POST /ui/api/system/rekey`), and restart with the new `master.key` secret mounted (see [Old copies keep the old key](upgrade.md#replace-the-master-key)).
