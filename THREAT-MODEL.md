# Threat model

What kman is built to defend, against whom, how, and what it leaves to you. It describes the TypeScript on Node.js single-file server ([ADR 0024](docs/adr/0024-the-server-moves-to-typescript-on-nodejs.md)) and draws on [the v0.1.0 security review](docs/security-review-v0.1.0.md), [the v0.3.0 security review](docs/security-review-v0.3.0.md), [the v0.4.0 security review](docs/security-review-v0.4.0.md), and [the v0.5.0 Node.js port security review](docs/security-review-v0.5.0.md). Finding ids (`S-1`, `H-1`, `M-3`, `L-4`, …) refer to those reviews. Report a vulnerability as [SECURITY.md](SECURITY.md) says.

## The one-line version

kman limits the damage of a **leaked virtual key**, keeps **real upstream credentials** out of apps and browsers, spots unexpected callers via canary keys and location rules, and lets you contain leaks immediately from a local, password-authenticated web dashboard or the bearer Admin API. It does not defend a machine whose host account or OS is already compromised.

## What kman protects

| Asset | Why it matters |
|---|---|
| **Upstream credentials** (real OpenAI, Anthropic, … keys) | Whoever holds one can spend your money and read your data at the provider. |
| **The master key**, and the data key it wraps | It decrypts every credential and sealed alert channel URL in the data directory. |
| **Operator password & dashboard sessions** | Browser sessions manage keys, incidents, alerts, upstreams, settings, and (with step-up confirmation) backups, restore, and rekeying. |
| **Admin tokens** (`kma_…`) | An admin token changes any running configuration via `/admin/v1`. |
| **Virtual-key secrets** (`kmn_…`) | Each is a bearer token for what its policy allows. Only a SHA-256 hash is stored. |
| **Spend** | The money a key can cost you before it is stopped. |
| **The proxy's availability** | One abusive client should not take every app down. |

## Who we are defending against

| Actor | Has | The question |
|---|---|---|
| **A holder of a leaked virtual key** | The key; network access to the proxy | How much can they do, and how fast can you stop them? |
| **A buggy or compromised app** | Its own virtual key and whatever it can send | Can it exceed its policy, read a credential, or reach another app's key? |
| **A client with no key** | Network access to the proxy | Can it guess a key, or hold the proxy's connections and memory? |
| **A network observer** | Traffic between app and kman, browser and dashboard, or kman and provider | Can it read a key or cookie? (Use TLS off loopback: see *Assumptions*.) |
| **Someone with the data directory, a backup, or a copied volume** | `kman.db` and its copies | Can they read credentials or hijack sessions? |
| **A local user of the same machine** | A shell, not root | Can they read the master key, intercept the admin port, or hijack sessions? |
| **A malicious web page in the operator's browser** | Cross-origin navigation, forms, scripts, `localhost` sibling ports | Can it forge mutations, steal cookies, or inject scripts into the SPA? |
| **Someone who tampers with a release, a dependency, or price data** | The supply chain | Can they ship malicious code or weaken caps? |

**Not defended against:** an attacker with root on the host or permission to read kman's user files/memory (credentials must sit in memory to sign upstream headers, and copies in header strings cannot be wiped: L-4); a malicious operator; or a compromised provider.

## Invariants, and how each is held

Each of SPEC §1's eight invariants holds and is tested across unit, integration, gate, and e2e suites:

