# Drop operational CLI parity while keeping the admin service mutation path and bearer-token Admin API

Supersedes [ADR 0004](0004-one-mutation-path-nothing-dashboard-only.md) (#247).

ADR 0004 required every dashboard action to mirror an operational CLI subcommand and kept install-level and maintenance workflows (`settings`, `pricing` overrides, `upstream` edits and preset sync, `geoip update`, `admin-token` management, `backup`, `prune`, `restore`, `rekey`, `scan`) out of the dashboard. Maintaining twenty operational CLI subcommands alongside a full browser console splits UI effort, forces CLI command snippets into dashboard confirmations, and conflicts with making the terminal strictly for installation, server lifecycle, and password recovery.

- **The `admin` service stays the single mutation path.** Every durable change to a running kman still runs inside `internal/admin`, commits one database transaction (writing its audit entry and queuing any alert in the same transaction) before updating the in-memory `registry` snapshot. Child keys minted in memory by `sessions` on the proxy listener and `SettleSecrets` housekeeping keep their existing ADR 0004 exceptions.
- **The `/admin/v1/*` Admin API stays bearer-token-only.** Programmatic scripts, CI pipelines, and integration suites continue to authenticate against `/admin/v1/*` exclusively with bearer admin tokens, backed by the generated OpenAPI specification. Dashboard session cookies are never accepted on `/admin/v1/*`.
- **The dashboard shares the `adminapi` route table without cross-transport imports.** `adminapi` exposes a route-table factory that the composition root mounts both at `/admin/v1/*` (bearer-token auth) and at `/ui/api/v1/*` (browser session cookie, CSRF, origin, and step-up elevation middleware), preserving the module boundary between `adminapi` and `dashboard` ([ADR 0006](0006-module-map.md)).
- **Operational CLI parity and operational subcommands are dropped.** The twenty operational subcommands and built-in `kman scan` (replaced by external secret-scanner configs such as `gitleaks` and `trufflehog` matching the [token checksum format](0001-token-format.md)) are removed from the binary.
- **Maintenance workflows move online into `admin` and the dashboard.** Runtime settings, price overrides, upstream/credential CRUD and preset sync, GeoIP downloads with hot reload, admin token management, backup downloads, data pruning, online database restore, and online file-based master-key rekey all run through `admin` and the dashboard, gated by step-up password confirmation where high-risk ([ADR 0022](0022-embedded-react-dashboard-password-auth-and-persistent-sessions.md)). Online `restore` and `rekey` run under write-draining coordination and emit their audit entries in-process while the server remains running; external key sources (`env`, `systemd-creds`, `passphrase`) stay read-only to the server and show host instructions instead of mutating external secret stores.

## Considered options

- **Keep full operational CLI parity alongside the expanded dashboard.** Rejected: maintaining 20 CLI subcommands, flag tables, terminal formatting, and dashboard command snippets slows browser UX work when `/admin/v1/*` and OpenAPI already cover scripting and CI.
- **Drop `/admin/v1/*` too and make kman browser-only.** Rejected: headless automation, CI, and end-to-end tests still require a stable, typed bearer-token HTTP API.
- **Let the dashboard call `/admin/v1/*` over loopback HTTP.** Rejected for the same reason as ADR 0004: it adds a loopback hop and mixes automation tokens with interactive browser sessions, whereas mounting the shared route factory in-process keeps `/admin/v1/*` strictly bearer-only while letting `/ui/api/v1/*` enforce CSRF and step-up rules.

## Consequences

- The CLI shrinks to bootstrap, server lifecycle, and host recovery commands ([ADR 0023](0023-one-command-foreground-launch-to-dashboard.md)).
- Dashboard confirmations no longer display CLI command equivalents.
- Online database restore and online file-based rekey no longer require stopping kman, so restore must drain writes, verify backup integrity against the live master key before modifying live files, retain a pre-restore safety copy, reload in-memory state, and invalidate active dashboard sessions immediately.
- Downstream tickets can expand dashboard capabilities without inventing matching CLI flags for every new workflow.
