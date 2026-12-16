# Security review of v0.4.0

Focused security review of the v0.4.0 browser-first pivot ([PR #269](https://github.com/kiranscript/kman/pull/269), [ADR 0020](adr/0020-drop-cli-parity-keep-admin-service-and-bearer-api.md)–[ADR 0023](adr/0023-one-command-foreground-launch-to-dashboard.md)), in the shape of [the review of v0.1.0](security-review-v0.1.0.md) and [the review of v0.3.0](security-review-v0.3.0.md). Reviewed on 2026-12-15 starting from `v0.4.0-rc.1` (`febd3e8`). The fixes and reusable probes are on branch `security-review-v0.4.0`.

## Result

| Severity | Count | State |
|---|---|---|
| Critical | 0 | |
| High | 0 | |
| Medium | 2 (M-1, M-2) | fixed in this review, test-first |
| Low / informational | 2 fixed (L-1, L-2); 3 open (L-3 to L-5) | open ones have drafted issues below |

No unauthenticated client, cross-origin web page, or sibling-port origin acted as the operator, bypassed step-up confirmation, crossed the `/ui/api/*` ↔ `/admin/v1/*` ↔ `/metrics` boundary, or ran script in the embedded React SPA.

Two Medium issues were found and fixed test-first:

- **M-1 (regression of v0.3.0 S-2):** Replacing the `templ` dashboard with the React SPA calling `POST /ui/api/v1/incidents/{id}/this-was-me` dropped the stale-confirmation guard. A new detection arriving while the operator read the confirmation — or an unchecked candidate of the same kind — was silently added as a known source. Fixed at the service layer (`expected_candidates` precondition + `selected_candidates` filter in `admin.ThisWasMe`, wired into `IncidentDetailPage.tsx`).
- **M-2:** `kman reset-password` minted a reset link without revoking existing browser sessions until the link was redeemed, contradicting `THREAT-MODEL.md` and `docs/operator-guide/dashboard.md`. Fixed so `CreateSetupToken(SetupPurposeReset)` atomically revokes all active sessions and closes live session channels immediately.

Two Low issues were fixed (`Clear-Site-Data` emitted on failed same-origin auth POSTs, L-1; stale `auth_credentials` table name in `THREAT-MODEL.md`, L-2). Three Low/Informational items remain open (L-3 to L-5). No Critical or High findings were discovered, so no `v0.4.0-rc.2` is required for this review.

**What was not run.** Safari (any version), Edge, Windows, and macOS native browsers; a real `ssh -L` tunnel or external TLS reverse proxy; OS desktop browser launching via `xdg-open`/`open`/`rundll32.exe` (this machine is WSL, where `kman` prints the URL); OWASP ZAP active scan (not rerun against the SPA here; covered by Playwright strict CSP/XSS suite and live probes). See [What this review did not cover](#what-this-review-did-not-cover).

## Method

- **Code read against [`THREAT-MODEL.md`](../THREAT-MODEL.md) and ADRs 0020–0023:**
  - Browser authentication, Argon2id parameters, login backoff, setup/reset tokens, persistent sessions, and step-up (`internal/admin/browser_auth.go`, `internal/admin/dashboard.go`, `internal/store/browserauth.go`, `cmd/kman/reset_password.go`).
  - Dashboard HTTP pipeline, origin/host allowlist, CSRF, `Clear-Site-Data`, SPA asset serving, SSE stream, and online system handlers (`internal/dashboard/dashboard.go`, `origin.go`, `spa.go`, `uiapi.go`, `uiapi_stream.go`, `uiapi_system.go`).
  - Online restore, online file-based rekey, and online GeoIP update (`internal/admin/system.go`, `internal/store/backup.go`, `cmd/kman/geoip.go`, `cmd/kman/geoipupdate.go`, `cmd/kman/serve.go`).
  - Incident "This was me" flow (`internal/admin/incidents.go`, `web/src/pages/IncidentDetailPage.tsx`).
  - One-command launcher, running-instance probe, forwarding page, and demo isolation (`cmd/kman/launch.go`, `cmd/kman/browser.go`, `cmd/kman/browser_other.go`, `cmd/kman/demo.go`).
  - React SPA static sink scan (`web/src/` scanned for `dangerouslySetInnerHTML`, `innerHTML`, `outerHTML`, `document.write`, `eval(`, `new Function`, `document.cookie`, `localStorage`, `sessionStorage`; `ShowOnceSecretModal.tsx` read in full).
- **Live probes against a compiled `kman` binary**, kept in [`scripts/review-v0.4.0/`](../scripts/review-v0.4.0/README.md) (`auth_and_boundary_probes.py`, 46 checks; `stream_probes.py`, 4 checks), run against throwaway installs before and after the fixes.
- **Automated suites:** full Go test suite (`bash .github/scripts/test-go.sh`), `go -C tools test ./...`, web OpenAPI type sync (`check:api`), `tsc`, Vitest (27 files, 130 tests), and Playwright browser security suite (`web/e2e/security.spec.ts`).

## Threats, one by one

| # | Threat (`THREAT-MODEL.md`, Dashboard & v0.4.0) | Verdict | Evidence |
|---|---|---|---|
| 1 | Password brute force and weak hashing | Holds | `internal/admin/browser_auth.go`: Argon2id (`t=3`, `m=64 MiB`, `p=1`, 16-byte random salt, 32-byte key), 12-rune min / 1024-byte max, `subtle.ConstantTimeCompare`. Per-IP (capped at 4,096 IPs) and global exponential backoff after 3 failures (1 s to 5 min) shared across login, step-up, and password change. Verified live in `auth_and_boundary_probes.py` (4th attempt returns `429` + `Retry-After`; succeeds after window). |
| 2 | Setup / reset token replay, race, or leak | Holds | 32-byte `crypto/rand` token stored as SHA-256 hash (`setup_tokens`), 1-hour expiry. `auth_and_boundary_probes.py`: 5 GETs do not consume; 20 racing POSTs return exactly `1 × 200` and `19 × 401`. `kman reset-password` verifies the local master key against the DB before minting; M-2 fixed so it also revokes all active sessions immediately. |
| 3 | Persistent session hijacking, fixation, or lingering streams | Holds | Session tokens hashed with SHA-256 in `dashboard_sessions`; cookie attributes `HttpOnly; SameSite=Strict; Path=/` (`Secure` + `__Host-` on HTTPS). Pre-existing attacker cookie not adopted on setup/login; 9th cookie ignored (`auth_and_boundary_probes.py`). Idle (12 h) and absolute (7 d / 30 d remembered) expiries enforced server-side. `stream_probes.py`: 4 streams/session cap (5th returns `429`); logout sends `event: session_ended` and closes stream in `< 1 s`. Note: v0.3.0 L-4 (stalled SSE writer outliving session timeout) is resolved in v0.4.0 via `apiStreamSendWithin` (15 s write deadline per frame in `uiapi_stream.go`). |
| 4 | Bypassing step-up elevation on high-risk actions | Holds | All 13 ADR 0022 actions (`POST /ui/api/auth/password`, `POST /ui/api/system/restore`, `POST /ui/api/system/rekey`, and the 10 `stepUpOperations` in `uiapi.go`) enforce `elevated_until` (5 min). Verified live in `auth_and_boundary_probes.py` (`403 step_up_required` before elevation, succeeds after `POST /ui/api/auth/step-up`). |
| 5 | Crossing `/ui/api/*`, `/admin/v1/*`, and `/metrics` boundaries | Holds | `auth_and_boundary_probes.py`: dashboard session cookie returns `401` on `/admin/v1/keys`, `/admin/v1/upstreams`, `/admin/v1/settings`, and `/metrics`; admin bearer token returns `401` on `/ui/api/v1/keys`, `/ui/api/auth/sessions`, and `/ui/api/system/status`. |
| 6 | Cross-origin attacks, CSRF, DNS rebinding, and `Clear-Site-Data` abuse | Holds (L-1 fixed) | `auth_and_boundary_probes.py`: foreign `Host` returns `421`; alternate loopback `Host` on `/ui/` serves cookie-free notice (`POST` returns `405`); cross-site, sibling-port same-site, and foreign-`Origin` mutations return `403` without `Clear-Site-Data`. L-1 fixed so failed same-origin auth POSTs also omit `Clear-Site-Data`. |
| 7 | Script injection (XSS), CSP violations, and browser secret retention | Holds | Zero `dangerouslySetInnerHTML`, `innerHTML`, `outerHTML`, `eval(`, `new Function`, or `document.cookie` in `web/src/`; `localStorage` holds theme preference only. Strict zero-inline CSP (`default-src 'none'; script-src 'self'; style-src 'self'; frame-ancestors 'none'`), `COOP`/`CORP`/`COEP`, and `Cache-Control: no-store` verified live. `ShowOnceSecretModal.tsx` clears state on close, `pagehide`, `pageshow` (bfcache), and `beforeunload`. Playwright `web/e2e/security.spec.ts` asserts zero CSP violations and XSS/bfcache safety. |
| 8 | Online restore, rekey, and GeoIP upload/path/partial-failure safety | Holds (L-3 open) | Restore (`uiapi_system.go`, `admin/system.go`, `store/backup.go`): step-up required; 512 MiB cap; staged in `0600` temp file; validated read-only (`mode=ro&immutable=1`, `quick_check`, schema version, and decryption of every sealed secret under the active master key) before `Store.Replace`; retains `kman.db.before-restore` and rolls back on open/migrate failure; invalidates all sessions on success (`auth_and_boundary_probes.py`). Rekey: step-up required; `file` key source only; atomic `0600` `.new` staging + rollback if DB tx fails + `secure_delete(ON)`. GeoIP: destinations come solely from `kman.yaml`, decompressed size capped at 512 MiB, validated with `geoip.Open` before rename; custom `source` URL hardening tracked in L-3. |
| 9 | Dashboard lies about what an action will do ("This was me") | Regression found, fixed (M-1) | S-2 from v0.3.0 regressed when the React SPA replaced `templ`. Fixed in `admin.ThisWasMe` + `IncidentDetailPage.tsx` (`TestThisWasMeRejectsStaleCandidatesAndHonorsSelection`). |
| 10 | Launcher redirect file, running-instance probe, and slow-body DoS | Holds (L-4, L-5 open) | `forwardingPage` creates `0600` files in `dashboard-login/` (verified not a symlink) with `html/template` escaping. Listener `ReadTimeout` (30 s) closes stalled `POST /ui/api/auth/login` bodies (`auth_and_boundary_probes.py`). Residual shared-host probe trust and file cleanup noted in L-4 and L-5. |

## Findings

### M-1 Medium, fixed: "This was me" added places the operator had not read or had unchecked

**Evidence.** In v0.3.0 (S-2), the `templ` dashboard guarded `"This was me"` with a digest of displayed places. When PR #269 removed `templ` and wired `web/src/pages/IncidentDetailPage.tsx` directly to `POST /ui/api/v1/incidents/{id}/this-was-me`, `admin.ThisWasMe` had no precondition and always added every detection currently on the incident (`readDetections(tx, inc.ID)`). Two failure modes resulted:

1. A new detection arriving while the operator had the confirmation modal open (e.g. a thief using the leaked key from `RU` while the modal showed `DE`) was silently added as a known source — install-wide if "every key" was selected.
2. Even without a race, the modal rendered per-candidate checkboxes (`selectedCandidateKeys`), but `handleThisWasMeSubmit` collapsed them to `kinds` (`["country"]`), so unchecking one country while leaving another checked still added the unchecked country.

**Fix** (`internal/admin/incidents.go`, `docs/admin-api/openapi.json`, `docs/admin-api/README.md`, `web/src/api/generated.ts`, `web/src/pages/IncidentDetailPage.tsx`; test `TestThisWasMeRejectsStaleCandidatesAndHonorsSelection`). Added optional `expected_candidates` and `selected_candidates` (`[]CandidateRef`) to `ThisWasMeRequest` (backwards-compatible for existing `/admin/v1` callers). Inside the transaction, before resolving the incident, `ThisWasMe` refuses with `409 Conflict` if any non-withheld candidate on the incident is absent from `expected_candidates`, leaving the incident open and adding nothing. When `selected_candidates` is provided, only those exact `{kind, value}` pairs are added. `IncidentDetailPage.tsx` snapshots `expected_candidates` when the modal opens and submits both fields.

### M-2 Medium, fixed: `kman reset-password` did not revoke existing browser sessions until the link was used

**Evidence.** `THREAT-MODEL.md` and `docs/operator-guide/dashboard.md` both state that running `kman reset-password` invalidates existing browser sessions and mints a fresh setup link. In `cmd/kman/reset_password.go`, `runResetPassword` called only `svc.CreateSetupToken(ctx, admin.SetupPurposeReset)`, which left all existing rows in `dashboard_sessions` active until the reset link was later redeemed. Confirmed live in `auth_and_boundary_probes.py`: an active session continued returning `200 OK` on `/ui/api/auth/sessions` after `kman reset-password` exited 0.

**Fix** (`internal/admin/browser_auth.go`; tests `TestResetPasswordStoppedAndConcurrentWithServe` in `cmd/kman/reset_password_test.go`, live check in `auth_and_boundary_probes.py`). `CreateSetupToken` now calls `tx.RevokeAllDashboardSessions(now)` inside the same transaction when `purpose == SetupPurposeReset`, records `revoked_sessions` in the `dashboard.setup_token` audit entry, and closes all active `browserHub` channels immediately.

### L-1 Low, fixed: failed same-origin auth POSTs emitted `Clear-Site-Data`

**Evidence.** `handleUISetupComplete`, `handleUILogin`, `handleUIDemoLogin`, `handleUILogout`, `handleUISessionRevoke`, and `handleUISessionsRevokeAll` in `internal/dashboard/uiapi.go` called `clearSite(w)` before decoding the body or verifying credentials/tokens. Confirmed live in `auth_and_boundary_probes.py`: a wrong password (`401`) on `/ui/api/auth/login` and an invalid token (`401`) on `/ui/api/auth/setup/…` both returned `Clear-Site-Data: "cache", "storage"`, contradicting `THREAT-MODEL.md` ("Only successful setup, login, logout, and reset-password transitions emit `Clear-Site-Data`").

**Fix** (`internal/dashboard/uiapi.go`; test `TestARefusedRequestToAnAuthEndpointClearsNothing` in `internal/dashboard/clearsite_test.go`). Moved `clearSite(w)` to run only after the auth operation succeeds, matching `handleUISystemRestore`.

### L-2 Low, fixed: `THREAT-MODEL.md` named `auth_credentials` instead of `operator_auth`

**Evidence.** `THREAT-MODEL.md` line 117 referenced `auth_credentials` twice; migration `0004` (`internal/store/schema_0004.go`) creates `operator_auth`.

**Fix.** Updated `THREAT-MODEL.md` to `operator_auth`.

### L-3 Low, open: `POST /ui/api/system/geoip/update` allows non-loopback `http://` source URLs and follows redirects without step-up

**Evidence.** `internal/admin/system.go:checkGeoIPSourceURL` accepts any `http://` or `https://` URL (including non-loopback plain HTTP and private/metadata IPs), `cmd/kman/serve.go:789` uses `&http.Client{Timeout: geoipTimeout}` (which follows redirects by default), and the endpoint does not require step-up. Requires an authenticated operator session (same trust boundary as creating an upstream), and response bodies are never returned (only HTTP status or MMDB parse errors).

**Drafted issue:**
> **Title:** Harden `POST /ui/api/system/geoip/update` custom `source` URLs (HTTPS off loopback, no redirects, optional step-up)
> **Body:** In `internal/admin/system.go` (`checkGeoIPSourceURL`) and `cmd/kman/serve.go` (`geoIPTracker.updater`), `POST /ui/api/system/geoip/update` accepts arbitrary `http://` URLs off loopback and follows HTTP redirects using a default `http.Client`. Align it with alert channels: require `https://` for non-loopback `source` overrides, disable redirects (or require HTTPS on redirect targets), and consider requiring step-up elevation when a non-empty `source` override is supplied.

### L-4 Informational, open: `kman` launcher's running-instance probe trusts any loopback listener answering `/ui/api/auth/status`

**Evidence.** `cmd/kman/launch.go:probeDashboardStatus` treats a loopback listener on the configured admin port as an active `kman` instance if `GET /ui/api/auth/status` returns `200 OK`, `X-Frame-Options: DENY`, and JSON containing `needs_setup`. On a shared multi-user host, another local user already holding the port could spoof that response so `kman` opens their listener in the browser. This sits within the documented shared-loopback threat boundary (ADR 0016 / `THREAT-MODEL.md`), since `kman` could not bind an already-occupied port anyway.

**Drafted issue:**
> **Title:** Tie `kman` launcher's running-instance probe to the local install's runtime file or nonce
> **Body:** `probeDashboardStatus` in `cmd/kman/launch.go` identifies a running `kman` solely from `200 OK`, `X-Frame-Options: DENY`, and `needs_setup` in `/ui/api/auth/status`. On a shared host, a spoofed listener on the default admin port could pass this check. Consider requiring a matching install-scoped nonce or checking `.kman-serve-addr` ownership when `kman.yaml` exists.

### L-5 Informational, open: `kman` launcher leaves its `0600` forwarding HTML file on disk until the next launch

**Evidence.** `cmd/kman/browser.go:180-193` deletes the `dashboard-login-*.html` forwarding file if launching the browser fails, and cleans up files older than 1 minute on the next `forwardingPage` call. After a successful first-boot launch, the file (containing the now-consumed one-time setup URL) remains in `<configDir>/dashboard-login/` with `0600` permissions until `kman` is invoked again.

**Drafted issue:**
> **Title:** Clean up `dashboard-login-*.html` forwarding files shortly after launch
> **Body:** `cmd/kman/browser.go` leaves `0600` `dashboard-login-*.html` files in `<configDir>/dashboard-login/` until a subsequent `kman` invocation deletes files older than 1 minute. Clean up the file after a short grace period (e.g. 60 s) inside the foreground `kman` process or on shutdown.

## What this review did not cover

- **Safari, Edge, Windows, and macOS browsers:** browser cookie, `Clear-Site-Data`, and bfcache behaviour were verified in headless Chromium on Linux (WSL2), not Safari/Edge or Windows/macOS.
- **External TLS reverse proxies and `ssh -L` tunnels:** `dashboard.url` HTTPS origin/cookie checks were tested via unit/handler tests rather than a live TLS reverse proxy or SSH tunnel.
- **Desktop OS browser launch (`xdg-open` / `open` / `rundll32.exe`):** WSL prints the URL; the forwarding-page path is covered by unit tests with a fake opener.
- **OWASP ZAP active scan:** not rerun against the new SPA; XSS, CSP, CSRF, host isolation, and auth boundaries were verified by Playwright `web/e2e/security.spec.ts` and `scripts/review-v0.4.0/`.
- **Real v0.3.1 → v0.4.0-rc.1 production upgrade:** performed separately by the maintainer as one of the `v0.4.0` release gates.

## Local gates (SPEC §17)

Verified on branch `security-review-v0.4.0` after all fixes:
- `scripts/review-v0.4.0/auth_and_boundary_probes.py`: 46/46 passed.
- `scripts/review-v0.4.0/stream_probes.py`: 4/4 passed.
- `npm --prefix web run check:api`, `typecheck`, `vitest run` (27 files, 130/130 tests), `vite build`, and Playwright `web/e2e/security.spec.ts`.
- `bash .github/scripts/test-go.sh` and `go -C tools test ./...`.