| # | Invariant | In practice | Evidence |
|---|---|---|---|
| 1 | The master key is never in the data directory | `kman serve` refuses to start if the master key path resolves inside the data directory (symlinks followed). Backups and copies hold ciphertext only. | E2E & startup checks for direct, symlinked, and env-supplied paths. |
| 2 | Every state change goes through the admin service in one transaction, audited with its actor | Changes commit alongside their audit log entry (`owner`/admin token name, `operator` dashboard actor, or `system:*`). | Service-layer and UI API audit coverage (`adminapi`, `dashboard`, `admin`). |
| 3 | A credential is never shown after entry; virtual-key secrets, admin tokens, and webhook secrets are shown once | Secrets are hashed (`SHA-256`) or envelope-encrypted (`AES-256-GCM`); the planted-secrets sweep verifies HTTP/SSE/HTML/logs/storage hold nothing leaked (`last4` of credentials aside: L-1). | `e2e/ts/secrets.test.ts` (and `e2e/secrets_test.go` while Go remains). |
| 4 | Capped or allowlisted keys never forward an unmetered request | Malformed JSON, duplicate/re-cased `model`, non-string `model`, compressed bodies, and `GET`s without models refuse with `unmetered_request`; missing prices refuse with `unknown_model_price`. | Gateway, meter, and e2e tests (`M-2`, `M-3` caveats below). |
| 5 | The request path takes no locks on registry lookup | The gateway thread owns the proxy listener and reads an immutable snapshot updated by message from the control thread; limiters and meter rollovers stay in that single thread. | `server/src/registry/`, `server/src/run/` tests. |
| 6 | kman makes no network call the operator didn't configure or ask for | Bare install sends 0 packets; GeoIP/update/alert calls occur strictly on explicit action or configured channels/settings. | `scripts/record-network.sh`, `server/gates/offline.ts` (`server/src/pricing/`, `server/src/policy/`). |
| 7 | Price data changes only with a release or an audited price override | Price table is bundled into the executable at build time; overrides commit through `admin` and audit `price_override.*`. | `server/gates/offline.ts`, `server/src/pricing/`. |
| 8 | No listener is public by default; plain HTTP off loopback admin/dashboard is refused | Listeners default to loopback (`127.0.0.1`, plus `[::1]` where dashboard binds). Non-loopback admin requires TLS or explicit `allow_plain_http`; cookie issuance follows origin rules. | `server/src/run/`, `server/src/dashboard/` tests. |

## Threats, one by one

### A virtual key leaks

**What kman does.** A key can only exercise its policy: daily/monthly spend caps (reserved prior to forwarding), allowed models/paths, CIDR/country locks, RPM limit, and bounded lifetime (`max_key_lifetime` 365 days default). Disabling, revoking, or rotating (`grace: 0`) takes effect on the very next request; authentication checks key status after secret verification across every header form (`Authorization`, `x-api-key`, `x-goog-api-key`, `api-key`). The control thread commits the change, sends the updated immutable snapshot to the gateway thread, and waits for acknowledgment before answering the mutation. Real credentials remain opaque to key holders.

**Residual risks.**

- **In-flight streams (M-4):** requests/streams already in flight finish; revocation blocks the *next* request.
- **Reservation overshoot (M-2):** input estimation uses `bytes / 4`; very dense tokenization (code, CJK, emoji) can overshoot input reservations ~3x in flight (output is bounded by `max_tokens`).
- **Price overrides (M-3):** overrides replace the full built-in model entry (tiers and long-context bands are not inherited).

### A client without a key, or brute force on the proxy

**What kman does.** Checksum validation runs before database/snapshot lookup, secrets compare in constant time, and unknown keys, wrong secrets, and canary keys all return `401 invalid_key`. More than 30 invalid keys per minute from an address (IPv6 grouped by `/64`) throttles that address (`429 rate_limited`). Request bodies cap at 32 MiB, stalled bodies close after 30 s (5 min max), total buffered bodies cap at 512 MiB, idle keepalives close at 2 min, and request headers cap at 64 KiB (`S-1` fix).

Without a key, the proxy listener answers only `/kman/healthz` and `/kman/readyz`. Their bodies name which readiness check failed and nothing else (no key, upstream, path or error text), and the readiness probe takes the store's write lock at most once a second however often it is asked.

**Residual risks.** Throttling blocks legitimate keys sharing the throttled client IP for up to 1 minute; behind reverse proxies, configure `trusted_proxies` so real client IPs are evaluated. Anyone who can reach the proxy listener can tell that kman is there and whether it is ready.

### A buggy or hostile app

**What kman does.** Strips inbound auth headers, hop-by-hop headers, and `Forwarded` / `X-Forwarded-*` / `X-Real-Ip` / `Via`, never forwarding app `Host`. Path normalization rejects `.`, `..`, `//`, decoded slashes/controls, `TRACE`, `CONNECT`, and `OPTIONS *`. Cross-host upstream redirects fail closed (`502`); same-upstream redirects rewrite to path-only. `include_usage: false` is overridden and `Accept-Encoding: identity` is enforced on metered OpenAI/Anthropic upstreams so usage always arrives readable.

