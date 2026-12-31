# The dashboard

The dashboard is kman's embedded web interface (React SPA bundled inside the kman executable: no separate Node install or UI service, no CDN, strict CSP, and works offline). Everything day-to-day and maintenance lives here: onboarding, virtual keys and policy preview, incidents, canary keys, known sources, live request feed, audit log, alert channels, upstreams and credentials, model pricing overrides, runtime settings, admin tokens, sessions, GeoIP updates, database backups/pruning/restore, and online master-key rekeying.

Want to explore it first with synthetic data? [Try `kman demo`](#try-it-first-kman-demo).

## Launching and signing in

Run:

```sh
kman
```

- **First run:** `kman` automatically initializes `kman.yaml`, `master.key`, and the SQLite store (when needed), starts the proxy and dashboard server in the foreground, logs and prints a **one-time setup link** (`/ui/setup/<token>`), and opens your default browser (`kman --no-open` prints the URL instead).
- **Onboarding wizard:** the setup link opens a four-step browser wizard to set the operator password, add your first upstream & credential, create your first virtual key (with copyable `curl` / OpenAI / Anthropic SDK snippets), and optionally add an alert channel.
- **Already running or configured:** running `kman` again opens `/ui/` of your running local server in the browser and exits cleanly without a port conflict. Once an operator password is set, sign in with that password at `/ui/login`.

The dashboard is served on the admin listener, at `http://kman.localhost:8081` by default. `kman.localhost` resolves locally to loopback so its session cookies stay isolated from other apps running on `localhost`. Chrome, Edge, Firefox, and Safari 26+ work directly; for older Safari versions, set `dashboard.url: http://localhost:8081` (see [Turning it off, or moving it](#turning-it-off-or-moving-it)).

### Over SSH or headless servers (`kman serve`)

For servers and containers, run headless:

```sh
kman serve
```

On first boot, `kman serve` prints the one-time setup link (`url=http://kman.localhost:8081/ui/setup/...`) to its logs. Open an SSH local port forward carrying both IPv4 and IPv6 loopbacks:

```sh
ssh -o ExitOnForwardFailure=yes -L 127.0.0.1:8081:127.0.0.1:8081 -L "[::1]:8081:127.0.0.1:8081" user@host
```

Then open the logged `/ui/setup/...` URL in your local browser.

### Resetting a forgotten operator password

If you lock yourself out or forget the operator password, run on the host machine:

```sh
kman reset-password
```

It unlocks the database using the local master key, invalidates existing sessions, and mints a fresh one-time browser link to set a new password.

## Password auth, sessions, and step-up checks

- **Argon2id password storage & login throttling:** the operator password hash is stored in SQLite (`operator_auth`) using Argon2id, with progressive login backoff after failed attempts.
- **Persistent, revocable sessions:** signed browser sessions (`__Host-kman_session_<port>` / `kman_session_<port>`, `HttpOnly`, `SameSite=Strict`) are stored hashed in SQLite (`dashboard_sessions`), so sessions **survive server restarts** (up to 12h idle / 7d max lifetime, or 30d with **Remember me**). Under **Settings → Security**, you can inspect active sessions and revoke any session (or sign out everywhere).
- **CSRF & origin isolation:** every mutating `/ui/api/*` request validates same-origin CSRF checks (`Sec-Fetch-Site` / `Origin`), and the browser host header is restricted to `kman.localhost:<port>` (or configured `dashboard.url`).
- **Step-up confirmation:** high-risk operations (online database restore, online file-based master-key rekey, changing your operator password, minting/rotating/revoking admin tokens, updating/syncing/deleting upstreams, updating/deleting credentials, downloading backups, and pruning data) require confirming your operator password (held for a 5-minute step-up window).

## What the dashboard covers

- **Overview & Incidents (`/ui/`, `/ui/incidents`):** spend/request charts, open incidents sorted by severity, guided incident checklist (**Acknowledge**, **Was this me?**, **Disable/Rotate/Revoke key**, **Compromise credential**, **Resolve**), keys at risk (**Exposure findings**), and missing-price prompts.
- **Keys & Policy Editor (`/ui/keys`, `/ui/canaries`, `/ui/known-sources`):** create/disable/enable/rotate/revoke virtual keys (dashboard-created keys start with a $5 default daily cap you can adjust), edit policies with **Policy Preview** against the last 7 days of requests and optimistic `if_revision` concurrency checks, plant canary keys, and manage known sources.
- **Live feed & Audit (`/ui/feed`, `/ui/audit`):** live SSE request feed with pause and filters, plus searchable and exportable audit log showing both browser-session actors and bearer admin token actors.
- **Alerts, Upstreams, Credentials & Pricing (`/ui/alerts`, `/ui/upstreams`, `/ui/pricing`):** add/test/remove Slack and webhook channels, full CRUD and preset sync for upstreams and credentials (including one-step leaked credential replacement), built-in model prices, and custom price overrides.
- **Settings, Security, GeoIP & Maintenance (`/ui/settings/general`, `/ui/settings/tokens`, `/ui/settings/security`, `/ui/settings/geoip`, `/ui/settings/maintenance`):** runtime settings (default key TTL, max lifetime, learning period, spend timezone, soft budget defaults, retention days, `expose_client_addresses`, opt-in update check), admin tokens (`kma_…` for CI/scripts), active sessions, one-click GeoIP download/hot reload, consistent SQLite backups, manual pruning, online backup restore, and online master-key rekeying.

## Turning it off, or moving it

The dashboard is enabled by default whenever the admin listener is a TCP address. In `kman.yaml`:

```yaml
dashboard: false            # serve no dashboard at all
```

Or customize origin and trusted reverse proxies:

```yaml
dashboard:
  url: https://kman.example.com   # the origin you open it at
```

- `dashboard.url` must be an origin with no path (`https://…`, or `http://…` only for a loopback host). Set it behind a [reverse proxy](tls.md) or when terminating TLS on the admin listener.
- `dashboard.trusted_proxies` lists proxy CIDRs/IPs trusted to supply `X-Forwarded-For` for dashboard audit events and sessions; leave empty when not behind a proxy so spoofed forwarded headers are ignored.
- When `admin_listen` is a Unix socket, set `dashboard_listen: 127.0.0.1:8082` (plus optional `tls.dashboard`) to expose the UI over TCP.
- On loopback addresses, kman binds both `127.0.0.1` and `[::1]` and refuses to start if another process holds one of them (unless `dashboard: false`).

Security guarantees for the browser session, CSP, and origin binding are documented in [ADR 0022](../adr/0022-embedded-react-dashboard-password-auth-and-persistent-sessions.md) and [the threat model](../../THREAT-MODEL.md#dashboard).

## Try it first: `kman demo`

```sh
kman demo
```

`kman demo` starts an isolated **throwaway install** with an embedded mock upstream and synthetic traffic, and opens its dashboard:

- Uses a temporary directory and ephemeral master key; ignores `KMAN_ADMIN_URL`, `KMAN_ADMIN_TOKEN`, and existing config/data directories (refuses `--config-dir`).
- Keeps everything local: zero outbound network calls.
- Pre-seeded with a fired canary key, a new country/ASN/network incident, a new client incident, and spend/request history so you can practice answering leaks immediately.
- Press `Ctrl+C` to stop and clean up the temporary install (`kman demo --print-link` prints the URL instead of opening a browser).
