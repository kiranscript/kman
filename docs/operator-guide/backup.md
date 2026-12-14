# Backup, restore, retention and updates

Manage backups, manual pruning, online database restore, retention status, and opt-in update checks from **Settings → Maintenance** (`/ui/settings/maintenance`) in the dashboard or via the `/admin/v1` API.

## Back up

Download a consistent online snapshot while kman keeps serving from **Settings → Maintenance → Download backup**, or via the [admin API](../admin-api/README.md):

```sh
curl -sfS -X POST "$KMAN_ADMIN_URL/admin/v1/backup" \
  -H "Authorization: Bearer $KMAN_ADMIN_TOKEN" \
  -o "kman-$(date -u +%Y%m%dT%H%M%SZ).db"
```

kman runs SQLite `VACUUM INTO` inside a consistent snapshot without interrupting proxy traffic, sets secure permissions, and logs an audit entry (`backup.create`).

**Backups hold ciphertext only.** Stored credentials stay sealed under the data key wrapped by `master.key`, which is not inside the database:

- A backup opens **only with the master key that wrapped it**. Keep `master.key` and `kman.yaml` backed up **separately** from database backups ([Key sources](key-sources.md)).
- If you later rekey `master.key`, older backups continue opening only under the pre-rekey master key (see [Old copies keep the old key](upgrade.md#replace-the-master-key)).

Backups include virtual keys, spend history, incidents, known places, audit logs, and stored events.

## Restore

Upload and apply a backup **online** in **Settings → Maintenance → Restore database** (`/ui/api/system/restore`, step-up password confirmation required). Before touching the live database, kman validates that:

1. the uploaded file is an undamaged kman SQLite database no newer than the running binary's schema;
2. the active master key unwraps its data key cleanly (rejecting mismatched keys without changing state); and
3. if the backup came from an older schema, forward migrations run cleanly.

kman preserves the replaced database as `kman.db.before-restore` in the data directory (also ciphertext), swaps the restored database into place atomically, reloads in-memory proxy registries and spend trackers, and audits `operator` / `data.restore`. Delete `kman.db.before-restore` once satisfied.

If kman cannot start at all because `kman.db` is missing or damaged, initialize a fresh directory with the **matching `master.key`** (e.g., `KMAN_MASTER_KEY_FILE=... kman serve`), stop or restore online once booted, or replace `kman.db` offline while kman is stopped.

## Retention

Unless disabled in `kman.yaml`, kman automatically prunes high-volume tables at startup and once every 24 hours:

| Data | Kept |
|---|---|
| Events | `retention_events_days` (default 30 days) |
| Hourly usage & rollups | `retention_usage_days` (default 400 days) |
| Delivered alert outbox | `retention_alerts_days` (default 30 days after delivery; failed/pending rows kept) |
| Daily spend | forever |
| Key places | forever |
| Incidents & known sources | forever |
| Audit log | forever (unless explicitly pruned via manual prune with `include_audit`) |

When retention deletes rows, it logs a summary, records an audit entry (`system:retention` / `data.prune`), and runs incremental vacuum to reclaim space. Customize retention windows in **Settings → Runtime settings** (`PATCH /admin/v1/settings`), or turn automatic pruning off at startup in `kman.yaml`:

```yaml
retention: keep_everything
```

## Prune on demand

In **Settings → Maintenance → Prune historical data** (or `POST /admin/v1/prune`), enter a cutoff timestamp (`YYYY-MM-DD` or RFC 3339) to remove older events, hourly usage, and delivered alerts immediately. Enabling **Include audit log** opens the append-only audit guard (`meta.audit_prune_before`) inside the same transaction so older audit rows are removed atomically while preserving the `data.prune` audit record itself. Future timestamps are refused.

## Update checks

kman **never contacts external networks automatically** ([ADR 0008](../adr/0008-no-network-call-unless-configured.md)). Two opt-in mechanisms query `api.github.com` (`User-Agent: kman/<version>`):

- **`kman version --check`** runs a single manual check from the terminal (`--json` outputs structured JSON; development builds report commit metadata alongside the latest release tag).
- **`update_check` setting** (in **Settings** or `update_check: true` in `kman.yaml`, disabled by default) checks once at startup and once daily while running, surfacing availability in the dashboard banner, `GET /admin/v1/update`, and the `kman_update_available` Prometheus metric. Failed checks never interrupt serving.

Standard `HTTPS_PROXY` environment variables apply when configured.
