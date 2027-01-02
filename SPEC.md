# kman v1 (solo tier): specification

kman is a self-hosted proxy that holds real upstream API keys and hands apps virtual keys that can be limited, watched, and killed, so a leaked key is worth less and is easy to contain. It is a fresh-code rebuild that supersedes [keman](https://github.com/kiranscript/keman). This document is what gets built.

## How to read this

- **Terms** are defined in [`GLOSSARY.md`](GLOSSARY.md) and used exactly. A bold term below is a glossary term.
- **Hard decisions** live in the ADRs under [`docs/adr/`](docs/adr/). This spec states what each one means for the build in a line or two and links to it. The ADR wins if the two ever disagree.
- **Why** lives in the decision tickets on [the map](https://github.com/kiranscript/kman/issues/1). They are history: where a ticket comment and this spec disagree, **this spec wins**. Every disagreement found while assembling it is listed in [Consistency fixes](#consistency-fixes).
- **Requirements** are bullets. "Must" and "never" are tested; each milestone's [done criteria](#milestones-done-criteria-and-build-order) name the tests.
- The [dashboard prototype](https://github.com/kiranscript/kman/tree/prototype/dashboard) (`internal/dashboard/prototype/index.html`, variant B) is the visual reference for M3. It is never merged.

## Contents

1. [Invariants](#1-invariants)
2. [Architecture](#2-architecture)
3. [Install, first run, and configuration](#3-install-first-run-and-configuration)
4. [Tokens and virtual keys](#4-tokens-and-virtual-keys)
5. [Upstreams, presets, credentials, and secrets](#5-upstreams-presets-credentials-and-secrets)
6. [The proxy](#6-the-proxy)
7. [Policy](#7-policy)
8. [Spend and pricing](#8-spend-and-pricing)
9. [Events and alerts](#9-events-and-alerts)
10. [Detection and incidents](#10-detection-and-incidents)
11. [Realtime](#11-realtime)
12. [Admin API and CLI](#12-admin-api-and-cli)
13. [Dashboard](#13-dashboard)
14. [Storage](#14-storage)
15. [Release and supply chain](#15-release-and-supply-chain)
16. [Docs](#16-docs)
17. [Testing and quality gates](#17-testing-and-quality-gates)
18. [Milestones: done criteria and build order](#milestones-done-criteria-and-build-order)
19. [Later, and out of scope](#later-and-out-of-scope)
20. [Consistency fixes](#consistency-fixes)
21. [Handoff](#handoff)

## 1. Invariants

These hold in every milestone. Each has a test.

1. **The master key never lives in the data directory.** kman refuses to start otherwise ([ADR 0003](docs/adr/0003-master-key-outside-the-data-dir.md)).
2. **Every change to a running kman goes through the admin API's service layer**, is one store transaction, and is audited with its **actor**. Nothing is dashboard-only ([ADR 0004](docs/adr/0004-one-mutation-path-nothing-dashboard-only.md), superseded in part by [ADR 0020](docs/adr/0020-drop-cli-parity-keep-admin-service-and-bearer-api.md) and [ADR 0022](docs/adr/0022-embedded-react-dashboard-password-auth-and-persistent-sessions.md)). Child keys and `SettleSecrets` / retention housekeeping are the explicit exceptions.
3. **A credential is never shown to an app, an operator, a log, an event, an alert, or a metric** after it is entered. Virtual-key secrets and admin tokens are shown once, at creation.
4. **Capped or allowlisted keys never forward an unmetered request.**
5. **The request path takes no locks** and reads an immutable snapshot ([ADR 0006](docs/adr/0006-module-map.md), amended by [ADR 0024](docs/adr/0024-the-server-moves-to-typescript-on-nodejs.md)).
6. **kman makes no network call the operator didn't configure or ask for** ([ADR 0008](docs/adr/0008-no-network-call-unless-configured.md)).
7. **Price data changes only with a release or an audited price override** ([ADR 0007](docs/adr/0007-price-data-ships-with-releases.md)).
8. **No listener is public by default.** Both bind to loopback (`127.0.0.1`, and `[::1]` too where the dashboard is served). Plain HTTP on a non-loopback admin or dashboard address is refused unless explicitly enabled, and the dashboard never signs a browser in over plain HTTP to a name that is not loopback ([ADR 0016](docs/adr/0016-the-dashboard-signs-in-on-its-own-host-name-and-its-sessions-end-when-kman-stops.md)).

## 2. Architecture

The server is written in TypeScript on Node.js ([ADR 0024](docs/adr/0024-the-server-moves-to-typescript-on-nodejs.md)) and ships as one self-contained single-file executable bundling the pinned Node.js runtime (`server/package.json`, `server/node-runtime.json`). Modules live as folders under `server/src/`, with the composition root in `server/src/main.ts`, `cmd/`, and `run/`, and the import rule enforced by `server/gates/imports.ts` ([ADR 0006](docs/adr/0006-module-map.md)).

One process runs two main threads that share no memory, plus a dedicated backup worker thread (`server/src/run/gateway-thread.ts`, `control-thread.ts`, `backup-thread.ts`, `messages.ts`):

- **Gateway thread** (main thread): owns the proxy listener, immutable registry snapshot, limiter, spend reservations, and live credentials. It does no database work, so dashboard queries and backups cannot delay proxied requests.
- **Control thread** (worker thread): owns the SQLite database, `admin`, `detect`, `alerts`, and the admin and dashboard listeners. A mutation commits its store transaction, sends the new snapshot to the gateway thread, and returns only after the gateway acknowledges it.
- **Backup worker thread**: runs online SQLite backups so they do not stall revocations or control requests.

The same executable runs in two modes:

- **Fast mode** (V8 JIT compiler enabled): default everywhere outside the packaged Linux systemd unit (`kman`, `kman serve`, `kman service`, Docker, macOS, Windows), and an explicit opt-in there via `/usr/lib/kman/fast-mode.conf`. Measured at **128 concurrent streams**.
- **Safe mode** (`--node-options=--jitless`, V8 JIT compiler disabled): default in the packaged Linux systemd unit so `MemoryDenyWriteExecute=yes` remains enforced (its `kman-harden.node` add-on ships only in `.deb`/`.rpm` packages). Measured at **32 concurrent streams**.

| Module | Interface | Owns |
|---|---|---|
| `gateway` | Node HTTP/HTTPS handler for the proxy listener | The pipeline: authenticate → policy → limit → reserve → forward → settle → emit. Header stripping, redirect blocking, a bounded body buffer. |
| `profiles` | `Profile` | OpenAI, Anthropic, and generic profiles; presets as data. |
| `policy` | `evaluate(facts, policy)`, pure | Allowlists, locks (`allowed_cidrs`, `allowed_countries`; each lock that is set must hold), model rules, the unmetered rule, and the `.mmdb` GeoIP reader (files only, no network). |
| `limiter` | `allow(key)`, `allowInvalid(ip)` | RPM limits and invalid-key throttling, in bounded LRU memory. |
| `meter` | `reserve`, `settle`, `spend` | All spend: counters, periods, increment flushes, fail-closed. |
| `pricing` | `estimate`, `cost` | The **price table** and **price overrides**. |
| `registry` | `lookup(keyID)`, `apply(change)` | The immutable snapshot, replaced by message from the control thread, and its generation. |
| `vault` | `seal`, `open`, `rekey` | Envelope encryption, wipeable credential byte buffers, four key-source adapters, and process hardening (`node:ffi` in fast mode, `kman-harden.node` in safe mode). |
| `store` | `do(tx => ...)`, typed repos | `node:sqlite` (`DatabaseSync`), migrations, typed errors. |
| `events` | `EventPipeline`, `Bus` | A bounded queue with a priority lane, and fan-out. |
| `detect` | `Engine` | Baselines, location and retired-secret rules, canary detections, incidents. |
| `alerts` | `alertAudit(tx, entry)`, `urgent`, `wake` | The persisted outbox, retries, Slack/webhook senders, and warning producers: soft-budget crossings and projections, expiry, and refused credentials. |
| `admin` | one command per operation | Store transaction → snapshot publish + gateway ack → audit entry; browser auth, persistent sessions, step-up, system maintenance, shared schema definitions (`schema.ts`). |
| `adminapi`, `dashboard` | transports over `admin` | Typed bearer `/admin/v1` + OpenAPI 3.1; embedded React/TS SPA (`web/` -> `internal/dashboard/spadist/`, carried as SEA assets `ui/<path>`) + `/ui/api/*`. |
| `token` | token formats, HTTP/JSON/log/time helpers | A leaf: the token types shared by every module, and minting and parsing per ADR 0001. It imports no other module. |

Import rule (`server/gates/imports.ts`): transports (`adminapi`, `dashboard`) import only `admin` (plus `token`) and never each other. `admin` imports `store`, `registry`, `vault`, `events`, and `token`. `gateway` imports `registry`, `policy`, `limiter`, `meter`, `vault`, `profiles`, `events`, and `token`, and never `admin`. `detect` imports `store`, `policy`, and `token`. `alerts` imports `store`, `events`, and `token`. Nothing imports a transport or the composition root (`main.ts`, `cmd/`, `run/`). `token` is a leaf importing no other module. Type-only imports count toward the rule. `sessions` (realtime) is deferred until M4.

## 3. Install, first run, and configuration

**Platforms and channels** ([onboarding](https://github.com/kiranscript/kman/issues/23), [release](https://github.com/kiranscript/kman/issues/24), [ADR 0023](docs/adr/0023-one-command-foreground-launch-to-dashboard.md)):
- First-class: self-contained release executables bundling the pinned Node.js runtime (no separate Node install required) for Linux, macOS, and Windows (`amd64` and `arm64`); `install.sh` (Linux/macOS) and `install.ps1` (Windows); the GHCR multi-arch image with a Compose example. Linux binaries dynamically link `glibc >= 2.28`, `libstdc++`, `libgcc`, and `libatomic`; musl systems such as Alpine Linux are unsupported natively (use the container image).
- Best-effort: Homebrew (`kiranscript/homebrew-tap`), Scoop (`kiranscript/scoop-bucket`), winget (`kiranscript.kman`), and `.deb`/`.rpm` with `packaging/node/kman.service`. Installing via npm, Bun, Deno, or `go install` is unsupported.
- Not code-signed by Apple or Microsoft; macOS executables are ad-hoc signed (`codesign --sign -`) so Apple silicon runs them. `install.sh`, `install.ps1`, and Homebrew avoid browser quarantine/SmartScreen friction; browser downloads carry platform unblock guidance.

**One-command launch (`kman`) and headless serving (`kman serve`):**
- Plain `kman` automatically initializes an unconfigured install (`kman.yaml`, `0600` `master.key`, SQLite `kman.db`), starts proxy (`127.0.0.1:8080`) and admin/dashboard (`127.0.0.1:8081`) listeners in the foreground, logs/prints a one-time setup link (`/ui/setup/<token>`), and opens the browser onboarding wizard (`--no-open` prints the URL without opening a browser). Running `kman` while already serving opens `/ui/` without port conflicts.
- `kman serve` runs headless auto-initializing serving for containers, servers, and `kman service` (systemd / launchd / Task Scheduler on Windows). On Windows, legacy Go Service Control Manager (`--system`) installs are refused on `install`/`start` with instructions to move to Task Scheduler, while `status`/`stop`/`uninstall --system` remain available to inspect, stop, or remove them. Inside containers, `serve` requires a mounted `KMAN_MASTER_KEY_FILE`, `$CREDENTIALS_DIRECTORY/master.key`, or `KMAN_MASTER_KEY` and refuses to mint an ephemeral key inside the container filesystem.
- Directories: `~/.config/kman/` and `~/.local/share/kman/` on Linux; `~/Library/Application Support/kman/` on macOS; `%APPDATA%\kman\` and `%LOCALAPPDATA%\kman\` on Windows.
- Listeners: proxy `127.0.0.1:8080`, admin/dashboard `127.0.0.1:8081` (or `unix:/run/kman/admin.sock` + `dashboard_listen`). Loopback dashboards bind both `127.0.0.1` and `[::1]`.

**Docker:** `docker run --rm ghcr.io/kiranscript/kman keygen > master.key`, then `docker compose up -d`. Read the setup link from `docker compose logs kman` and complete onboarding in the browser.

**systemd:** the packaged unit (`packaging/node/kman.service`) uses `DynamicUser=yes`, `StateDirectory=kman`, `LoadCredentialEncrypted=master.key:/etc/kman/master.key.cred`, `MemoryDenyWriteExecute=yes`, the no-outside-programs rule (`NoExecPaths=`, `ExecPaths=`, `SystemCallFilter=~memfd_create:EPERM`), and safe mode (`ExecStart=/usr/bin/kman --node-options=--jitless serve --config-dir %S/kman`). `/usr/bin/kman` is a small static C launcher for `/usr/lib/kman/kman` that enables safe mode whenever executable memory is forbidden, keeping copied Go units running. `/usr/lib/kman/fast-mode.conf` is the opt-in drop-in for fast mode.

**The happy path** (run end-to-end by CI from the quickstart):
```sh
curl -fsSL https://raw.githubusercontent.com/kiranscript/kman/main/install.sh | sh
kman
```
Or on Windows PowerShell: `irm https://raw.githubusercontent.com/kiranscript/kman/main/install.ps1 | iex` followed by `kman`. Browser onboarding configures the operator password, upstream/credential, first virtual key, and optional alert channel.

**Configuration** splits in two:
- `kman.yaml`, read at startup only: listeners (`proxy_listen`, `admin_listen`, `dashboard_listen`, `metrics_listen`), `data_dir`, `key_source`, `master_key_file`, `trusted_proxies`, `geoip`, `retention`, `allow_plain_http`, `dashboard.url`, `dashboard.trusted_proxies`, `allow_key_in_data_dir`, TLS for listeners.
- The SQLite `settings` table, changed while running via Dashboard **Settings** or `PATCH /admin/v1/settings` and audited: `default_key_ttl` (90 days), `max_key_lifetime` (365 days), `learning_period` (7 days), `spend_timezone` (`UTC`), `soft_budget_defaults` (`50,80,100`), `retention_events_days`, `retention_usage_days`, `retention_alerts_days`, `expose_client_addresses` (off), and `update_check` (off).

**`kman demo`** runs a throwaway install in a temporary directory with an in-process mock upstream, and opens the dashboard (`/ui/api/auth/demo`, `--print-link` / `--no-open` prints the URL). It simulates a week of traffic, canary fire, and location incidents cleanly isolated from any real install, ignores `KMAN_*` environment variables, refuses `--config-dir`, emits zero network packets, and cleans up on Ctrl+C / SIGTERM.

**Day two:** **Settings → Maintenance** (`/ui/settings/maintenance`) and **Settings → GeoIP** (`/ui/settings/geoip`) in the dashboard (plus `/admin/v1/backup`, `/admin/v1/prune`, `/ui/api/system/restore`, `/ui/api/system/rekey`, `/ui/api/system/geoip/update`) handle online `VACUUM INTO` backups, online backup restore, online file-backed master-key rekeying, manual pruning, and GeoIP hot-reload. Upgrades migrate forward once after saving `kman.db.pre-<NNNN>`.

## 4. Tokens and virtual keys

**Formats** ([ADR 0001](docs/adr/0001-token-format.md)), all base62, secret 256 random bits, a 6-character CRC32 of everything before it:
- Virtual key: `kmn_<id:8>_<secret:43><crc:6>`
- Child key: `ek_kmn_<id:8>_<secret:43><crc:6>` (the CRC covers `ek_`)
- Admin token: `kma_<secret:43><crc:6>`
- A canary is a virtual key in the standard format. Nothing in a token reveals a canary.
- Scanner pattern: `\b(?:ek_)?kmn_[0-9A-Za-z]{8}_[0-9A-Za-z]{49}\b`.
- A bad checksum is rejected before any lookup. Only a SHA-256 hash of each secret is stored.

**Lifecycle:**
- Create, list, show, disable, enable, revoke. New keys expire after the default TTL. No key may be created or extended past the **maximum key lifetime**, and `never` is refused.
- Keys have an optional unique name, a note, and tags. The dashboard and admin API identify keys by `key_id`.
- **Rotation** replaces the secret and keeps the key: key id, spend, baseline, incidents, policy, and audit history stay ([ADR 0002](docs/adr/0002-rotation-keeps-the-key.md)).
  - During the **grace period**, the current and previous secrets both work. A key holds at most these two; a second rotation inside the grace ends the older one at once.
  - After the grace, the previous secret becomes a **retired secret**: its hash is kept 30 days for detection only and never authenticates. Its use raises `retired_secret` (§10).
  - Rotation is one transaction. A rotation that fails leaves the key exactly as it was.
- **Credential compromise** replaces a credential and rotates every virtual key on it in one step, then lists the apps that need new keys.
- Disabling, revoking, or rotating with grace 0 takes effect on the next request and closes the key's realtime sessions within 1 s.

**Canary keys** (M2; built as [ADR 0013](docs/adr/0013-a-canary-is-a-key-with-no-credential-and-a-row-of-its-own.md) has it):
- A canary is a virtual key of kind `canary` with no credential, so it never forwards anything and answers `invalid_key` like any bad key, and a `canaries` row holding where it was planted, its ignore list, and whether it has fired. It never expires: an expired key answers `key_expired` and a canary must go on telling it was used. Any use raises a critical alert through the priority lane (and, once incidents land, opens an incident).
- Plant formats (`POST /admin/v1/canaries`): `env`, `mcp`, `shell`, and `ci` (`gh secret set`), generated in the dashboard or returned via API. The snippet holds the key and optional base URL without revealing canary status. It is shown once at creation.
- A canary with no name displays by its `planted` label (shortened to 60 characters where needed); revoking requires typing the canary name or id.
- Each canary records where it was planted (required), tags, and a per-canary **ignore list** of addresses and CIDR networks (at most 100, none wider than an IPv4 /16 or an IPv6 /32) whose use is still an event but does not fire the canary or alert. Known sources never silence a canary, and neither does anything else.
- A canary is **armed** until it is used, then **fired**. The first use after it was armed always alerts; more uses while it is fired are counted and alert at most once per throttle window, saying how many they held back. **Reset canary** (`POST /admin/v1/canaries/{id}/reset`) re-arms it while keeping history.
- A canary alert names the canary, where it was planted, and the address, country, ASN and its organisation, and client of the request. A canary is omitted from key lists and **Exposure** checks.

## 5. Upstreams, presets, credentials, and secrets

**Presets** ([price and preset data](https://github.com/kiranscript/kman/issues/22)):
- keman's 21 presets, as data in the binary, updated only by releases. Gemini gains its Live path in M4.
- Preset addition (`POST /admin/v1/upstreams`) copies host, TLS, path allowlist, auth shape, and SDK env name into the upstream, recording the preset and its version. An upgrade never alters an existing upstream automatically.
- Preset sync (`POST /admin/v1/upstreams/{ref}/sync` and **Upstreams → Sync preset**) applies upstream preset updates explicitly after previewing changes.
- Custom generic upstreams and edits are managed via the dashboard or `/admin/v1/upstreams`.

**Upstreams and credentials** have full create, update, and delete. Delete is refused while active virtual keys depend on the item. Names are unique among items not deleted.

**Secret handling** ([ADR 0003](docs/adr/0003-master-key-outside-the-data-dir.md), [secrets model](https://github.com/kiranscript/kman/issues/9)):
- Credentials are encrypted with a **data key** (AES-256-GCM, bound to the credential id as AAD). The data key is stored only wrapped under the **master key**.
- **Key sources** (four adapters): file (default; also Docker and Kubernetes secret mounts), systemd-creds (`$CREDENTIALS_DIRECTORY`), env `KMAN_MASTER_KEY` (warns on every start), passphrase sealed with Argon2id (prompts on every start).
- The master key is wiped once the data key is unwrapped. kman holds one decrypted copy of each credential as a wipeable byte buffer (`Uint8Array`) on the gateway thread, wiped on rotation, delete, or close.
- Before reading any secret: `PR_SET_DUMPABLE=0` and `RLIMIT_CORE=0` (`--allow-debug` opts out), applied via `node:ffi` in fast mode and the bundled `kman-harden.node` C add-on in safe mode. At the Node runtime boundary, `NODE_OPTIONS` is ignored, `SIGUSR1` is disabled, `OPENSSL_CONF` is neutralized, `NODE_*` variables are stripped via `execve` on Linux/macOS (and `NODE_TLS_REJECT_UNAUTHORIZED` deleted / `NODE_COMPILE_CACHE`, logging, and coverage vars refused on Windows), and any CLI `--node-options=` other than `--jitless` is refused before reading secrets.
- Online file-backed rekeying (**Maintenance → Rekey** / `POST /ui/api/system/rekey`) generates a fresh data key and master key, re-seals all credentials/channels in one `secure_delete(ON)` transaction, swaps the live vault atomically, removes the old key file, and scrubs residual SQLite pages.
- `kman keygen` prints a fresh master key and stores nothing.
- `THREAT-MODEL.md` lists what is and isn't resisted, as recorded in the secrets ticket. Root, `CAP_SYS_PTRACE`, a same-user process reading the key file, and a lost master key are not resisted.

## 6. The proxy

- Profiles: OpenAI, Anthropic, and generic HTTP (header or Basic auth). The generic profile is unmetered.
- Streaming (SSE) passes through. OpenAI-style streams get `stream_options.include_usage` injected where the preset allows.
- Inbound auth and hop-by-hop headers are stripped, and the credential is injected. No forwarding headers are added. Query strings pass through unchanged and are never logged.
- No ambient proxy. Cross-host redirects are blocked.
- The request body buffer is bounded (413 `request_too_large`).
- Client IP comes from the connection, or from `X-Forwarded-For` only through configured `trusted_proxies`.
- Invalid keys are throttled per IP in bounded memory.
- `GET /kman/healthz` (the process serves) and `GET /kman/readyz` (master key loaded, store takes a write transaction, spend flushes not failed closed; `503` otherwise) answer without a key and name only which check failed. The store is probed at most once a second. `kman healthcheck` asks `/kman/readyz` for a container `HEALTHCHECK` ([#285](https://github.com/kiranscript/kman/issues/285), [Availability](docs/operator-guide/availability.md)).
- **Errors** are OpenAI-shaped JSON with an `X-Kman-Error` header carrying the code:

| Status | Codes |
|---|---|
| 401 | `invalid_key`, `key_expired`, `key_revoked` |
| 403 | `key_disabled`, `path_not_allowed`, `model_not_allowed`, `address_not_allowed`, `unmetered_request`, `unknown_model_price`, `spend_cap_reached` |
| 413 | `request_too_large` |
| 429 | `rate_limited` |
| 502 | `upstream_unavailable` |
| 503 | `store_unavailable` |

`unknown_model_price` names the model and upstream so operators can add a price override in the dashboard or `/admin/v1/pricing/overrides`.

## 7. Policy

A key's policy is a versioned JSON value owned by `policy`, edited through the admin API, and audited. It survives rotation. Fields:
- path allowlist and model allowlist;
- CIDR and country locks (GeoIP updated & hot-reloaded in **Maintenance → GeoIP** / `/ui/api/system/geoip/update` or supplied `.mmdb`);
- RPM limit;
- daily and monthly spend caps, and soft budgets (with or without caps);
- expiry;
- auto-disable mode: `off`, `dry-run` (the default for new keys), or `on`;
- detection overrides: any numeric threshold, the learning-period length (`learning_period`, such as `3d`, `0s` for none), and turning off any rule except canary (`detect`, such as `{"new_country": false}`);
- realtime: `max_concurrent_sessions`, `max_session_duration`;
- child keys only: model, a lower cap, and an Origin allowlist, each only narrowing the parent.

The default LLM allowlists exclude batch, files, fine-tune, and multipart audio and image routes. An operator may add them to a key with neither a cap nor a model allowlist.

## 8. Spend and pricing

**Metering** ([spend model](https://github.com/kiranscript/kman/issues/12)):
- Every key on an LLM upstream has daily and monthly spend, capped or not.
- Metered: JSON chat, responses, messages, completions, and embeddings, plus realtime (section 11).
- **Unmetered requests** (no top-level `model`, a non-JSON body, or a model with no price) are refused on keys with a cap or a model allowlist. Other keys forward them and record the cost as unknown, shown as "+ N unmetered requests", never as $0.

**Reservations:**
- Size: request bytes ÷ 4 × input price, plus the output allowance × output price. The allowance is `max_tokens` capped at the model's max output, or the max output when unset.
- Admission: committed spend + open reservations + the new reservation ≤ cap.
- Settlement: usage reported → charge it, whatever the status. Non-2xx without usage → $0. A broken stream or client disconnect → the full reservation, marked estimated.
- Settle at what the upstream reports: the response's model if it differs and has a price, the reported service tier, and provider-reported cost (xAI `cost_in_usd_ticks`, OpenRouter `usage.cost`). Overshoot is bounded to one request.

**Persistence:** spend flushes as increments every 5 s and on shutdown. Reservations are memory only. Capped keys fail closed (503 `store_unavailable`) after 60 s of failed flushes. Periods reset at 00:00 in `spend_timezone`.

**Soft budgets:** 50/80/100% of each cap by default, overridable per key, each alerting once per period. A monthly projection (spend so far + the last 7 days' daily average × days left) alerts once when it exceeds the cap or budget.

**The price table** ([ADR 0007](docs/adr/0007-price-data-ships-with-releases.md)):
- Generated at build time from LiteLLM, cross-checked against genai-prices v2 and models.dev, keeping the conservative value. Max output for preset models comes from a reviewed file. CI flags max output equal to the context window, and any changed value.
- A weekly job opens a diff PR. A merged data-only change ships as a patch release.
- Modelled: long-context tiers (reserve by the estimated input, settle by actual), per-modality prices (text, audio, cached, cache write), per-minute voice prices, per-call server-tool fees charged at settlement, and service tiers (reserve at the highest known when none is given).
- Approximated: DeepSeek at peak price always; regional uplifts by a per-upstream `price_multiplier` (default 1.0) that applies to built-in prices and install overrides, but not to per-upstream overrides or provider-reported cost.
- Model ids match exactly. The generator includes every dated id and alias the source lists.
- **Price overrides:** managed in **Pricing** (`/ui/pricing`) or `/admin/v1/pricing/overrides` (`PUT` / `DELETE` / `/import`), install-wide or per upstream, requiring input, output, and max output. Lookup order: per-upstream override, install override, the preset's built-in entry, the global built-in entry. An override wins until removed; the dashboard and API flag overrides hiding built-in rows.
- **Staleness:** the table carries `generated_at`. Its age shows in **Pricing**, `GET /admin/v1/pricing/status`, and `kman_price_data_age_seconds`. Past 60 days the dashboard banner asks for an upgrade. Age never changes enforcement.
- Refusals for an unpriced model emit a low-severity event, and the dashboard surfaces "Models without a price" for quick override creation.

## 9. Events and alerts

- Every request and every realtime session produces one **event**: key, client IP, country, ASN, upstream, model (the one asked for), operation, status, blocked code, latency, bytes, tokens by kind, cost (or unknown), whether the cost is estimated, and the **client**: the `User-Agent` reduced to a product and its major version, such as `openai-python/3` or `curl/8`, `none` for no header, `unknown` for one with no product to keep ([ADR 0012](docs/adr/0012-an-event-records-the-calling-client-reduced.md)). Never request or response content, and no header but that one reduction: the `User-Agent` itself is never stored, logged, or sent in an alert, and what an app put in it that is not a product name and a number (an address, a host name, an email, a key, a token) does not survive the reduction. A client is not personal data, so it is always shown. A client address is personal data, so the admin API gives them out only when `expose_client_addresses` is on (ADR 0010); the events themselves are kept as retention says.
- `events` fans out to the store writer, `detect`, and live SSE streams (`GET /admin/v1/events/stream` and `/ui/api/stream`). The feed never blocks the request path: a slow stream loses events, is told how many, and drops are counted (`kman_event_subscriber_dropped_total`; ADR 0011). It carries key name and id, reduced `client`, client address (only when `expose_client_addresses` is on), country, ASN and organisation, operation (no query string), model, status and refusal code, and marks requests with no identifiable key so probing stays visible without GeoIP cost.
- Canary and disabled-key events take a **priority lane** straight to the alert outbox.
- **Alerts** go through a persisted outbox with retries and backoff, throttled per incident.
  - Channels: Slack and signed webhook in M1; Discord and ntfy in M2. A webhook can bridge to anything else.
  - Each channel has `min_severity` (default medium) and a toggle for spend and lifecycle warnings (default on).
  - Adding and removing a channel alert at high severity. A channel being removed is told first, past the outbox and whatever its minimum, waiting at most 5 s ([ADR 0018](docs/adr/0018-the-dashboard-manages-alert-channels.md)).
  - Contents: key name and id, severity, rules, evidence, and the incident id. Never a secret or request content. No action links; a deep link to the incident page is included when `dashboard.url` is configured.
- M1 producers: the audit log, soft budgets, and credential and expiry warnings. The code goes beyond that list with the **priority lane's** alerts: the use of a disabled key (high) and of a canary key (critical). They name the key and where the request came from (address, country, ASN and its organisation, and client), and never the request's path or anything else it said. A canary's alert also says where it was planted, and its use is recorded on its row, and as a detection on its incident, in the transaction that queues the alert ([ADR 0013](docs/adr/0013-a-canary-is-a-key-with-no-credential-and-a-row-of-its-own.md), [ADR 0014](docs/adr/0014-an-incident-is-one-case-per-key-and-an-operator-answers-it-with-commands.md)); the alert names the incident. An incident that opens or escalates has an alert of its own (kind `incident`): its severity, the key, the rules, what the detection saw (the address too, since it goes to the operator's own channel), the incident id and the commands to respond; high and critical ones take the priority lane.
- Prometheus metrics are served on the admin listener at `/metrics`, behind the admin token. An opt-in `metrics_listen` serves them without auth for scrapers.

## 10. Detection and incidents

From [detection quality](https://github.com/kiranscript/kman/issues/15), all in M2:
- **Baselines** per key, built during a **learning period** in which baseline rules only record.
- **Rules:** keman's 8 rules with their defaults, plus **Retired secret used** (`retired_secret`, below). Thresholds are configurable install-wide (settings) and per key (policy). Severities are fixed.
- **Incidents** (built, [ADR 0014](docs/adr/0014-an-incident-is-one-case-per-key-and-an-operator-answers-it-with-commands.md)): one unresolved per key, grouping its **detections**, with a plain integer id. The incident's severity (low, medium, high, critical) is the highest of its detections.
  - A detection opens the key's incident, or escalates it (a higher severity, a rule it has not had, or a firing after it went quiet), or is a repeat. Opens and escalations alert and are audited as `system:detect` with the incident id; repeats only update a counter (`detection_count`, `last_fired_at`). Detection rows are kept for the first 100 per incident, and for every escalation.
  - States open → acknowledged → resolved (confirmed, false positive, expired).
  - Quiet after 1 h without a firing (display only; a firing on a quiet incident escalates). A sweep in `kman serve`, every 15 minutes, expires an unacknowledged incident that has been quiet for 7 days (actor `system:detect`, audited, no alert). Acknowledged and critical incidents never expire.
  - **Canaries:** a canary's use is a critical detection of the rule `canary` on the canary's incident, recorded in the transaction that records the use. The canary's own alert (ADR 0013) is the alert; the engine queues none beside it.
- **Response actions:** acknowledge (`POST /admin/v1/incidents/{id}/ack`); resolve (`resolution: confirmed | false_positive`); this was me (resolves as false positive and optionally promotes observed country/ASN/client/CIDR places to known sources for the key or install-wide; networks only when `expose_client_addresses` is on; never for canaries); disable; rotate, revoke, or credential compromise (resolving as confirmed when bound to `incident_id`).
- **Baseline hold-out:** events in an open incident stay out of the baseline. They are merged back in on a false-positive or expired resolution and discarded on a confirmed one.
- **Refused secrets are attributed** (built, #220): a request that names a real key id without a working secret is refused with the same `invalid_key` answer as any other, and recorded against the key in events and places. A key id is not a secret, so such a request proves nothing: it takes no priority lane, fires no canary, raises no location rule, makes no place known or usual, uses up none of the 1,000 places a key keeps, and does not move **last seen**. It is in the key's events and places but in none of its callers or clients, and its places are listed after those the key was used from. A place says how many of its refusals came **without the secret**. A canary is the exception: its events say it was used, which takes its secret, so a wrong secret for a canary's id is recorded against no key.
- **Retired secret used** (`retired_secret`, built, #220): the use of a rotated-out secret while its hash is kept (30 days). **High**, and **critical** when the rotation that replaced it answered an incident. No learning period and no known source silences it; a key's policy turns it off with `"detect": {"retired_secret": false}`. The request path holds the retired hashes, apart from those that authenticate, and marks the event; the event writer raises the detection in its transaction. A batch of events records at most 10 per key, one for each source, and counts the rest. Its detections offer no known source.
- **Location rules** (built, [ADR 0015](docs/adr/0015-the-location-rules-run-in-the-transaction-that-records-a-new-place.md)): after a key's learning period, the first use from a new **country** (`new_country`, high), **ASN** (`new_asn`, medium), **network** (`new_network`, low) or **client** (`new_client`, medium) raises that detection on the key's incident. They compare against the key's places (`baseline_places`), not rate or spend, and run in the event writer's transaction that records the new place (`events.Observer`, implemented by `detect.Engine`), so a place is new exactly once and its detection commits with it; nothing on the request path waits.
  - The **learning period** starts at the key's first forwarded request or realtime session (`key_learning`; a key that was only refused has none, so nothing is raised for it yet) and lasts 7 days by default (`learning_period` in **Settings** / `PATCH /admin/v1/settings`, 0 to 90 days, or per-key policy). During it places are recorded and the rules only observe. The period is counted from the first request whenever a rule runs, so raising it puts keys that had finished learning back into learning.
  - After learning, a place raises its rule even when it is the first of its kind the key has had (a key used only from private addresses has no country or ASN, so a thief abroad is exactly that); the places of the request that started learning, and any seen during it, are the baseline. Adding a GeoIP database after keys have learned raises one `new_country` / `new_asn` per key, resolved with **This was me**; install GeoIP before creating keys. A place is not raised for a canary, with the rule turned off in the policy, or when a known source covers it. The overflow row never raises. `none` and `unknown` are clients like any other for these rules. A refused request counts, with a detail that says it was refused and why.
  - The writer's transaction stays bounded: the usual places are read once per key and kind per batch, and past 100 requests of one key in a batch only a rule not yet raised in the batch is raised again. A place's time and evidence are those of its earliest event in the batch.
  - A request that is new in several ways is raised as a group and alerts once, for the highest severity. The alert names the key, the new place with its label (the AS organisation for an ASN), and the places the key normally uses. A new network's detection lists the networks the key normally uses as `usual`, withheld by the admin API when `expose_client_addresses` is off.
- **Known sources** (built): a labelled CIDR, country, ASN or client, install-wide or per key (`/admin/v1/known-sources`). A CIDR containing a request's address silences every location rule for that request, `new_network` included; a country silences only `new_country` for it, an ASN only `new_asn`, a client only `new_client`, and only a CIDR silences `new_network`. Known sources never silence canaries. A CIDR is no wider than an IPv4 /16 or an IPv6 /32, the clients `none` and `unknown` are refused, there are at most 200 per scope, and each has a label.
- **Auto-disable & dry-run (planned):** threshold/baseline rules and dry-run modes build on this incident model.
- **What the admin API gives out:** an incident's evidence withholds the client address and network unless `expose_client_addresses` is on (ADR 0010), and says so; the country, ASN, client and what a rule observed are always given.

## 11. Realtime

From [realtime](https://github.com/kiranscript/kman/issues/13), [ADR 0005](docs/adr/0005-child-keys-not-provider-ephemeral-tokens.md), and [the `ek_` ticket](https://github.com/kiranscript/kman/issues/19). All in M4.
- kman terminates both sides of the WebSocket (`coder/websocket`, read limit raised for audio) and runs two pumps. It parses only `type` and usage-bearing events; everything else passes through as bytes.
- **Supported:** OpenAI Realtime (including transcription and translation), OpenAI Responses WebSocket mode, GPT-Live, Gemini Live, xAI voice.
- **Key on the handshake:** an `Authorization` header; the subprotocols `openai-insecure-api-key.<key>` and `xai-client-secret.<key>` (kman echoes only `realtime`); `?key=` only for presets that document it (Gemini), stripped before forwarding. `Sec-WebSocket-Protocol` is redacted like an auth header.
- **Token-billed sessions** (OpenAI Realtime, Responses WS, Gemini) are reserved per Response: conversation input plus the model's max output, reconciled on `response.done`. A Response that doesn't fit closes the session. Overshoot is at most one Response. kman never rewrites `session.update`.
- **Time-billed sessions:** GPT-Live uses cumulative `usage.seconds` plus the 15 s WebRTC init; xAI uses wall clock. kman reserves one 60 s tick ahead and closes when the next tick won't fit. Overshoot is at most one tick.
- **At a cap:** a provider-shaped `error` event, then close with 1008 and `spend_cap_reached`.
- **Child keys:** a backend mints them on the proxy listener with its parent key. kman intercepts `POST /v1/realtime/client_secrets` and its xAI counterpart and answers in the provider's shape with an `ek_kmn_…` child key. The official OpenAI browser SDKs accept it with no opt-out flag. Defaults: 60 s to connect, one session. Children only narrow their parent, and their spend counts against the parent. kman never hands out a provider ephemeral token.
- **WebRTC**, brokered for OpenAI Realtime only: the browser POSTs its SDP to kman with a child key, kman forwards it with the real key, watches a sideband WebSocket by `call_id` for usage, and calls `hangup` at the cap.
- One event per session at close (duration, tokens, cost, close reason). Spend flushes during the session. The rate-spike rule counts session starts. Server timeouts never cut a session short of the provider's limit.

**M4 opens with the live checks** deferred from [the realtime verification task](https://github.com/kiranscript/kman/issues/17). The spec assumes the left column until each is verified:

| Item | Assumed | If wrong |
|---|---|---|
| OpenAI Realtime `response.done.response.usage` | per Response | meter the delta between successive values |
| Server VAD emits `response.created` before audio | yes | check caps on the first audio delta |
| GPT-Live max duration and `session.closed` shape | unknown | the 60 s tick plus kman's own max session length |
| Gemini Live `usageMetadata` | cumulative | per-turn delta logic behind the same parser |
| Gemini `thoughtsTokenCount` | not in the response count | add it to output tokens |
| xAI usage or duration events | none | wall-clock metering (already the plan) |

## 12. Admin API and CLI

- **Bearer Admin API (`/admin/v1`):** typed JSON endpoints generated into OpenAPI 3.1 (`docs/admin-api/openapi.json`) and reference docs (`docs/admin-api/README.md`). Authenticates strictly via named admin tokens (`Authorization: Bearer kma_…`); session cookies are never accepted. Covers upstreams, credentials (including compromise rotation), virtual keys (places, callers, clients, rotations, policy preview, disable/enable/rotate/revoke), canaries (`env`/`mcp`/`shell`/`ci` snippets, reset), known sources, events & SSE stream, incidents (`ack`/`resolve`/`this-was-me`), exposure findings, pricing/overrides, alert channels, backups, pruning, runtime settings, update checks, and admin token lifecycle.
- **Minimal CLI (`server/src/cmd/`, [ADR 0020](docs/adr/0020-drop-cli-parity-keep-admin-service-and-bearer-api.md), [ADR 0023](docs/adr/0023-one-command-foreground-launch-to-dashboard.md)):**
  - `kman [--no-open] [--config-dir dir] [--allow-debug]` — auto-initialize if needed, start foreground proxy & dashboard, open `/ui/` or one-time `/ui/setup/<token>` (or open an already-running local instance).
  - `kman serve [--config-dir dir] [--allow-debug]` — headless auto-initializing server for containers, systemd, and services.
  - `kman service install|uninstall|start|stop|status [--config-dir dir] [--name kman] [--system] [--allow-debug]` — OS background service management (systemd, launchd, Task Scheduler on Windows).
  - `kman healthcheck [--config-dir dir] [--live] [--url url]` — ask `/kman/readyz` (or `/kman/healthz` with `--live`) and exit `0` when ready.
  - `kman reset-password [--config-dir dir] [--allow-debug]` — invalidate sessions and mint a fresh one-time browser password-setup link using the host's master key.
  - `kman demo [--no-open] [--print-link]` — isolated ephemeral demo server with mock traffic and leaks to answer.
  - `kman keygen` — generate a fresh master key to stdout without touching disk.
  - `kman version [--check] [--json]` — print version/commit/build date (`--check` queries GitHub releases on demand).
- **Help & exit codes:** `--help` / `-h` / `help` exit `0`; usage errors and removed/unknown subcommands exit `1` cleanly. Operational configuration lives in the browser dashboard and `/admin/v1` API.

## 13. Dashboard

Embedded React 19 + TypeScript SPA (`web/`) compiled ahead of time into `internal/dashboard/spadist/`, carried inside the Node executable as SEA assets (`ui/<path>`), and served by `server/src/dashboard/` under `/ui/`, backed by `/ui/api/v1/*` (sharing the `/admin/v1` route table and `server/src/admin/schema.ts`), `/ui/api/auth/*`, `/ui/api/system/*`, and `/ui/api/stream` ([ADR 0022](docs/adr/0022-embedded-react-dashboard-password-auth-and-persistent-sessions.md), [THREAT-MODEL.md](THREAT-MODEL.md#dashboard)).

- Served on the admin listener under `/ui/` (or `dashboard_listen` + optional `tls.dashboard` when `admin_listen` is a Unix socket). Configurable origin via `dashboard.url`; defaults to `http://kman.localhost:<port>` (`http` allowed only on loopback names). Loopback binds both `127.0.0.1` and `[::1]`. `dashboard: false` disables it.
- **Browser-native auth & onboarding:** unconfigured installs emit a one-time setup token (`/ui/setup/<token>`) opening a 4-step guided onboarding wizard (operator password, first upstream/credential, first virtual key + copyable SDK snippets, optional alert channel). Passwords store as Argon2id hashes (`auth_credentials`) with progressive login backoff.
- **Persistent sessions & step-up confirmation:** sessions persist hashed in SQLite (`dashboard_sessions`) across restarts (12h idle / 7d max, or 30d with *Remember me*), list/revoke cleanly under **Security**, and invalidate on logout, password change/reset, or database restore. High-risk actions (`POST /ui/api/auth/step-up`) enforce a 5-minute password confirmation window.
- **CSRF, CSP & strict isolation:** same-origin CSRF checks (`Sec-Fetch-Site` + `Origin` in `server/src/dashboard/origin.ts`) guard all state-changing `/ui/api/*` endpoints; strict `Host` validation rejects DNS rebinding (`421`); strict CSP (`script-src 'self'`, `style-src 'self'`, zero `unsafe-*`, `frame-ancestors 'none'`, `worker-src 'none'`); `Cache-Control: no-store`; `Clear-Site-Data` on verified sign-in/sign-out/reset only. Show-once secrets clear from dialog state on close and unmount on logout.
- **Operational coverage:** Overview charts (daily/hourly rollups) & Incidents checklist; Virtual Keys, Key detail, Policy Editor + live Policy Preview against 7-day history; Canaries & Known sources; Live SSE feed & searchable/exportable Audit log; Alert channels & Upstreams/Credentials full CRUD + preset sync; Pricing & Price overrides + Exposure findings; Runtime settings, Admin tokens, Security sessions, one-click GeoIP download/hot-reload, online Backup/Prune/Restore, and online file-backed master-key Rekey.
- **`kman demo`:** isolated demo mode (`/ui/api/auth/demo`, persistent `DEMO` badge), never writing to user config/data directories.

## 14. Storage

- Node.js built-in `node:sqlite` (`DatabaseSync`) on the control thread, binding integers as `BigInt` wherever SQL divides or values may exceed 2^53. Pragmas: WAL, `synchronous=NORMAL`, `busy_timeout=5000`, `foreign_keys=ON`, `trusted_schema=OFF`, `auto_vacuum=INCREMENTAL`, `secure_delete=ON`. Files `0600`, data directory `0700`.
- `STRICT` tables, Unix-millisecond integer timestamps, integer microdollars rounded up per request, prefixed random `TEXT` ids, integer incident ids, JSON as `TEXT`, one install-wide `generation` stamped per admin transaction, soft deletes for configuration rows, no tenant column.
- Forward-only numbered migrations tracked by `user_version`: `0001` (core contain/audit/keys/upstreams), `0002` (detection, baselines, canaries, incidents, known sources), `0003` (7-day caller rollup buckets, ADR 0017), and `0004` (`auth_credentials`, `dashboard_sessions`, SQLite runtime `settings`, hourly/daily spend & request `rollups`, ADR 0022). No schema migration ships with the Node server cutover, so an operator can roll back to the previous Go release over the same data directory.
- Spend is `spend_daily`, written as increments; `usage_hourly` and `rollups` increment with event batches; `audit` is append-only enforced by trigger (pruned only under guarded `meta.audit_prune_before`).
- **Never persisted:** reservations, limiter windows, child keys, live realtime sessions, plaintext secrets/tokens.
- **Retention defaults:** events 30 days (`retention_events_days`), hourly usage 400 days (`retention_usage_days`), delivered alerts 30 days (`retention_alerts_days`), daily spend / key places / incidents / audit kept forever unless manually pruned (`POST /admin/v1/prune`). `retention: keep_everything` in `kman.yaml` turns off background pruning.
- **Fixtures:** deterministic fixtures under `internal/store/fixtures/<tag>.db` test forward migrations from every prior release.

## 15. Release and supply chain

From [release, signing, and distribution](https://github.com/kiranscript/kman/issues/24):
- Public repository at `kiranscript/kman`. Signing identity: `https://github.com/kiranscript/kman/.github/workflows/release.yml@refs/tags/<tag>`, issuer `https://token.actions.githubusercontent.com`.
- Native 6-target single-file builds (`server/build.mjs` on `linux`, `darwin`, `windows` × `amd64`, `arm64`) using the Node.js binary pinned in `server/package.json` and SHA-256-verified in `server/node-runtime.json` against Node's GPG-signed `SHASUMS256.txt.asc` (`server/scripts/node-runtime.ts`), `--random-seed=1` for deterministic V8 SEA packaging, commit timestamps, stripped Linux executables (`glibc >= 2.28`, `libstdc++`, `libgcc`, `libatomic`), ad-hoc signed macOS executables, and unsigned Windows `kman.exe`. Size budget: at most 60 MB to download and 160 MB installed (`scripts/release-sizes.sh`).
- GoReleaser OSS, pinned, packages the finished executables (`.goreleaser.yaml`, run by `.github/workflows/release.yml` and rehearsed on PRs by `.github/workflows/release-node.yml`): archives, `.deb`/`.rpm` packages (`packaging/node/kman.service`, `fast-mode.conf`, `/usr/bin/kman` launcher, `kman-harden.node`), Homebrew formula, Scoop manifest, winget manifests, and deterministic embedded Vite SPA assets built with pinned Node (`web/`).
- `cosign` v3 signs `checksums.txt`; SLSA Build L2 provenance + SPDX 2.3 SBOM attestations (`kman_<v>.intoto.jsonl`), with archive SBOMs listing the bundled Node.js runtime and server/dashboard npm packages; immutable GitHub releases.
- Container image: `gcr.io/distroless/base-nossl-debian13:nonroot` with `libstdc++`, `libgcc_s`, and `libatomic` copied from `gcr.io/distroless/nodejs26-debian13:nonroot`, both pinned by digest, UID 65532, multi-arch (`linux/amd64`, `linux/arm64`), cosign-signed and attested. `latest` on stable tags only.
- `install.sh` (Linux/macOS) and `install.ps1` (Windows) verify SHA-256 and `gh`/`cosign` signatures against the release workflow identity (`KMAN_REQUIRE_SIGNATURE=1` fails closed); on Linux `install.sh` also checks required shared libraries and rejects musl systems before installing. Installing through npm, Bun, Deno, or `go install` is unsupported.
- Node security updates: `.github/workflows/node-version.yml` runs `server/scripts/node-version.ts` daily (7-day cooldown for routine releases, immediate PR for releases marked as security releases), regenerating `server/node-runtime.json` via `server/scripts/node-runtime.ts`. Maintainers also track Node security announcements for unmarked CVEs (such as Node 26.15.1 / CVE-2026-143945) and cut a kman release whenever a Node security fix affects kman ([Releasing](docs/releasing.md#moving-to-a-newer-node)).
- CI hygiene: SHA-pinned actions, Dependabot (`npm`, `github-actions`, `docker`, plus `gomod` while Go remains), `--ignore-scripts` installs, `harden-runner`, read-only permissions, tag rulesets.

## 16. Docs

All in the repo, verified by CI tests (`tools/ts/reference`, `tools/ts/releasecheck`, `e2e/ts/docs.test.ts`, plus `cmd/kman/docs_test.go`, `cmd/kman/clidoc_test.go`, `internal/adminapi`, and `tools/releasecheck` while Go remains):
- `README.md`, `docs/quickstart.md`, `docs/operator-guide/*.md`, `docs/policy.md`, `docs/price-data.md`, `docs/sdks.md`, `docs/verify.md`, `docs/releasing.md`, `CONTRIBUTING.md`, `THREAT-MODEL.md`, `SECURITY.md`, `CHANGELOG.md`, `GLOSSARY.md`.
- Generated references (`docs/cli.md`, `docs/admin-api/openapi.json`, `docs/admin-api/README.md`) checked for staleness in CI.

## 17. Testing and quality gates

What every build relies on:
- Time is injected; timer-driven module tests use `node:test`'s `mock.timers`. Only `main.ts`, `cmd/`, and `run/` read the wall clock (`server/gates/clock.ts`).
- Each module is tested through its interface with isolated SQLite databases; pure calculations are checked against recorded Go answers in `golden/data/*.json`.
- **E2E (`e2e/ts/`):** real `kman` executable (Node in fast and safe modes, and Go while Go remains) against mock upstreams, pinned Python & Node SDKs, planted-secrets leakage sweep, canary deadline gate (`canary_deadline`, 256-way load, its own CI job), and quickstart/policy/SDK doc checks.
- **Frontend & Browser (`web/`):** shared admin API types imported directly from `server/src/adminapi/types.ts`, OpenAPI sync (`check:api`), `tsc`, Vitest unit tests, production Vite build, and full Playwright end-to-end tests asserting workflows plus zero CSP violations (`web/e2e/`, `npm --prefix web run test:e2e:node`).
- **Required gates (`server/gates/`, `tools/ts/`):** `tsc`, `oxlint --type-aware --deny-warnings` (banning `fs.copyFile`/`fs.cp`), strict import DAG & no untested `server/src/` module, offline `server/src/pricing/` and `server/src/policy/`, 6-target native builds verified against `server/node-runtime.json`, `server/testing/unit/unit.check.ts` under real systemd in both modes (`amd64`/`arm64`), `tools/ts/releasecheck` (and `tools/releasecheck`), and price checks.
- **Regression tests:** `TestRegression_F1_…` through `F9` (including F8 SQLite zeroing on online rekey), carried over alongside Go until removal.

## Milestones: done criteria and build order

Milestones are units of product scope, not versions: a version number says nothing about which milestones it contains, and a milestone may span several releases or share one. Build issues are slices that each end in a passing test. Within a milestone, slices with the same number can run in parallel once the slices before them are done.

### M1 Contain

Put real keys behind kman and kill a leak.

**Build order:**
1. **Skeleton and gates:** module layout, `cmd/kman`, the toolchain pin, and every required CI gate (the dependency-rule test included), green on an empty tree.
2. **Store:** the SQLite adapter, `Do`, typed errors, migration `0001`, and the fixture generator.
2. **Vault:** the four key sources, data key, seal and unseal, startup hardening, `init`, `keygen`, `rekey`.
3. **Admin spine:** `admin` commands, named admin tokens, the audit log, `/admin/v1` with generated OpenAPI, the typed CLI client with `--json` and exit codes, the credentials file, `login`/`logout`, `serve`, and the plain `kman` summary.
4. **Registry and catalog:** the snapshot; presets as data; upstream and credential CRUD; `upstream sync`; key create, list, show, and update.
5. **Gateway tracer bullet:** token parsing with checksum, `key_secrets` lookup, forwarding through the generic profile, header stripping, redirect blocking, the bounded body buffer, the error table.
6. **Metering:** the OpenAI and Anthropic profiles with streaming usage; the price-table generator and embedded table; `pricing`; `meter` with reservations, settlement, increments, and fail-closed; caps; the unmetered rule; price overrides and the staleness line.
6. **Policy and limits:** allowlists, `limiter` with bounded memory, `trusted_proxies`.
7. **Lifecycle:** disable, enable, revoke, expiry, maximum key lifetime.
7. **Security review:** one focused review of everything `v0.1.0` ships ([#59](https://github.com/kiranscript/kman/issues/59)).
8. **Ship:** the release pipeline, `install.sh`, the image and Compose example, the Homebrew formula and packages, `README`, quickstart, operator guide, `SECURITY.md`, `THREAT-MODEL.md`, the quickstart CI test, the `v0.1.0` fixture.

**Shipped after the `v0.1.0` cut.** The first release left these out, and they have all since been implemented, so the sections that describe them describe what kman now does: CIDR and country locks ([#43](https://github.com/kiranscript/kman/issues/43)); key rotation and credential compromise ([#45](https://github.com/kiranscript/kman/issues/45)); events, `usage_hourly` and `/metrics` ([#46](https://github.com/kiranscript/kman/issues/46)); the alert outbox and channels ([#47](https://github.com/kiranscript/kman/issues/47)); soft budgets and warnings ([#48](https://github.com/kiranscript/kman/issues/48)); `scan` and `exposure` ([#49](https://github.com/kiranscript/kman/issues/49)); `backup`, `restore`, `prune` and retention ([#50](https://github.com/kiranscript/kman/issues/50)). They are in the changelog's Unreleased section, not in a tagged release yet, and the `v0.1.0` release notes and [what `v0.1.0` leaves out](docs/v0.1.0-scope.md) still describe the first release as it was. M2, which needs events and alerts, can start.

**Done when:**
- The quickstart test passes on Linux and macOS, word for word from the docs.
- Pinned OpenAI and Anthropic SDKs (Python and Node, streaming and not) work through kman in e2e, with spend metered and visible per key.
- Regression tests F1 (modelless bypass), F2 (errors charge caps), F3 (counters only for capped keys), F6 (unbounded maps), and F8 (rekey keeps the data key) are green.
- E2E containment: disable, revoke and expiry stop the next request.
- `meter` property tests hold under concurrency, and the kill-mid-stream and locked-store failure tests pass.
- The security review is finished, with its critical and high findings fixed.
- `v0.1.0` is published, the post-release verification job is green, and the repo is public.

### M2 Detect

Notice a leak before the bill does.

**Build order** is reordered by [#83](https://github.com/kiranscript/kman/issues/83), which puts seeing who uses a key and where first: key places (`baseline_places` and `kman key places`, landed), the live event feed (`kman events --follow`, landed), the calling client (`events.client` and `kind = client` places, landed), canary keys, incidents, and the location rules (all landed), then the rest of the list below. Its tickets add to migration `0002` until `v0.2.0` is tagged.

1. **Baselines and rules:** migration `0002`, `detect` with baselines, the learning period, the 9 rules, configurable thresholds and per-key overrides, the replay fixtures and golden files.
2. **Incidents:** incidents and detections, quiet and expiry, the response actions, `--incident` on containment commands, the incident CLI (landed, [#88](https://github.com/kiranscript/kman/issues/88); baseline hold-out comes with the baseline).
2. **Known sources and canaries:** `known-source` commands; canary keys with the four plant formats, the ignore list, and reset (both landed, [#87](https://github.com/kiranscript/kman/issues/87), #88). The location rules that use known sources have landed ([#89](https://github.com/kiranscript/kman/issues/89)).
3. **Auto-disable:** the trigger, `system:detect` through `admin`, dry-run results on the incident, the 1 h pause.
3. **Alert channels and streams:** Discord and ntfy, per-channel `min_severity`, incident throttling, `audit --follow` (landed, [#160](https://github.com/kiranscript/kman/issues/160); the stream of requests is `events --follow`), `detection test --key`.

**Done when:**
- Every replay scenario matches its golden file, and `kman detection test` replays the same embedded scenarios.
- The canary deadline gate passes: canary and disabled-key alerts arrive within 5 s under 256-way load with another channel hung (`TestCanaryDeadlineGate` in `e2e`, on the real binary and the real clock, a job of its own in CI; the logic is also tested on a fake clock in `internal/alerts`).
- Regression tests F5 (dry-run never resets) and F9 (auto-disable bypassing admin) are green.
- An e2e incident flow by CLI alone: a new-country detection opens an incident, escalates, is acknowledged, and is resolved by rotation, with the timeline and audit entries correct.

### M3 Watch

See and respond from a browser.

**Build order:**
1. **Shell:** dashboard sessions, login links, the cookie, the protections, the rail and list-and-pane layout, SSE plumbing.
2. **Needs attention and incidents:** the attention list and the incident checklist with inline confirms.
2. **Keys:** the key page with gauges and every section.
2. **Upstreams:** the upstream list and pane, add-an-upstream, credential compromise inline, the show-once modal.
3. **Feed and audit,** plus the "Models without a price" and stale-data notes.

**Done when:**
- `chromedp` tests drive the leak-response flow from an incident to resolution, and add an upstream with a first key.
- A test checks that every dashboard action's displayed CLI command is the one the admin service runs.
- Security tests pass: login links are single-use and expire, the cookie is refused on `/admin/v1/*`, cross-origin and wrong-Host requests are refused, and the CSP is present on every page.
- The dashboard builds with no Node and works with the network disabled.

### M4 Realtime

Contain keys used for long-lived sessions and from browsers.

**Build order:**
1. **Live checks:** the six checks in [section 11](#11-realtime), recorded in the ticket, with any fallback taken updating this spec.
2. **WebSocket core:** the terminating pump, handshake key presentation, `sessions` with `CloseKey`, and the realtime migration.
3. **Adapters:** OpenAI Realtime and Responses WS (per Response), GPT-Live and xAI (ticks), Gemini Live (with its preset path).
3. **Child keys:** the mint route, client-secret interception, the `ek_kmn_` format in parsing and `scan`.
4. **WebRTC broker** for OpenAI Realtime, and `examples/realtime-browser`.

**Done when:**
- An e2e test exists for each adapter against recorded WebSocket transcripts: caps close sessions with 1008 `spend_cap_reached`, and overshoot stays within one Response or one tick.
- Revoking, disabling, or rotating with grace 0 closes open sessions within 1 s.
- The `@openai/agents-realtime` browser flow (WebSocket and WebRTC) and `openai-node`'s realtime WebSocket run in a headless browser with a child key and no opt-out flag, pinned on every PR and on latest weekly.
- `max_concurrent_sessions` and `max_session_duration` are enforced.

### v1.0.0

All four milestones done, plus:
- The live suite is green against every supported upstream.
- The published benchmarks meet p50 under 1 ms and p99 under 5 ms at 128 concurrent (fast mode; see [ADR 0024](docs/adr/0024-the-server-moves-to-typescript-on-nodejs.md)).
- The docs set is complete, and each verify command in `SECURITY.md` has been run against the `v1.0.0` release.
- The compatibility promise is published in `SECURITY.md` or the README.
- keman's README points to kman, and keman is archived.

## Later, and out of scope

**Later** (not in v1, listed so they aren't lost): keys limited to N uses or claim-once; temporary cap raises that expire; scheduled rotation that writes the new key to a file; a TUI as a thin admin-API client (started outside v1 in `tui/`, ADR 0009); Together and Mistral realtime STT; GPT-Live over WebRTC; metered batch, files, fine-tune, and multipart routes; a macOS keychain or Windows DPAPI key source behind the key-source seam; hosted apt/yum repositories; Apple notarization and Windows code signing; SLSA Build L3; operator-defined presets.

**Out of scope for this effort:** the team tier (multiple operators, SSO and RBAC, multi-instance, Postgres, cloud KMS, the team licence); hosted or managed kman; non-HTTP protocols.

## Consistency fixes

Contradictions found across the tickets while assembling this spec. Each is settled here.

1. **Spend flush interval.** The spend model says every 5 s; the schema ticket said every 1 s. **5 s**, as the spend model decided.
2. **`default_reservation`.** The spend model kept it for models whose max output is unknown. The price ticket since requires max output on every built-in entry and every override, and capped keys refuse unknown models, so it can never apply. **Dropped.**
3. **Key sources.** The secrets model listed five adapters, including an OS keychain with DPAPI on Windows. The keychain test dropped the macOS source, and ADR 0003 and the glossary now list four sources with no keychain at all. **Four sources.** DPAPI moves to Later behind the same seam. Windows installs use a key file or a passphrase.
4. **Keychain tests in the OS matrix.** The testing ticket ran keychain tests on macOS. **Removed**, since there is no keychain source.
5. **Child-key prefix.** The realtime ticket and the original ADR 0005 showed child keys as `kmn_`. **`ek_kmn_`**, per the `ek_` ticket and the amended ADRs 0001 and 0005.
6. **Homebrew.** Onboarding made a Homebrew cask first-class. The release ticket chose no notarization, so it's a **best-effort formula**.
7. **The release checklist** gains the fixture-database step from the schema ticket.
8. **Needs attention** gains "Models without a price", stale data, and preset updates, from the price ticket. The dashboard ticket predates them.

The amendments already made to ADRs 0001 (child-key prefix), 0002 (retired secrets), 0003 (no keychain), 0004 (child keys as the exception), and 0005 (the `ek_` check) agree with this spec.

## Handoff

- **Build issues are filed per milestone, when the milestone starts.** M1 first. Each later milestone is sliced when the one before it ships, so what M1 teaches can reshape it.
- Each milestone gets a parent issue ("M1 Contain", …). Its build issues are sub-issues, one per slice in the build order, with native blocking edges matching the order, labelled `ready-for-agent`.
- **Acceptance criteria** in every build issue name the interface tests it adds, the regression tests it turns green, and the gates it must pass. Each issue is built test-first.
- Changes to this spec after handoff go through a PR that edits `SPEC.md`, plus an ADR when the change meets the ADR bar.
- The wayfinder map is closed once this spec is committed. The research and prototype branches stay as primary sources and are never merged.
