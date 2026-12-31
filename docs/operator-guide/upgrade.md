# Upgrade, rekey and old copies

## Upgrade

An upgrade replaces the binary and restarts kman. There is no automatic downgrade command: read [Downgrade](#downgrade) before upgrading an instance you cannot rebuild.

1. Read the release section of [CHANGELOG](../../CHANGELOG.md).
2. Verify the new release ([Verify a kman release](../verify.md)).
3. Replace the binary and restart:

| Installed with | Upgrade with |
|---|---|
| `install.sh` / `install.ps1` | Run the installer again (`KMAN_VERSION=v0.4.0` pins a tag). |
| Homebrew | `brew upgrade kman` |
| Scoop / winget | `scoop update kman` or `winget upgrade kiranscript.kman` |
| `.deb` or `.rpm` | Install the new package, then `systemctl restart kman`. |
| Docker Compose | `docker compose pull && docker compose up -d`; see [Docker](docker.md#upgrade). |
| Archive | Replace the binary. |

Stop kman with `Ctrl+C` or `SIGTERM` (or `kman service stop`): it stops accepting new requests, waits up to 10 seconds for in-flight requests, flushes pending spend totals to SQLite, and exits cleanly. Then start the new binary.

### What a new version does at startup

- **The database migrates forward once.** When opening an older schema, kman first writes a consistent `VACUUM INTO` snapshot to **`kman.db.pre-<NNNN>`** (`0600`) in the data directory (where `NNNN` is the target schema version, e.g. `kman.db.pre-0004`), keeping the **last two** pre-migration copies. Databases newer than the running binary are refused without modification.
- **Historical migrations.** Migration `0002` backfilled known places and client user-agents; `0003` built 7-day caller rollup buckets; `0004` added the Argon2id operator password (`operator_auth`), persistent dashboard sessions (`dashboard_sessions`), and single-use setup and reset tokens (`setup_tokens`). Large databases log `migrating the database` while backfilling; allow startup to complete.
- **Existing upstreams stay unchanged.** Presets record their version at creation; inspect and apply upstream preset updates explicitly in **Upstreams → Sync preset** (or `POST /admin/v1/upstreams/{ref}/sync`), preserving your upstream id, name, credentials, and price multiplier.
- **Prices update with the binary.** The model price table is bundled in the executable and never fetched at runtime. Upgrading updates built-in pricing while preserving your custom price overrides.
- **Startup config vs runtime settings.** `kman.yaml` settings (listeners, TLS, trusted proxies, key source, retention mode) are read at startup; operational defaults (`default_key_ttl`, `max_key_lifetime`, `learning_period`, `spend_timezone`, `soft_budget_defaults`, `expose_client_addresses`, `update_check`) live in **Settings** (`PATCH /admin/v1/settings`).
- **Automatic retention.** Unless `retention: keep_everything` is set in `kman.yaml`, kman prunes expired events, hourly usage, and delivered alerts at startup and daily (see [Retention](backup.md#retention)).

### Upgrading from the Go release (v0.4.0) to the Node release

The Node.js build ([ADR 0024](../adr/0024-the-server-moves-to-typescript-on-nodejs.md)) keeps the same commands, ports, `kman.yaml`, master key, virtual keys, admin API, and dashboard.

- **No schema migration.** The database stays at schema `0004`. Upstreams, credentials, virtual keys, spend, places, incidents, sessions, and audit entries remain intact, and you can go back to `v0.4.0` if needed.
- **Size increase.** Downloads grow from ~15 MB to ~37–47 MB, and installed size from ~28 MB to ~92–152 MB (container image ~54 MB compressed / ~152 MB unpacked); see [sizes](../releasing.md#sizes-of-the-node-build).
- **Linux system requirements.** Linux builds now require `glibc >= 2.28`, `libstdc++`, `libgcc`, and `libatomic` (declared by `.deb`/`.rpm` and checked by `install.sh`; Homebrew on Linux may need the OS `libatomic` package). musl systems such as Alpine Linux are unsupported natively — use the [Docker image](docker.md). See [System requirements](install.md#system-requirements).
- **Packaged systemd service.** Runs in **safe mode** by default (measured at 32 concurrent streams) to keep `MemoryDenyWriteExecute=yes`; opt in to **fast mode** (128 concurrent streams) with `/usr/lib/kman/fast-mode.conf`. Copied Go units keep starting in safe mode through the `/usr/bin/kman` launcher; see [systemd](systemd.md#upgrading-from-a-go-package).
- **Windows service change.** `kman service` on Windows uses **Task Scheduler** (starting at user log-on) instead of the Windows Service Control Manager. If you ran the Go build as a Windows Service (`--system`), remove it in an Administrator terminal (`kman service uninstall --system`), then install and start the task in your own terminal (`kman service install --config-dir "<dir>"` followed by `kman service start`).

### Going back to the Go version

Because the Node release adds no database schema migration, a data directory used by the Node build opens cleanly in the previous Go release (`v0.4.0`) with all data intact:

1. Stop kman cleanly (`Ctrl+C`, `SIGTERM`, `kman service stop`, `systemctl stop kman`, or `docker compose down`) so pending spend and events flush to SQLite.
2. Reinstall the Go release: run `install.sh` / `install.ps1` with `KMAN_VERSION=v0.4.0`, switch the Docker image tag to `v0.4.0`, or install the `v0.4.0` archive or `.deb`/`.rpm` package.
3. **On `.deb`/`.rpm` systemd systems:** delete `/etc/systemd/system/kman.service.d/fast-mode.conf` if you created it, install the Go package, then run `systemctl daemon-reload` and `systemctl restart kman`. Without the reload, systemd still starts kman with `--node-options`, which the Go binary does not accept.
4. **On Windows:** an existing Task Scheduler task also runs the Go binary; if you need Service Control Manager boot startup again, re-run `kman service install --system` using the Go binary.
5. Verify with `kman version` and open the dashboard (`kman healthcheck` was added after `v0.4.0`).

### Upgrading from v0.3.x

v0.4.0 makes the dashboard the way to operate kman. The CLI keeps only `kman`, `kman serve`, `kman service`, `kman reset-password`, `kman demo`, `kman keygen` and `kman version`.

**First start sets a password.** Migration `0004` adds browser sign-in; the old login links are gone. The first start after the upgrade mints a one-time setup link: plain `kman` opens it in your browser, and `kman serve` (systemd, Docker) logs it. Open it and choose the operator password. If you lose the password later, run `kman reset-password` on the host for a new link.

**Removed commands.** `kman tui`, `kman dashboard`, `kman login`, `kman logout` and `kman scan` are gone with no replacement command; use the dashboard, and a secret scanner such as gitleaks or trufflehog with [the kman rules](scan.md). Every other removed command has a dashboard page and an admin API route. Admin tokens still authenticate `/admin/v1` as a bearer token, so a script can call the API with `curl -H "Authorization: Bearer $KMAN_ADMIN_TOKEN"`:

| v0.3.x command | Dashboard | Admin API |
|---|---|---|
| `kman init` | not needed: `kman` and `kman serve` initialize on first start | |
| `kman key create\|list\|show\|update` | **Keys** | `GET\|POST /admin/v1/keys`, `GET\|PATCH /admin/v1/keys/{id}` |
| `kman key disable\|enable\|revoke\|rotate` | **Keys →** a key | `POST /admin/v1/keys/{id}/disable` (and `/enable`, `/revoke`, `/rotate`) |
| `kman key places\|callers\|clients\|rotations` | **Keys →** a key | `GET /admin/v1/keys/{id}/places` (and `/callers`, `/clients`, `/rotations`) |
| `kman incidents`, `kman incident show\|ack\|resolve\|this-was-me` | **Overview**, **Incidents →** an incident | `GET /admin/v1/incidents[/{id}]`, `POST /admin/v1/incidents/{id}/acknowledge` (and `/resolve`, `/this-was-me`) |
| `kman canary create\|list\|show\|update\|reset` | **Canaries** | `/admin/v1/canaries[/{id}]`, `POST /admin/v1/canaries/{id}/reset` |
| `kman known-source add\|list\|rm` | **Known sources** | `/admin/v1/known-sources[/{id}]` |
| `kman events [--follow]` | **Live feed** | `GET /admin/v1/events`, `GET /admin/v1/events/stream` |
| `kman upstream add\|list\|show\|update\|rm\|sync\|presets` | **Upstreams** | `/admin/v1/upstreams[/{ref}]`, `/admin/v1/upstreams/{ref}/sync`, `GET /admin/v1/presets` |
| `kman credential add\|update\|rm\|compromise` | **Upstreams →** an upstream | `/admin/v1/credentials[/{ref}]`, `POST /admin/v1/credentials/{ref}/compromise` |
| `kman price list\|set\|rm\|import` | **Pricing** | `GET /admin/v1/prices`, `PUT\|DELETE /admin/v1/price-overrides`, `POST /admin/v1/price-overrides/import` |
| `kman channel add\|list\|test\|rm` | **Alerts** | `/admin/v1/channels[/{ref}]`, `POST /admin/v1/channels/{ref}/test` |
| `kman exposure` | **Exposure** | `GET /admin/v1/exposure` |
| `kman audit [export]` | **Audit log** (JSON and CSV export) | `GET /admin/v1/audit` |
| `kman settings get\|set` | **Settings → General** | `GET\|PATCH /admin/v1/settings` |
| `kman admin-token create\|list\|rotate\|revoke` | **Settings → Admin tokens** | `/admin/v1/admin-tokens`, `POST /admin/v1/admin-tokens/{name}/rotate` (and `/revoke`) |
| `kman backup file`, `kman restore file`, `kman prune` | **Settings → Maintenance** | `POST /admin/v1/backup`, `POST /admin/v1/prune` |
| `kman rekey` | **Settings → Maintenance** (online, file key source) | |
| `kman geoip update` | **Settings → GeoIP** | |

Scripts, systemd units and Compose files that ran `kman init` before `kman serve` can drop that step once the master key is supplied from outside.

### Downgrade

Database migrations are forward-only. To downgrade after a migration:

1. Stop kman and restore the previous binary.
2. Move the migrated `kman.db` aside (removing any `kman.db-wal` and `kman.db-shm` beside it) and rename `kman.db.pre-<NNNN>` to `kman.db`.

Changes made after the migration are discarded, and the pre-migration copy opens **only with the master key that wrapped it when created**.

## Back up the data

Take consistent snapshots from **Maintenance → Download backup** in the dashboard or via `POST /admin/v1/backup`, and upload backups in **Maintenance → Restore database** (see [Backup, restore, retention and updates](backup.md)). Backups hold ciphertext only, so back up `master.key` and `kman.yaml` separately from backups.

## Replace the master key

With file-backed master keys (`key_source: file`), rekey both the master key and internal data key **online while kman keeps serving**:

1. Open **Maintenance → Rekey master key** in the dashboard (step-up password confirmation required; also backed by `POST /ui/api/system/rekey`).
2. Provide or generate the replacement master key (`kman keygen`).
3. kman stages the new key file alongside the active one, atomically re-wraps every credential and data key in one SQLite transaction with `secure_delete(ON)`, swaps the live in-memory vault, removes the old key file, and wipes residual SQLite data pages (`audit` action `data_key.rekey`).

For containerized (`env` / mounted read-only secret) and `systemd-creds` deployments, see [Docker](docker.md#replace-the-master-key) and [systemd](systemd.md#replace-the-master-key).

**Old copies keep the old key.** A rekey deletes the old wrapped data key from the live database, so `kman.db` no longer opens under the previous master key. However, **every prior copy of the database** (`kman.db.pre-<NNNN>`, backups, snapshots, copied volumes) still opens with the old master key:

- Keep the old master key only as long as you intentionally retain pre-rekey backups.
- If the old master key leaked, **destroy all pre-rekey backups/copies** and **rotate your real provider API keys at each provider**.
