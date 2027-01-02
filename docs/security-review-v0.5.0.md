# Security review of v0.5.0 (Node.js port)

Full pre-release security review of the TypeScript on Node.js single-file server port ([PR #327](https://github.com/kiranscript/kman/pull/327), [ADR 0024](adr/0024-the-server-moves-to-typescript-on-nodejs.md), tracking [issue #325](https://github.com/kiranscript/kman/issues/325)), in the shape of [the review of v0.1.0](security-review-v0.1.0.md), [the review of v0.3.0](security-review-v0.3.0.md), and [the review of v0.4.0](security-review-v0.4.0.md). Reviewed against `main` (`11a30c4`) on branch `fix/ci-and-node-security-review`.

## Result

| Severity | Count | State |
|---|---|---|
| Critical | 0 | |
| High | 1 (`H-1`) | fixed in this review, test-first |
| Medium | 10 (`M-1` to `M-10`) | fixed in this review, test-first |
| Low / informational | 13 fixed (`L-1` to `L-13`); 7 open (`O-1` to `O-7`) | open items documented with drafted issues below |

No secret leaked to logs, responses, storage, or browser state; a bare install and `kman demo` sent **0 packets** off the machine; and the SEA runtime boundary blocked `NODE_OPTIONS`, `NODE_*` environment injection, `OPENSSL_CONF`, `SIGUSR1`, and disallowed `--node-options` flags while enforcing Linux `RLIMIT_CORE=0` and `PR_SET_DUMPABLE=0`.

One **High** finding was discovered and fixed test-first:

- **`H-1` (Node HTTP/2 lowercase `:method` bypass):** On TLS listeners serving HTTP/2, Node.js delivers the `:method` pseudo-header without case-folding, whereas `http.ClientRequest` uppercases outbound methods. A lowercase `:method: trace` or `:method: connect` bypassed `req.method === "TRACE" || req.method === "CONNECT"` and matched wildcard `* /...` path rules, transmitting a real `TRACE` request carrying the upstream credential. Fixed in `server/src/policy/paths.ts` and `server/src/gateway/gateway.ts`.

Ten **Medium** findings were discovered and fixed test-first (`M-1` multi-`Location` 3xx redirect bypass; `M-2` body-buffer preallocation amplification & unclamped doubling; `M-3` cap-only strict `model` parsing and endpoint/tier reservation hardening; `M-4` regression of v0.3.0 `L-3` / partial v0.1.0 `S-1` unread-body socket holds on early refusals; `M-5` `/ui/api/v1/events/stream` bypassing browser session stream guards; `M-6` `HEAD` stream-slot exhaustion on `/ui/api/stream` and `/admin/v1/events/stream`; `M-7` stream disconnect slot/timer cleanup and `bodyTimeoutMs`/write deadlines; `M-8` canary priority starvation under disabled-key or ordinary alert floods; `M-9` SQLite backup schema validation (`enableDefensive`, `trusted_schema = OFF`, rejecting injected views/virtual tables/triggers/tables); `M-10` pre-swap restore dry-run validation and rekey vault-swap ordering).

Thirteen Low/Informational items were fixed (`L-1` to `L-13`), and seven Low/Informational items remain open or accepted by design (`O-1` to `O-7`, including three carried over from v0.4.0). All Critical, High, and Medium findings are closed.

**What was not run.** Safari (any version), Edge, Windows, and macOS native builds and browsers; live `.deb`/`.rpm` systemd unit verification under real systemd (`server/testing/unit/unit.check.ts`, run in CI on Linux `amd64`/`arm64`); live TLS reverse proxy / `ssh -L` tunnel; desktop OS browser launch (`xdg-open`/`open`/`rundll32.exe`); and OWASP ZAP active scan against the Node binary (XSS, CSP, CSRF, host isolation, and auth boundaries were verified by Playwright `web/e2e/security.spec.ts` and 85 live probes). See [What this review did not cover](#what-this-review-did-not-cover).

## Method

- **Four parallel full-codebase audits against [`THREAT-MODEL.md`](../THREAT-MODEL.md), `SPEC.md` §1 invariants, and ADRs 0004–0024:**
  1. *Runtime, Vault, Store, and Threading:* `server/build.mjs`, `packaging/node/launcher.c`, `packaging/node/kman.service`, `packaging/node/harden.c`, `server/src/cmd/` (`runtime.ts`, `runtime-options.ts`, `harden.ts`, `serve.ts`, `init.ts`, `reset-password.ts`, `update.ts`, `config.ts`, `demo.ts`), `server/src/vault/`, `server/src/store/`, and `server/src/run/` (`control-thread.ts`, `gateway-thread.ts`, `backup-thread.ts`, `listeners.ts`, `messages.ts`).
  2. *Gateway, Tokens, Registry, Policy, Limiter, Pricing, and Meter:* `server/src/gateway/`, `server/src/token/`, `server/src/registry/`, `server/src/policy/`, `server/src/limiter/`, `server/src/pricing/`, `server/src/meter/`, and `server/src/profiles/`.
  3. *Dashboard, Admin API, Admin Service, and React SPA:* `server/src/dashboard/`, `server/src/adminapi/`, `server/src/admin/`, `server/src/run/admin-side.ts`, `web/src/auth/`, `web/src/api/`, `web/src/components/ShowOnceSecretModal.tsx`, and `web/src/pages/`.
  4. *Events, Detection, Alerts, GeoIP, and Historical Regression Audit:* `server/src/events/`, `server/src/detect/`, `server/src/alerts/`, `server/src/run/events.ts`, `server/src/run/outbox.ts`, `server/src/policy/geoip.ts`, `server/src/policy/mmdb.ts`, and every finding from [v0.1.0](security-review-v0.1.0.md), [v0.3.0](security-review-v0.3.0.md), and [v0.4.0](security-review-v0.4.0.md).
- **Live probes against the compiled single-file executable (`server/build/kman`, built with pinned Node `26.15.1`):**
  - [`scripts/review-v0.4.0/auth_and_boundary_probes.py`](../scripts/review-v0.4.0/README.md): 46/46 passed.
  - [`scripts/review-v0.4.0/stream_probes.py`](../scripts/review-v0.4.0/README.md): 4/4 passed.
  - [`scripts/review-v0.5.0/node_port_probes.py`](../scripts/review-v0.5.0/README.md): 35/35 passed.
  - [`scripts/record-network.sh`](../scripts/record-network.sh): **0 packets** on a bare install + dashboard + demo; `--control` confirmed 4 UDP packets to DNS `:53` when dialing `api.openai.com`.
- **Automated test, parity, and gate suites:** Node server unit tests + Go-parity tests (`KMAN_GO_BIN`), `server/gates/*`, `oxlint --type-aware --deny-warnings`, `tsc`, `npm audit`, `web` Vitest + Playwright browser suite against `server/build/kman`, `e2e/ts` (`--node` and `--node --safe`), `tools/ts`, and Go tests including `releasecheck` and `docs_test.go`.

## Threats, one by one

| # | Threat (`THREAT-MODEL.md` & ADR 0024) | Verdict | Evidence |
|---|---|---|---|
| 1 | Bundled Node.js SEA runtime escape, env/signal injection, and core/mem dumps | Holds (`L-1`–`L-4` fixed) | `server/build.mjs` sets `execArgvExtension: "cli"`, `--disable-sigusr1`, and `--openssl-config=/dev/null` (`NUL` on Windows). `runtime.ts` strips all `NODE_*` variables via re-exec on POSIX (and guards them on Windows); `runtime-options.ts` refuses every `--node-options` value except `--jitless`. Verified live in `node_port_probes.py` (7/7 runtime checks including `SIGUSR1`, `RLIMIT_CORE=0`, and `/proc/<pid>/mem` `EACCES` via `kman-harden.node`). `L-1` moved `hardened()` ahead of config/store open in `reset-password`; `L-2` extended Invariant #1 to `systemd-creds`; `L-3` removed C99 VLA in `packaging/node/launcher.c`. |
| 2 | Leaked virtual key escaping policy, paths, or reading credentials | High & Medium found, fixed (`H-1`, `M-1`, `L-5`, `L-6`) | `H-1` closed HTTP/2 lowercase `:method` bypass (`trace`, `connect`, etc.) in `policy/paths.ts` and `gateway/gateway.ts`. `M-1` closed duplicate/empty-first `Location` 3xx redirect bypass. `L-5` strips all `x-forwarded-*` headers; `L-6` filters hop-by-hop response trailers and guards zero-length chunks. Secret-leak sweep (`e2e/ts/secrets.test.ts`) passes in fast and safe modes. |
| 3 | Spend cap bypass, unmetered forwarding, or reservation shrinkage | Medium found, fixed (`M-3`) | `M-3` enforces strict `modelOf(body)` for cap-only keys (`requiresMetering`), enforces profile/endpoint-native output token fields (`max_output_tokens` on `/responses`, `max_tokens`/`max_completion_tokens` on `/completions`, `max_tokens` on Anthropic), prevents `service_tier` from downgrading Anthropic `speed: "fast"`, and falls back to dearest tier on conflicting `service_tier`. Verified in `gateway/spend.test.ts` and `node_port_probes.py`. |
| 4 | Unauthenticated or keyed DoS (slow bodies, memory amplification, stream exhaustion) | Mediums found, fixed (`M-2`, `M-4`, `M-6`, `M-7`) | `M-2` eliminates 1 MiB speculative body preallocation from untrusted `Content-Length`, clamps chunked growth to `maxBody`, checks `stated > maxBody` before `100 Continue`, and guards huge `Content-Length` digits. `M-4` closes unread-body HTTP/1.1 connections on early refusals (`Connection: close` + linger destroy) and keeps `bodyTimeoutMs` active until body completes. `M-6` stops `HEAD` from consuming SSE stream slots. `M-7` adds disconnect guards, `liftBodyTimeout`, and 15 s write deadlines to SSE streams. |
| 5 | Browser auth, CSRF, host isolation, XSS, step-up, and secret retention | Holds (`M-5`, `L-7` fixed; `O-2`, `O-5` open) | `auth_and_boundary_probes.py` (46/46), `stream_probes.py` (4/4), and Playwright `web/e2e/security.spec.ts` pass against `server/build/kman`. `M-5` removed `/ui/api/v1/events/stream` from the dashboard mount so every browser stream enforces session revocation, expiry, and caps. `L-7` clears `ShowOnceSecretModal` immediately when `reauthOpen` triggers on remote revocation. |
| 6 | Malicious SQLite backup restore or partial-failure corruption during restore/rekey | Mediums found, fixed (`M-9`, `M-10`; `O-3` open) | `M-9` enables `db.enableDefensive(true)` and `PRAGMA trusted_schema = OFF` and rejects backups containing views, virtual tables, injected/tampered triggers, or unexpected tables. `M-10` dry-runs `load()`, `loadSettings()`, `publishedOverrides()`, and `check()` against the staged backup before swapping live state, and swaps the live vault in `rekeyMasterKey()` before best-effort `.before-rekey` cleanup. Verified in `store/restore.test.ts`, `admin/system.test.ts`, and `node_port_probes.py`. |
| 7 | Canary & detection alert suppression, ordering, or formatting injection | Medium found, fixed (`M-8`, `L-8`, `L-9`) | `M-8` gives canaries a dedicated `Outbox` lane (`mostCanary = 4096`) drained ahead of disabled-key events, runs `alerts.urgent` ahead of the store writer, and preempts ordinary `Courier` backlogs on priority wakes. `L-8` strips Unicode bidi format chars (`\p{Cf}`) and clamps `asOrg` at 512 runes on event emission (64 runes in alerts/detections). `L-9` closes the GeoIP stat-open TOCTOU with `O_NONBLOCK` + `fstatSync`. |
| 8 | Zero unconfigured network egress & ambient proxy immunity (Invariant #6, ADR 0008) | Holds | `scripts/record-network.sh server/build/kman` recorded **0 packets** across `serve`, dashboard, and `demo`; `--control` recorded only the 4 expected DNS packets for `api.openai.com`. `node_port_probes.py` verified `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`/`NODE_USE_ENV_PROXY=1` send 0 connections to a trap proxy. `server/gates/offline.ts` enforces offline `pricing/` and `policy/`. |
| 9 | Supply chain and npm dependencies | Holds | `npm --prefix server audit` reports **0 vulnerabilities**; runtime Node `26.15.1` digests pinned in `server/node-runtime.json`; `web/` has 1 high advisory in dev-only `ws` (test/build toolchain, not shipped in `internal/dashboard/spadist/`). |

## Findings

### H-1 High, fixed: HTTP/2 lowercase `:method` bypassed `TRACE`/`CONNECT` blocking and forwarded real credentials

**Evidence.** On TLS proxy listeners (`node:http2`), Node passes the client's `:method` pseudo-header verbatim in `req.method` without uppercasing. In `server/src/policy/paths.ts`, wildcard path rules (`* /...`, including the built-in Slack preset and any `* /**` upstream) matched any `method` string when `rule.method === ""`. In `server/src/gateway/gateway.ts:198`, the safety check compared `req.method === "TRACE" || req.method === "CONNECT"` case-sensitively, then passed `method: req.method!` to `http.request`, which calls `.toUpperCase()` on the wire. A virtual key holder sending HTTP/2 `:method: trace` to a wildcard upstream caused kman to transmit `TRACE /...` with the real upstream credential; any upstream supporting `TRACE` echoed the credential back to the caller.

**Fix** (`server/src/policy/paths.ts`, `server/src/gateway/gateway.ts`; tests in `server/src/gateway/tls.test.ts` and live HTTP/2 over TLS probe in `scripts/review-v0.5.0/node_port_probes.py`). Both `Paths.match` and `Gateway.#forward` now reject any method not matching `/^[A-Z]+$/` as well as `TRACE` and `CONNECT` with `403 path_not_allowed`.

### M-1 Medium, fixed: duplicate or empty-first `Location` headers on 3xx responses bypassed redirect blocking

**Evidence.** Node's `response.headers.location` returns only the first `Location` header value. When an upstream returned `Location: ` (empty) followed by `Location: https://evil.example/`, `response.headers.location` was `""` (falsy), skipping the `if (location && ...)` redirect check in `server/src/gateway/gateway.ts` while `returnedHeaders(response.rawHeaders, ...)` forwarded the second off-host `Location` header verbatim. Sending two conflicting `Location` headers also checked only the first.

**Fix** (`server/src/gateway/gateway.ts`; tests in `server/src/gateway/headers.test.ts` and `scripts/review-v0.5.0/node_port_probes.py`). On any `300–399` response, kman inspects every `Location` entry in `response.rawHeaders` case-insensitively, validates every non-empty value through `keepOnKman`, fails closed with `502 upstream_unavailable` if any value is off-host or if more than one distinct target is present, and collapses multiple `Location` entries to the single rewritten path without mutating `IncomingMessage.rawHeaders`.

### M-2 Medium, fixed: untrusted `Content-Length` preallocation and unclamped buffer doubling bypassed `#buffered` bounds

**Evidence.** `server/src/gateway/body.ts` grew request body buffers with `Buffer.allocUnsafeSlow(Math.max(size + chunk.length, 2 * body.length, Math.min(stated, 1 MiB)))` while charging only `chunk.length` to `Gateway.#buffered`. Opening 1,000 keyed requests claiming `Content-Length: 1048576` and sending 1 byte each charged only 1,000 bytes against `maxBuffered` (512 MiB) while allocating ~1 GiB of unpooled external memory. Chunked bodies past `maxBody / 2` also doubled without clamping to `bounds.maxBody`. Additionally, `Gateway.#buffer` sent `100 Continue` before checking `stated > bounds.maxBody`, and `statedLength` did not guard non-digit strings or values exceeding `Number.MAX_SAFE_INTEGER`.

**Fix** (`server/src/gateway/body.ts`, `server/src/gateway/gateway.ts`; tests in `server/src/gateway/body.test.ts`). Removed speculative `initialBuffer` preallocation, clamped buffer growth to `Math.min(cap, Math.max(size + chunk.length, 2 * body.length))` where `cap = stated > 0 ? Math.min(stated, bounds.maxBody) : bounds.maxBody`, rejected `stated > bounds.maxBody` before `res.writeContinue()`, and validated `statedLength` with `/^\d+$/` + `Number.isSafeInteger` (mapping overflow to `Infinity` -> `413`).

### M-3 Medium, fixed: cap-only keys bypassed strict `model` parsing and accepted cross-endpoint / tier reservation downgrades

**Evidence.**
1. `server/src/gateway/judge.ts` ran strict `modelOf(body)` only when `key.compiled.needsModel` (`allowed_models`) was set. Cap-only keys (`daily_cap_micro` / `monthly_cap_micro` without `allowed_models`) relied solely on `profile.ask(body)`, which accepted duplicate `"model"` keys (last-wins), re-cased `"Model"` siblings, and malformed trailing JSON (contrary to Invariant #4).
2. `profile.ask(body)` accepted `max_tokens`, `max_completion_tokens`, and `max_output_tokens` on every route and profile, allowing an ignored parameter (e.g., `max_output_tokens: 1` on `/v1/chat/completions` or Anthropic `/v1/messages`) to shrink pre-forward reservations on compatible upstreams.
3. Sending `"speed": "fast"` followed by `"service_tier": "standard"` overwrote `serviceTier` from `"fast"` (6× Anthropic rate) to `"standard"` (1× base schedule), and duplicate `"service_tier"` values picked the last (potentially cheaper) tier rather than failing safe to the dearest tier.

**Fix** (`server/src/gateway/judge.ts`, `server/src/profiles/request.ts`, `server/src/profiles/profile.ts`, `server/src/gateway/gateway.ts`; tests in `server/src/gateway/spend.test.ts` and `scripts/review-v0.5.0/node_port_probes.py`). `reserve()` now runs `modelOf(body)` for every `strict` (`requiresMetering`) key on metered profiles, and uses endpoint-aware `askForReservation(path, body)` which honors only native output-limit fields per profile/endpoint and falls back to `serviceTier = ""` (dearest schedule in `Table.estimate`) whenever `speed: "fast"` is combined with `service_tier` or `service_tier` is duplicated/invalid.

### M-4 Medium, fixed (regression of v0.3.0 `L-3` / partial v0.1.0 `S-1`): early refusals with unread request bodies left HTTP/1.1 connections open

**Evidence.** `server/src/token/http.ts:answer()` sent early refusal responses (`401`, `403`, `405`, `421`) without closing HTTP/1.1 sockets that still had unread request bodies, `readBody()` did not pause/detach listeners on overflow, and `server/src/run/listeners.ts` cleared `bodyTimeoutMs` unconditionally in `finally` as soon as the handler returned. An unauthenticated client sending `POST /admin/v1/keys`, `POST /ui/api/auth/login` (foreign `Host`), or `POST /kman/healthz` with `Content-Length: 100000` and 5 bytes held the socket open until the 2-minute idle timeout instead of closing immediately.

**Fix** (`server/src/token/http.ts`, `server/src/run/listeners.ts`; tests in `server/src/run/listeners.test.ts` and live checks in `scripts/review-v0.5.0/node_port_probes.py`). `answer()` now sets `Connection: close` and schedules a 50 ms linger `destroySoon()` when `!req.complete` on HTTP/1.x, `readBody()` detaches listeners and calls `req.pause()` on overflow, and `listeners.ts` clears `bodyTimeoutMs` in `finally` only when `req.complete || res.closed || !res.shouldKeepAlive`.

### M-5 Medium, fixed: `/ui/api/v1/events/stream` exposed admin SSE directly to browser sessions

**Evidence.** `server/src/run/admin-side.ts` mounted the full `adminAPIAt("/ui/api/v1", ...)` router under the dashboard, including `GET /ui/api/v1/events/stream`. Unlike `/ui/api/stream`, the admin stream handler did not watch `admin.sessionEnds`, did not check browser session idle/absolute expiry, and consumed the 16-slot global admin stream pool rather than the per-session 4-slot dashboard pool. A browser session opening `/ui/api/v1/events/stream` continued receiving live proxy events after logout or password reset and could starve `/admin/v1/events/stream`.

**Fix** (`server/src/run/admin-side.ts`, `server/src/adminapi/handler.ts`; tests in `server/src/run/dashboard.test.ts` and `scripts/review-v0.5.0/node_port_probes.py`). Disabled `route.kind === "stream"` on the `/ui/api/v1` dashboard mount so `/ui/api/v1/events/stream` returns `404`; browser clients use `/ui/api/stream` exclusively.

### M-6 Medium, fixed: `HEAD` on SSE endpoints permanently leaked stream slots

**Evidence.** Both `server/src/dashboard/uiapi.ts` (`/ui/api/stream`) and `server/src/adminapi/handler.ts` (`/admin/v1/events/stream`) accepted `HEAD` alongside `GET` and handed `HEAD` requests into `MessageStream`. Because Node suppresses body writes on `HEAD`, `res.write` callbacks never completed or tore down the stream until client disconnect or shutdown, allowing 4 `HEAD` requests per session (or 16 on `/admin/v1`) to lock out live streams.

**Fix** (`server/src/dashboard/uiapi.ts`, `server/src/adminapi/handler.ts`; tests in `server/src/dashboard/uiapi.test.ts`, `server/src/adminapi/events.test.ts`, and `scripts/review-v0.5.0/node_port_probes.py`). `HEAD` on stream routes now writes `200 text/event-stream` headers and calls `res.end()` immediately without acquiring a stream slot.

### M-7 Medium, fixed: SSE stream handlers lacked early-disconnect cleanup, `bodyTimeoutMs` lift, and admin write deadline

**Evidence.** `server/src/dashboard/stream.ts` and `server/src/adminapi/stream.ts` did not call `liftBodyTimeout(req)` and did not re-check `res.closed || hasLeft(res)` around subscription setup, allowing a client that disconnected during setup to leak a stream slot and 15 s keepalive interval. `adminapi/stream.ts` also omitted a per-frame `sendWithinMs` deadline, letting a stalled admin stream linger indefinitely.

**Fix** (`server/src/dashboard/stream.ts`, `server/src/adminapi/stream.ts`). Both stream handlers now call `liftBodyTimeout(res.req)`, guard setup with `res.closed || hasLeft(res)` before and after acquiring a slot, and `adminapi/stream.ts` enforces `sendWithinMs = 15_000`.

### M-8 Medium, fixed: canary alerts could be crowded out or delayed by disabled-key or ordinary alert floods

**Evidence.**
1. `server/src/run/outbox.ts` placed canary uses and disabled-key uses in one shared `#urgent` queue (`mostPriority = 8192`). Flooding a leaked disabled key filled `#urgent` and dropped new canary events before they reached the control thread.
2. `server/src/run/events.ts` dispatched batches to the SQLite event writer before `alerts.urgent`.
3. `server/src/alerts/courier.ts` drained up to 50 ordinary outbox alerts sequentially inside `#round()` before checking for newly arrived priority alerts.

**Fix** (`server/src/run/outbox.ts`, `server/src/run/events.ts`, `server/src/alerts/courier.ts`, `server/src/alerts/alerts.ts`; tests in `server/src/run/outbox.test.ts` and `server/src/alerts/alerts.test.ts`). Added a dedicated `#canary` lane (`mostCanary = 4096`) drained ahead of `#urgent`, registered `alerts.urgent` ahead of the store writer, and preempted ordinary `Courier.#round()` iterations immediately when `Alerts.wake()` flags busy couriers.

### M-9 Medium, fixed: SQLite backup inspection lacked defensive mode and accepted injected views, virtual tables, and triggers

**Evidence.** `server/src/store/restore.ts:inspectBackup()` opened uploaded backups without `db.enableDefensive(true)` or `PRAGMA trusted_schema = OFF`, and checked only `quick_check(1)`, `user_version`, `meta`, and `data_keys`. An attacker with elevated dashboard access (or a tampered backup file) could upload a SQLite database containing a recursive-CTE `VIEW`, an FTS5 `VIRTUAL TABLE`, an unexpected table, or an arbitrary/tampered `TRIGGER` that executed when kman migrated or queried the restored database. `server/src/store/store.ts` also did not call `db.enableDefensive(true)` on live connections.

**Fix** (`server/src/store/store.ts`, `server/src/store/restore.ts`; tests in `server/src/store/restore.test.ts` and live probes in `scripts/review-v0.5.0/node_port_probes.py`). Enabled `db.enableDefensive(true)` on all connections and `PRAGMA trusted_schema = OFF` during `inspectBackup()`, and validated `sqlite_master` to reject any `VIEW`, `VIRTUAL TABLE`, unexpected table name, or trigger other than the exact `audit_log_no_update` / `audit_log_no_delete` `RAISE(ABORT)` triggers on `audit_log`.

### M-10 Medium, fixed: restore swapped live state before validating config load, and rekey swapped vault after key-file cleanup

**Evidence.**
1. `server/src/admin/system.ts:restoreDatabase()` called `store.replace(stage)` before running `load(store, newVault)`, `loadSettings`, `publishedOverrides`, or `admin.options.check`. A backup with valid SQLite structure and decryptable secrets but malformed JSON in `settings`, `price_overrides`, or `policy_json` failed *after* replacing the live database file and ending all sessions.
2. `server/src/admin/system.ts:rekeyMasterKey()` called `keyFile.keep()` (deleting `.before-rekey`) before `vault.become(afterVault)`. If unlinking `.before-rekey` threw after the DB transaction had committed, `vault` kept the retired DEK while disk held the new key and DB.

**Fix** (`server/src/admin/system.ts`; tests in `server/src/admin/system.test.ts` and `scripts/review-v0.5.0/node_port_probes.py`). `restoreDatabase()` now dry-runs `load()`, `loadSettings()`, `publishedOverrides()`, and `check()` against `Store.open(stage, now())` (wiping dry-loaded secrets and closing the staged handle) before entering `store.replace(stage)`. `rekeyMasterKey()` now swaps `vault.become(afterVault)` immediately upon DB commit, wraps `keyFile.keep()` as best-effort cleanup, and retries `store.forgetReplaced()` once if busy.

### Low / Informational findings fixed (`L-1` to `L-13`)

- **`L-1` (`server/src/cmd/reset-password.ts`):** Moved `if (!allowDebug) hardened()` before `loadConfig` and `Store.open` so `RLIMIT_CORE=0` and `PR_SET_DUMPABLE=0` are active before opening the database.
- **`L-2` (`server/src/cmd/serve.ts`, `server/src/cmd/init.ts`):** Extended Invariant #1 (master key never inside data directory) to cover `key_source: systemd-creds` (`$CREDENTIALS_DIRECTORY/master.key`).
- **`L-3` (`packaging/node/launcher.c`):** Replaced unchecked stack C99 VLA `char *safe[argc + 2]` with `calloc` + `NULL` check + `free`.
- **`L-4` (`server/src/vault/passphrase.ts`):** Wrapped `sealingKey()` in `try/finally { passphrase.fill(0); }` so passphrases are wiped even when `scrypt` throws.
- **`L-5` (`server/src/gateway/headers.ts`):** Stripped all `x-forwarded-*` headers outbound rather than only six enumerated names (tested in `gateway/headers.test.ts` and `node_port_probes.py`).
- **`L-6` (`server/src/gateway/gateway.ts`):** Filtered upstream response trailers through `returnedHeaders()` to drop hop-by-hop headers, and added `if (chunk.length === 0) return;` before `writeChunk` to prevent premature `0\r\n\r\n` framing.
- **`L-7` (`web/src/components/ShowOnceSecretModal.tsx`, `web/src/auth/AuthProvider.tsx`):** Added `useOptionalAuth()` so `ShowOnceSecretModal` calls `onClear()` immediately whenever `reauthOpen` triggers on session revocation (tested in `web/src/api/client.test.tsx`).
- **`L-8` (`server/src/detect/location.ts`, `server/src/alerts/used-key.ts`, `server/src/gateway/event.ts`):** Stripped Unicode bidirectional format characters (`\p{Cf}`) alongside `\p{Cc}` and clamped `asOrg` to 512 runes on event emission (and 64 runes in alerts/detections; tested in `alerts/alerts.test.ts`).
- **`L-9` (`server/src/policy/geoip.ts`):** Closed the stat-open TOCTOU on GeoIP `.mmdb` loading by opening with `O_RDONLY | O_NONBLOCK` on POSIX and checking `fs.fstatSync(fd)`.
- **`L-10` (`server/src/registry/spec.ts`):** Added `Number.isInteger(port)` check so non-integer ports are rejected.
- **`L-11` (`server/src/profiles/profile.ts`, `server/src/profiles/request.ts`):** Zeroed the temporary Basic auth `pair` buffer in `finally`, and guarded `strings.end(i) < 0` in `withoutSpace()`.
- **`L-12` (`server/src/cmd/update.ts`, `server/src/run/backup-thread.ts`, `server/src/run/control-thread.ts`):** Validated `html_url` from GitHub Releases is `https://` without control/whitespace chars; wrapped `os.setPriority()` in `try/catch` so restricted sandboxes never abort worker startup.
- **`L-13` (`THREAT-MODEL.md`):** Documented that outbound alert payloads include caller addresses by design ([ADR 0010](adr/0010-client-addresses-are-opt-in-on-the-admin-api.md)) and that emergency containment (`compromiseCredential`) intentionally omits step-up ([ADR 0022](adr/0022-embedded-react-dashboard-password-auth-and-persistent-sessions.md)).

### Open / Carried-over Low and Informational items (`O-1` to `O-7`)

- **`O-1` Low, open (carried over from v0.4.0 `L-3`):** `POST /ui/api/system/geoip/update` accepts non-loopback `http://` custom `source` URLs and follows HTTP redirects without step-up.
  > **Drafted issue:** Harden `POST /ui/api/system/geoip/update` custom `source` URLs (require `https://` off loopback, refuse redirects, consider step-up when a custom `source` is provided).
- **`O-2` Low, open:** `PATCH /ui/api/v1/settings` allows changing `trusted_proxies`, `expose_client_addresses`, and `retention` without step-up elevation.
  > **Drafted issue:** Consider requiring step-up confirmation on `PATCH /ui/api/v1/settings` when modifying `trusted_proxies` or `retention`, as an attacker with a hijacked non-elevated session could spoof proxy source IPs or shorten retention.
- **`O-3` Low, open:** `POST /ui/api/system/restore` lifts `bodyTimeoutMs` completely for the 512 MiB upload without an idle stall timeout, so an elevated session stalling a restore upload can hold a connection until client disconnect.
  > **Drafted issue:** Add an idle stall timeout (e.g., 30 s between chunks) on `POST /ui/api/system/restore` uploads instead of lifting the body timeout unconditionally.
- **`O-4` Low, open:** When GeoIP is loaded, a wrong-secret request naming a real `key_id` triggers a post-auth `geoip.lookup()` for the `unproven` refusal event, creating a minor timing difference relative to an unknown `key_id`. Mitigated in practice by the 30 invalid keys/minute per-IP throttle.
  > **Drafted issue:** Document or normalize post-auth refusal timing when GeoIP is enabled (note: lookup runs asynchronously after refusal write when emitting events, keeping response latency unaffected in fast paths).
- **`O-5` Informational, accepted design (ADR 0022):** `POST /ui/api/v1/credentials/{ref}/compromise` intentionally omits step-up so active leak containment is never slowed down (explicitly asserted in `server/src/run/dashboard.test.ts` and documented in `THREAT-MODEL.md`).
- **`O-6` Informational, open (carried over from v0.4.0 `L-4`):** Launcher running-instance probe trusts any loopback listener answering `GET /ui/api/auth/status` with `200`, `X-Frame-Options: DENY`, and `needs_setup`.
- **`O-7` Informational, open (carried over from v0.4.0 `L-5`):** Launcher leaves `0600` `dashboard-login-*.html` forwarding files in `<configDir>/dashboard-login/` until the next launch cleans files older than 1 minute.

## Historical regression verification (v0.1.0, v0.3.0, v0.4.0)

| Earlier finding | Status in Node.js port | Verification |
|---|---|---|
| v0.1.0 `S-1` (slow body / memory hold & early refusal wait) | Partial regression found & fixed (`M-2`, `M-4`) | `gateway/body.test.ts`, `run/listeners.test.ts`, `node_port_probes.py` |
| v0.3.0 `S-2` / v0.4.0 `M-1` ("This was me" stale-candidate guard) | Holds | `admin/incidents.ts` (`expected_candidates` + `selected_candidates`), `admin/incidents.test.ts` |
| v0.3.0 `L-2` / v0.4.0 `L-1` (`Clear-Site-Data` only on successful auth transitions) | Holds | `dashboard/uiapi.test.ts`, `auth_and_boundary_probes.py` |
| v0.3.0 `L-3` (listener body read timeout) | Regression found & fixed (`M-4`, `M-7`) | `run/listeners.test.ts`, `auth_and_boundary_probes.py`, `node_port_probes.py` |
| v0.3.0 `L-4` (stalled SSE stream outliving session) | Holds on `/ui/api/stream`; fixed on `/admin/v1/events/stream` (`M-7`) | `dashboard/uiapi.test.ts`, `stream_probes.py` |
| v0.3.0 `L-6` (`Cross-Origin-Embedder-Policy: require-corp`) | Holds | `dashboard/headers.ts`, `auth_and_boundary_probes.py` |
| v0.3.0 `L-7` (separate `dashboard.trusted_proxies`) | Holds | `run/admin-side.ts`, `dashboard/uiapi.test.ts` |
| v0.4.0 `M-2` (`reset-password` immediate session revocation) | Holds | `admin/browser-auth.ts`, `auth_and_boundary_probes.py` |

## What this review did not cover

- **Safari, Edge, Windows, and macOS binaries and browsers:** live probes and Playwright ran on Linux (WSL2, Chromium); Windows `NODE_*` env guards, macOS ad-hoc codesigning, and Safari/Edge cookie/bfcache behavior were reviewed by code reading and CI tests rather than locally executed on those OSes.
- **Packaged `.deb`/`.rpm` real-systemd sandbox check:** `packaging/node/kman.service`, `launcher.c`, and `harden.c` were read in full and safe-mode `kman-harden.node` hardening was verified live (`RLIMIT_CORE=0`, `PR_SET_DUMPABLE=0`), while `NoExecPaths`/`MemoryDenyWriteExecute` enforcement under real systemd is verified by CI's `systemd-node` job (`server/testing/unit/unit.check.ts`).
- **External TLS reverse proxies and `ssh -L` tunnels:** covered by handler/unit tests (`dashboard/uiapi.test.ts`, `dashboard/origin.test.ts`) rather than an external reverse proxy.
- **OWASP ZAP active scan:** not rerun against the Node binary; strict CSP, XSS, CSRF, host isolation, and auth boundaries were verified by Playwright `web/e2e/security.spec.ts` and the 85 live probes.

## Local gates (SPEC §17)

Verified on branch `fix/ci-and-node-security-review` against `server/build/kman` (Node `26.15.1`):
- `scripts/review-v0.4.0/auth_and_boundary_probes.py server/build/kman`: **46/46 passed**.
- `scripts/review-v0.4.0/stream_probes.py server/build/kman`: **4/4 passed**.
- `scripts/review-v0.5.0/node_port_probes.py server/build/kman`: **35/35 passed**.
- `sh scripts/record-network.sh server/build/kman`: **0 packets** (`--control`: 4 UDP DNS packets to `:53` only).
- Full `server` suite (including Go-parity tests with `KMAN_GO_BIN`), `server/gates/*`, `typecheck`, `lint`, `npm audit`; `web` `check:api`, `typecheck`, `vitest`, `build`, and Playwright `test:e2e:node` + `test:e2e`; `e2e/ts` (`--node` and `--node --safe`), `tools/ts`, and Go suites (`test-go.sh`, `go -C tools test ./releasecheck`).