**Residual risks.** Upstream provider errors echoing masked keys (e.g. `sk-proj-...abcd`: M-1) or generic upstreams echoing request headers return provider text to the calling app.

### Real credentials, master key, and data directory

**What kman does.** Credentials encrypt with AES-256-GCM under a data key wrapped by the master key (`file`, `systemd-creds`, `passphrase`, or `env` source), stored outside the data directory (invariant 1). Before reading any secret, process hardening disables core dumps (`RLIMIT_CORE=0`) and Linux ptrace/mem-read (`prctl(PR_SET_DUMPABLE, 0)`) unless `--allow-debug` is passed — via `node:ffi` in fast mode and the bundled `kman-harden.node` C add-on in safe mode. **Online file-backed rekey** (`POST /ui/api/system/rekey`) generates a new data key and master key, re-encrypts every credential and alert channel secret in one transaction with SQLite `secure_delete(ON)`, swaps the live vault (wiping the old data key), removes the old key file, and scrubs freed database pages (`TestRegression_F8_RekeyLeavesNothingOfTheOldDataKey`).

**Residual risks.**

- **Pre-rekey database copies:** snapshots, `kman.db.pre-<NNNN>` files, and backups created prior to a rekey still open with the pre-rekey master key. After any master-key compromise, destroy old copies and rotate real keys at upstream providers ([Upgrade, rekey and old copies](docs/operator-guide/upgrade.md#replace-the-master-key)).
- **Environment key source & key file permissions (`L-4`):** `KMAN_MASTER_KEY` lives in the process environment (kman warns at startup); key file modes are not rejected if permissive (to accommodate `0444` container secret mounts); JavaScript/Node.js request header strings are not explicitly zeroed.
- **`last4` (`L-1`) & Windows/macOS:** credential last-4 suffixes remain visible so operators know which provider key to rotate. Windows offers no `0600` mode or dumpability locks.

### The bundled Node.js runtime, safe mode, and fast mode

kman ships as a single-file executable embedding a pinned Node.js runtime ([ADR 0024](docs/adr/0024-the-server-moves-to-typescript-on-nodejs.md)). Operators do not install Node separately, and kman locks down the runtime boundary before reading any secret.

**What the bundled runtime adds, and how it is bounded.**

- **Environment and signal injection blocked:** `server/build.mjs` builds the single-file executable with `execArgvExtension: "cli"` (ignoring `NODE_OPTIONS`), `--disable-sigusr1` (preventing `SIGUSR1` from opening the inspector), `--openssl-config=/dev/null` (`NUL` on Windows, blocking `OPENSSL_CONF` library loading), and no `NODE_COMPILE_CACHE`.
- **CLI runtime options refused:** `server/src/cmd/runtime-options.ts` exits before reading any secret if started with any Node option other than `--node-options=--jitless` (safe mode). **Residual risk:** Node evaluates preload flags such as `--require` before JavaScript starts, so keep systemd units and drop-ins writable by root only.
- **`NODE_*` environment variables:** On Linux and macOS, `server/src/cmd/runtime.ts` re-execs kman without any `NODE_*` variables before proceeding. On Windows (which cannot replace its own process), kman deletes `NODE_TLS_REJECT_UNAUTHORIZED`, passes system CA certificates explicitly (so `NODE_EXTRA_CA_CERTS` adds nothing), and refuses to start if `NODE_COMPILE_CACHE`, `NODE_DEBUG`, `NODE_DEBUG_NATIVE`, `NODE_REDIRECT_WARNINGS`, or `NODE_V8_COVERAGE` is set.
- **No backtracking DoS or banned syscalls:** Parsers applied to caller-supplied text avoid catastrophic regex backtracking so input processing runs in bounded time. `oxlint` bans `fs.copyFile` and `fs.cp` in `server/` because `fchown` trips the packaged systemd syscall filter.
- **Runtime security fixes:** The bundled Node.js version and all six platform executable SHA-256 digests are pinned in `server/package.json` and `server/node-runtime.json`. A daily job (`.github/workflows/node-version.yml`) proposes updates using `server/scripts/node-runtime.ts`, and maintainers also monitor Node security posts directly for releases nodejs.org's index does not flag ([SECURITY.md](SECURITY.md#bundled-nodejs-runtime-updates), [Releasing](docs/releasing.md#moving-to-a-newer-node)). Any Node security fix affecting kman triggers a kman release.

**Safe mode (`--node-options=--jitless`).**

- V8's runtime JIT compiler needs memory that is both writable and executable, which conflicts with systemd's `MemoryDenyWriteExecute=yes`. Safe mode turns the JIT compiler off so the packaged Linux `.deb`/`.rpm` service keeps `MemoryDenyWriteExecute=yes` and every other sandbox restriction it has today.
- Because `node:ffi` also requires writable+executable memory, safe mode runs `PR_SET_DUMPABLE=0` and `RLIMIT_CORE=0` through the root-owned C add-on `/usr/lib/kman/kman-harden.node`. That add-on is packaged only in `.deb` and `.rpm`; standalone release archives, Homebrew, and the Docker image run in fast mode.
- `/usr/bin/kman` in the packages is a small static C launcher that automatically adds `--node-options=--jitless` when executable memory is denied, so an operator's copy of an older Go systemd unit keeps running in safe mode without edits.
- Measured at **32 concurrent streams** (CPU and tail latency rise sharply under heavy concurrency; see [Safe mode and fast mode](docs/operator-guide/systemd.md#safe-mode-and-fast-mode)).

**Fast mode (JIT enabled).**

- Default everywhere outside the packaged Linux systemd service (`kman`, `kman serve`, `kman service`, Docker, macOS, Windows), and an explicit root opt-in on the packaged service via `/usr/lib/kman/fast-mode.conf`.
- Measured at **128 concurrent streams**.
- **What fast mode gives up:** On the packaged systemd service, `fast-mode.conf` sets `MemoryDenyWriteExecute=no` and removes `--node-options=--jitless` — and nothing else. An attacker who has already achieved code execution or memory corruption inside kman could then allocate writable and executable memory to run arbitrary machine code.

**The no-outside-programs rule (both modes, packaged systemd unit).**

- `packaging/node/kman.service` blocks executing or loading files from any writable path:
  - `NoExecPaths=/ /run -/dev/hugepages /etc/kman /tmp /var/tmp /dev/shm %S/kman`
  - `ExecPaths=/usr/bin/kman /usr/lib/kman -/usr/lib/x86_64-linux-gnu -/usr/lib/aarch64-linux-gnu -/usr/lib64`
  - `SystemCallFilter=~memfd_create:EPERM` (refuses anonymous memory-only executable files that live on no path)
- Because systemd treats folders named in `ExecPaths=` as writable inside the sandbox, `/usr/lib/kman` and the system library directories must remain root-owned only.
- **Residual risk:** This rule blocks native binaries, scripts, and shared libraries written to disk or memory. It does not stop JavaScript: an attacker who already has arbitrary JavaScript execution inside kman can run more JavaScript or read secrets already in memory.

### The admin API (`/admin/v1`) and `/metrics`

**What kman does.** Strict bearer-token authentication (`Authorization: Bearer kma_…`; session cookies are **never** accepted), SHA-256 token lookup so revocation is immediate, `Cache-Control: no-store`, 1 MiB JSON body limit with strict unknown-field rejection, zero CORS headers, loopback default binding (`0600` Unix sockets also supported), and refusal of unencrypted HTTP on non-loopback addresses without explicit `allow_plain_http`. Admin tokens manage operational state via automation/CI and audit every mutation under the token's name.

**Residual risks.** Keep `admin_listen` and unauthenticated `metrics_listen` private (loopback, SSH tunnel, or TLS + network controls: [TLS and reverse proxies](docs/operator-guide/tls.md)).

### Alert channels

**What kman does.** Zero network egress until a channel is configured ([ADR 0008](docs/adr/0008-no-network-call-unless-configured.md)). Channel URLs seal under the data key (`https://` required except loopback `http://`), never echo in UI/API/errors/logs, and never follow redirects. Webhooks sign payloads with HMAC-SHA256 (`X-Kman-Signature`, timestamp, and `X-Kman-Delivery`). Per-channel workers use 10 s timeouts so slow channels cannot stall canary/incident alerts on healthy channels (`TestCanaryDeadlineGate`).

**Residual risks.** Delivery is at-least-once (deduplicate `X-Kman-Delivery`); unsigned Slack targets trust Slack TLS without HMAC verification; channel delivery failures appear in dashboard status and server logs rather than proxy responses; and outbound alert payloads include caller IP addresses for triage regardless of the admin-API `expose_client_addresses` setting ([ADR 0010](docs/adr/0010-client-addresses-are-opt-in-on-the-admin-api.md)).

### The supply chain

**What kman does.** Single-file Node.js executable builds (`server/build.mjs`) across 6 native targets (`linux/macOS/Windows` × `amd64/arm64`) with pinned Node.js binary SHA-256 digests verified against Node's GPG-signed `SHASUMS256.txt.asc` (`server/node-runtime.json`, `server/scripts/node-runtime.ts`), `--random-seed=1` for deterministic V8 SEA compilation, commit timestamps, stripped Linux executables (`glibc >= 2.28`, `libstdc++`, `libgcc`, `libatomic`), ad-hoc signed macOS binaries, and unsigned Windows `kman.exe`; cosign v3 signature on `checksums.txt`, SLSA Build L2 provenance attestations, SPDX 2.3 SBOMs listing the embedded Node runtime and bundled server/dashboard npm packages, immutable GitHub releases; SHA-256 + signature checks in `install.sh` (Linux/macOS) and `install.ps1` (Windows) with optional `KMAN_REQUIRE_SIGNATURE=1` fail-closed enforcement; SHA-pinned GitHub Actions, Dependabot, `--ignore-scripts` installs, daily `node-version.yml`, and `harden-runner`. Installing through npm, Bun, Deno, or `go install` is unsupported so users run verified release artifacts ([Verify](docs/verify.md)).

**Residual risks.** Without `cosign` or `gh`, installers warn and continue on SHA-256 alone unless `KMAN_REQUIRE_SIGNATURE=1` is set (`M-5`); release workflow jobs combine signing scopes (`M-6`); weekly price datasets come from upstream community repositories reviewed manually via PR (`M-7`); runner system tools (`cc`, `strip`, `codesign`) can change bytes across OS image updates; and Node.js CVEs require a new kman release when nodejs.org ships fixes (nodejs.org's index does not always flag security releases, as with 26.15.1 / CVE-2026-143945).

### Event telemetry (`User-Agent`), unauthenticated key-ID probes, and location rules

**What kman does.** Requests record only reduced `client` labels (`openai-python/3`, `curl/8`, `none`, `unknown`; fuzzed `ClientOf` in max 32 bytes, [ADR 0012](docs/adr/0012-an-event-records-the-calling-client-reduced.md)) rather than raw `User-Agent` headers. Refusals presenting a real `keyID` with a wrong secret still answer uniformly `401 invalid_key`, isolate attribution from real caller counts/places/learning, and detect retired secrets (`retired_secret`, 30-day hash window). Location rules (`new_country`, `new_asn`, `new_network`, `new_client`) execute transactionally in the event writer ([ADR 0015](docs/adr/0015-the-location-rules-run-in-the-transaction-that-records-a-new-place.md)), withholding caller IPs/networks unless `expose_client_addresses` is on ([ADR 0010](docs/adr/0010-client-addresses-are-opt-in-on-the-admin-api.md)). Known sources bound CIDRs (`/16` IPv4, `/32` IPv6 max) and forbid `none`/`unknown` clients so rules cannot be trivially blinded.

## Dashboard

The dashboard is an embedded React 19 + TypeScript SPA served under `/ui/` from SEA assets (`ui/<path>`, built from `web/` into `internal/dashboard/spadist/`) behind `server/src/dashboard/` HTTP handlers, browser-native Argon2id password authentication, persistent revocable SQLite sessions, and step-up checks ([ADR 0022](docs/adr/0022-embedded-react-dashboard-password-auth-and-persistent-sessions.md)).

The threat model covers both **malicious web pages / sibling `localhost` servers** in the operator's browser and **local users on shared hosts**.

### Browser authentication, onboarding setup tokens, and password recovery

**What kman does.**

- **One-time setup token on unconfigured boot:** Plain `kman` or `kman serve` prints an ephemeral setup URL (`/ui/setup/<token>`) only when no operator password credential (`operator_auth`) exists. Once redeemed via `POST /ui/api/auth/setup/<token>`, the token is consumed atomically, `operator_auth` stores an Argon2id password hash (`TestProductionArgon2Defaults`), and no second setup can run (`TestSetupPendingAndSetupTokenLifecycle`).
- **Login backoff & host-only recovery:** Failed login attempts experience progressive exponential backoff (`TestLoginWithPasswordBackoffAndAudit`). Host recovery requires local access to `master.key` via `kman reset-password`, which invalidates all active browser sessions and mints a fresh setup token.
- **Persistent, revocable sessions & step-up confirmation:** Session tokens are kept hashed in SQLite (`dashboard_sessions`), surviving restarts up to 12 h idle / 7 d max (or 30 d with *Remember me*), listing active sessions under **Settings → Security**, and immediately invalidating on logout, single/bulk revoke, password change/reset, or online database restore (`TestBrowserSessionPersistenceCheckPeekAndExpiry`, `TestBrowserSessionListingLogoutRevokeAndEndedHub`). High-risk mutations (`/ui/api/system/restore`, `/ui/api/system/rekey`, operator password change, creating/rotating/revoking admin tokens, updating/syncing/deleting upstreams, updating/deleting credentials, downloading backups, and data pruning) require password confirmation within a 5-minute step-up window (`TestStepUpAndPasswordChangeAndResetInvalidation`). Emergency leak-containment actions (disabling, revoking, or rotating keys, and credential compromise) intentionally omit step-up so nothing slows containment during an active leak ([ADR 0022](docs/adr/0022-embedded-react-dashboard-password-auth-and-persistent-sessions.md)).

### Script injection (XSS) and strict Content Security Policy

**What kman does.**

- **Strict zero-inline CSP:** Every `/ui/*` response sets `script-src 'self'`, `style-src 'self'`, `frame-ancestors 'none'`, `object-src 'none'`, `worker-src 'none'`, `base-uri 'none'`, and `Referrer-Policy: same-origin` (`TestDashboardSecurityHeaders`). Playwright runs every browser test with strict CSP failure hooks verifying zero inline script or style violations (`web/e2e/security.spec.ts`).
- **Safe rendering of untrusted proxy/GeoIP text:** React JSX auto-escapes untrusted inputs (`User-Agent` clients, request methods/paths, key notes/tags, canary locations, GeoIP ASN names); non-printable control/bidirectional characters are escaped/isolated with `<bdi>` (`TestUIAPIDashboardLogsNoSecrets` and Vitest XSS/escaping checks).
- **No dynamic code execution:** Static React/Vite assets compile ahead of time with pinned Node and no CDN scripts.

### Cross-origin attacks, DNS rebinding, and sibling `localhost` ports

**What kman does.**

- **Origin & CSRF defenses:** Same-origin CSRF checks (`Sec-Fetch-Site` + `Origin` in `server/src/dashboard/origin.ts`) guard all state-changing `/ui/api/*` endpoints (`POST`, `PATCH`, `PUT`, `DELETE`), rejecting cross-site and sibling-port same-site requests (`TestUIAPISetupAuthHostCSRFAndStepUp`, `TestUIAPIHTTPSOriginRequiresHTTPSOriginHeaderOnMutations`).
- **Host allowlist:** Requests must match the configured dashboard origin (`kman.localhost:<port>` or `dashboard.url`); DNS-rebound names fail with `421` (`TestDashboardRefusesAForeignHost`).
- **Dual-stack loopback reservation:** On loopback addresses kman binds both `127.0.0.1` and `[::1]`, failing closed if another local process holds either (`cmd/kman/listener_test.go`).
- **Cookie & API isolation:** Session cookies (`__Host-kman_session_<port>` over HTTPS, `kman_session_<port>` over loopback HTTP) carry `HttpOnly; SameSite=Strict`, isolate from `localhost` development servers via `kman.localhost`, and are explicitly ignored by `/admin/v1/*` and `/metrics` (`TestADashboardCookieIsNeverAccepted`, `TestMetricsRefusesTheDashboardCookie`).
- **`Clear-Site-Data` hygiene:** Only successful setup, login, logout, and reset-password transitions emit `Clear-Site-Data`; cross-origin or rejected requests never clear storage (`TestARefusedRequestToAnAuthEndpointClearsNothing`).

**Residual risks.** As documented in [ADR 0016](docs/adr/0016-the-dashboard-signs-in-on-its-own-host-name-and-its-sessions-end-when-kman-stops.md) and [the v0.3.0 review](docs/security-review-v0.3.0.md), browsers scope cookies by host rather than port; over shared loopback hosts where an untrusted local user can bind another port on `kman.localhost`, terminate TLS on a dedicated hostname via `dashboard.url` so `Secure` cookies protect transport. Also note under WSL2, Docker Desktop, or SSH tunnels, port forwarding occurs on the client side outside `kman`'s socket check.

### Secrets in the browser

**What kman does.** Show-once secrets (virtual keys, rotated keys, canary snippets, admin tokens, webhook signing secrets) are returned once in creation/rotation mutation JSON and never stored in `localStorage`/`sessionStorage`, URLs, logs, or GET endpoints (`TestPlantedSecretsAppearOnlyWhereTheyAreMeantTo`). Every `/ui/*` and `/ui/api/*` response sets `Cache-Control: no-store`. Closing dialogs clears in-memory React state, and sign-out / `401` redirects immediately unmount secret views (`web/e2e/security.spec.ts`). Note that system clipboards, browser extensions, and password managers remain outside kman's boundary once the operator copies a secret.

### `kman demo` isolation

**What kman does.** `kman demo` runs in a clean temporary directory with an ephemeral master key, built-in mock upstream, documentation test IPs, and zero outbound network traffic (`scripts/record-network.sh`). It refuses `--config-dir`, ignores `KMAN_ADMIN_URL`, `KMAN_ADMIN_TOKEN`, and all `KMAN_*` config overrides, renders a persistent `DEMO` indicator across the UI, exposes demo login via `/ui/api/auth/demo` only when running in demo mode (`TestCreateDemoSessionRefusesNonDemoAndIssuesSessionInDemo`, `TestUIAPIDemoLoginEndpoint`), and deletes its temporary directory on graceful shutdown (`web/e2e/demo.spec.ts`, `e2e/demo_test.go`).

## Assumptions

1. **Trusted host & OS user isolation:** root and users able to read `~/.config/kman` / `%APPDATA%\kman` own the install.
2. **TLS off loopback:** put TLS (or an SSH tunnel) in front whenever proxy keys or dashboard cookies traverse untrusted networks ([TLS and reverse proxies](docs/operator-guide/tls.md)).
3. **Separate backups of `master.key`:** never store database backups alongside `master.key`.
4. **Provider-reported usage accuracy:** kman trusts provider usage figures (and charges reservations when omitted).
5. **System clock accuracy:** spend period boundaries and key/session expirations follow the host clock.

## How this is checked

Regression and security checks run continuously in CI (`npm --prefix server test`, `npm --prefix server run lint`, `npm --prefix e2e/ts test`, `npm --prefix tools/ts test`, `npm --prefix web run test:e2e`, plus the Go suite while Go remains):

- **Secret leakage sweep (`e2e/ts/secrets.test.ts`):** drives proxy, `/admin/v1`, and `/ui/api/*` flows with planted secrets and asserts no unexpected leaks across logs, events, HTTP bodies, and responses.
- **Browser security & strict CSP (`web/e2e/security.spec.ts`, `web/e2e/auth-onboarding.spec.ts`):** Playwright suite asserting zero CSP violations, no secret retention across navigation/back/reload, login/setup/step-up flows, and session revocation.
- **Systemd sandbox & no-outside-programs check (`server/testing/unit/unit.check.ts`):** runs the packaged unit under real systemd on `amd64` and `arm64` in both safe mode and fast mode, verifying hardening and that executables/libraries dropped into writable folders or memory cannot run.
- **Zero-egress check (`scripts/record-network.sh`):** Linux user-namespace trace proving bare `kman serve`, `kman demo`, and idle dashboard serving send 0 network packets.
- **Architectural & runtime-boundary gates (`server/gates/`, `server/src/cmd/`):** enforce DAG module boundaries, clock seams, module test coverage, offline pricing/GeoIP modules, refused CLI runtime options, stripped/refused `NODE_*` env vars, and `fs.copyFile`/`fs.cp` bans.
