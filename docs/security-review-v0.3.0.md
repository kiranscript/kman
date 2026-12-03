# Security review of v0.3.0

Ticket [#165](https://github.com/kiranscript/kman/issues/165), under [#153](https://github.com/kiranscript/kman/issues/153). One focused review of the whole dashboard, in the shape of [the review of v0.1.0](security-review-v0.1.0.md). It asks one question: can someone who is not the operator act as the operator, read a secret, or make the dashboard lie about what happened? It feeds the Dashboard section of [`THREAT-MODEL.md`](../THREAT-MODEL.md) and [ADR 0016](adr/0016-the-dashboard-signs-in-on-its-own-host-name-and-its-sessions-end-when-kman-stops.md), the design under review. Reviewed on 2026-12-01 at `t3/m3-watch-dashboard` 7dfc6c6 (tickets #155 to #163: everything under `/ui/`, `kman dashboard`, `kman demo`, the in-memory sessions and login links, the page script and the SSE stream). The fixes are on the branch `t3/dashboard-security-review-v030`. Everything not marked "fixed" below is open.

## Result

| Severity | Count | State |
|---|---|---|
| Critical | 0 | |
| High | 0 | |
| Medium | 1 (S-2) | fixed in this ticket, test-first |
| Low / informational | 5 fixed (L-1 to L-3, L-6, L-7); 2 open (L-4, L-5) | open ones need issues |

No one without a session, and no page of another site, acted as the operator or read a secret by any route tried. The dashboard did let its own operator be made to do something they had not read: **This was me** added every place an incident had seen when it ran, not the places its confirmation listed, so a thief using the key at the wrong moment had their place made known by the operator's click (S-2, fixed). A hint and `GLOSSARY.md` promised an alert on the use of a retired secret that no code raises (L-1, fixed), and a refused request carried `Clear-Site-Data`, which no browser tried acted on (L-2, hardened). A request body that stopped arriving held its connection for ever (L-3, fixed). The pages set no `Cross-Origin-Embedder-Policy` (L-6, fixed). What stays open is availability and housekeeping: a stream stuck in a write outlives its session's timeout (L-4), and one smaller thing (L-5). The audit's address for a dashboard change followed the proxy's `trusted_proxies` (L-7, fixed).

**What was not run.** Safari (any version): it needs macOS, opened normally, which this review had no way to do. Edge, Windows and macOS. A real `ssh -L`, a reverse proxy in front of an HTTPS dashboard, and a browser that `kman dashboard` opens itself on a desktop Linux (this machine is WSL, where it prints the link instead). See [what this review did not cover](#what-this-review-did-not-cover).

## Method

- **Read** the request pipeline (`internal/dashboard/dashboard.go`, `pages.go`, `connection.go`, `origin.go`, `live.go`, `failures.go`, `changes.go`, `section.go`, `secret.go`, `command.go`, `text.go`), the sessions and links (`internal/admin/dashboard.go`, `dashboard_path.go`), the wiring (`cmd/kman/serve.go`, `dashboard.go`, `demo.go`), the page scripts (`kman.js`, `live.js`, `updates.js`, `reload.js`), the incident actions, and `demo.go`, against the threat model. The other page handlers (keys, upstreams, canaries, policy edit, feed, audit, known sources) were **searched, not read line by line**: for every `href` and `hx-*` value (all go through `link()`, which only passes a path `ValidDashboardPath` accepts), for raw HTML (no `templ.Raw` and no `templ.SafeURL`; `templ.URL` twice, both of the configured origin), for what is logged (routes only), and for how each reads its form (one `limitedForm`, 64 KiB, and the 4 KiB sign-in forms).
- **Probes written for the purpose**, kept in [`scripts/review-v0.3.0/`](../scripts/review-v0.3.0/README.md) so they can be run again, each against a kman started from a throwaway home and a throwaway data directory. A probe that found something became a regression test, fixed test-first where the finding was cheap and clear.
- **Real browsers**: Chrome for Testing 159.0.8154.6 (the Chromium of Playwright's `chromium-1255`) driven by chromedp and by chromedriver, and Firefox 161.0 by geckodriver, both headless on Linux.
- **OWASP ZAP** 2.17.1 (`ghcr.io/zaproxy/zaproxy:stable`, pulled and run in Docker), baseline unsigned, baseline signed in, and an active scan signed in, against a seeded install.
- **The secret-leak sweep** and **the network recording** rerun at the release candidate, and the **SPEC §17 gates** that run locally.

## Threats, one by one

| # | Threat (THREAT-MODEL.md, Dashboard) | Verdict | Evidence |
|---|---|---|---|
| 1 | Script injection from data an attacker chooses | Holds | `TestDashboardHostileDataRunsNoScript` (every field the model lists, seeded past the admin checks, every page, three widths) passed in Chrome 159 inside the 960 s `internal/dashboard` run. Through the real binary, with hostile text put where an operator or a stranger can (a key's note, a canary's place, three known-source labels, the method and path of requests, which an incident also keeps): all 12 pages found by crawling, in **Chrome 159 and in Firefox 161**, ran no script, made no `img`, `iframe`, `form`, inline handler or `hx-` attribute, and sent no request to a listener that the payloads named (0 hits; this probe cannot see a CSP violation, which the harness above does); the text showed as written on the feed, the audit log, canaries, known sources and key pages (`webdriver_hostile.py`). ZAP's active scan of 97 addresses found no injection. The admin commands refused longer text, controls, and names (a note over 200 B or with a line break, a tag, a token or upstream name, a label over 64 B): the harness writes past them, and the templates do not rely on them. |
| 2 | A login link leaks | Holds | `shell_probes.py`: five GETs of a link leave it usable and the page has no script and no auto-submit; **30 racing POSTs of one link gave exactly one 303 and 29 refusals**; a cookie the client chose is not adopted at sign-in (fixation). The link's tests (`TestLoginLinkSignsInOnce`, `…ExpiresAfter60Seconds`, `…GetOfALoginLinkDoesNotUseIt`, `FuzzLoginToken`) pass in the full run. Not run: `kman dashboard` opening a file in a browser (WSL prints the link; the test with a fake opener passes). |
| 3 | A hostile web page in the same browser | Holds | New `TestDashboardBrowserHostilePagesChangeAndReadNothing`, against the real binary with a signed-in Chromium: pages on another port under `kman.localhost`, `localhost` and `127.0.0.1` posted a form (end the session; make a known source), made eight kinds of request with the cookie (`fetch` GET and POST, `no-cors`, with the htmx header, `EventSource`, `<script>`, `<link>`, `<img>`) and framed the dashboard: every answer was a refusal (403, or 405 for a preflight), nothing changed, nothing was framed. With the cross-origin checks removed it fails: **the same-site form ended the session**, so the cookie does go with a request from another port and the checks are what stop it. A name mapped to loopback (`--host-resolver-rules`, a rebinding stand-in) got 421 and no cookie. `shell_probes.py`: 8 foreign `Host` forms refused, 6 loopback names got the fixed page with no cookie and answered POST with 405, every other method 405, 12 `Origin` and `Sec-Fetch-Site` cases as the model says. |
| 4 | Cookies are not isolated by port | As documented (not defended) | ADR 0016's browser checks, rerun in Chrome 159 and Firefox 161: identical to the run of 2026-11-30 ([below](#browser-checks)). The model already says a server on another port that is sent the operator can receive the cookie. |
| 5 | Secrets in the browser | Holds | `TestDashboardBackShowsNoSecret`, the rotate, compromise, key-creating and canary-creating tests, and `TestBackAfterSignOutShowsNoData` passed in the `internal/dashboard` run and the `e2e` browser set (14 tests, 88 s). **The secret-leak sweep** (`TestPlantedSecretsAppearOnlyWhereTheyAreMeantTo`, which now also drives the dashboard and searches the pages, the browser profile and cache, live events and the log) passed at 7dfc6c6 and again at the release candidate. Not run: Safari. |
| 6 | Other users on the same machine | Holds | No route gives data without a session (`TestDashboardRouteTable`, 79 shell probes). A request body that stopped arriving kept its connection ([L-3](#l-3-low-fixed-a-request-body-that-stops-arriving-holds-its-connection-for-ever), fixed). |
| 7 | A flood of requests, watched from the dashboard | Holds | `stream_probes.py`: 6 streams a session, the 7th refused with 429; 64 in all, the 65th refused. One feed stream whose client **never reads**, while 3,000 refused requests arrived: the process grew by 2.8 MB, and another session was answered in under 10 ms. With the client's receive buffer at 1 KB and 6,000 requests, revoking its admin token closed the connection in 0.0 s (`slow_stream_probe.py`). A stuck stream outlives its session's timeout, not its revocation ([L-4](#l-4-low-open-a-stream-whose-client-stopped-reading-outlives-its-sessions-timeout)). |
| 8 | `kman demo` reaching an install that is not its own | Holds | `scripts/record-network.sh` at the release candidate: **0 packets** with nothing configured, which includes the dashboard session and `kman demo`; the control with an OpenAI upstream: 4 UDP packets to the resolver and nothing else. The demo's tests (`TestDemo…`, `TestEveryCommandTheDemoShowsNamesTheDemosInstall`, `TestDashboardBrowserDemoLeakIsAnswered`) pass. Read: the demo makes its own `0700` directory, refuses `--config-dir`, ignores every `KMAN_` variable, and trusts `X-Forwarded-For` from loopback on its proxy, which only matters for the addresses it records for its own traffic (not its dashboard audit, since L-7). |
| 9 | A stolen session | As documented | A session cannot reach the admin API, `/metrics` or another login link (`shell_probes.py`: four routes with the cookie, all refused: 401, and 404 for `/admin/v1/status`, which is no route). **Revoking or rotating the admin token closed a live stream in 0.12 s and 0.02 s and the cookie was then refused with `Kman-Session: ended`** (`stream_probes.py`). Fixation: a cookie the client chose is not adopted; a ninth cookie is not tried. |
| 10 | The dashboard lies about what happened | One lie found, fixed | S-2 (a confirmation that does more than it listed) and L-1 (a promised alert). Four other claims the pages make were checked against the code and hold: a canary's alerts are throttled to one in 10 minutes; acknowledging stops repeats; an acknowledged incident never expires; a known source never silences a canary. The other sentences of the pages were not checked. Every change reports an error as "may or may not have been made" when the answer is unknown, and a secret made is shown whatever else fails (`takeChange`, read). |

## Browser checks

ADR 0016's harness (branch `research/dashboard-browser-checks`, `harness.mjs`) rerun on 2026-12-01, headless under WebDriver on Linux (WSL2, not a runner). The harness records 474 values per browser.

| Browser | Result against the run of 2026-11-30 |
|---|---|
| Chrome for Testing 159.0.8154.6 (the run was on Chrome 158.0.8127.36) | **0 differences** (ignoring the order in which the browser listed policy violations). `kman.localhost` reaches loopback; `__Host-`, `Secure` and plain cookies kept; a cookie goes to every port; Back after `no-store` brings the script-inserted node back and `pagehide` removes it; the htmx settings keep the policy clean and keep secrets out of storage; a page and a worker another process left are cleared by `Clear-Site-Data`. |
| Firefox 161.0 (160.0.1 before) | **4 differences, all the same one**: `localhost` was reached over IPv4 where the runner reached it over IPv6 (`familiesSeen`, `load.family`, and two more `family` fields). Nothing else changed. |
| Safari | **Not run.** Safari needs macOS, opened normally, for the cache check ADR 0016 left to this review, and nothing here could say whether Safari 27.2 or a newer one now keeps `Secure` cookies from loopback. ADR 0016 keeps the cookie as it is, without `__Host-`, and says so. |
| Edge, Windows, macOS, Chrome and Firefox on those | Not run. |

ADR 0016 records the rerun and its limits, and one change to its text (L-2). The page's own behaviour was exercised in Chromium by the repository's suite, and in Chrome and Firefox by `webdriver_hostile.py` (pages, scripts, CSP); the page script was not otherwise exercised in Firefox.

## The scanner

OWASP ZAP 2.17.1, the official image, reaching a kman that was started on loopback only (it listens on `127.0.0.1` and `[::1]`, and nothing relayed it): Docker Desktop forwards `host.docker.internal` to the host's loopback, and `kman.localhost` was mapped to it with `--add-host` so that `Host` stayed the dashboard's own. The scans send a session cookie with a replacer rule and leave `/ui/logout` out. `zap_scan.py` does all of it. (A relay bound to this machine's LAN address ran for about a minute while the route was being found, with no scan using it, and was killed before any scan; a first `zap-full-scan.py` reached only 6 addresses, and the plan below replaced it.)

| Scan | Result |
|---|---|
| Baseline, no session | 67 rules passed, 0 failed, 1 warning (non-storable content: `no-store`, by design). |
| Baseline, signed in | 63 passed, 0 failed, 5 warnings: suspicious comments (in `kman.js`), absence of anti-CSRF tokens (by design, [ADR 0016](adr/0016-the-dashboard-signs-in-on-its-own-host-name-and-its-sessions-end-when-kman-stops.md#considered-options): `Sec-Fetch-Site` and `Origin` are what refuse a cross-site POST, which the browser test proves), non-storable content (`no-store`), `eval(` in `htmx.min.js` (htmx is configured with `allowEval: false` and the policy has no `unsafe-eval`), and `Cross-Origin-Embedder-Policy` missing ([L-6](#l-6-low-fixed-no-cross-origin-embedder-policy)). |
| Active, signed in | 97 addresses (37 found by crawling the pages and 60 by ZAP's spider), the default active policy, 6 min 29 s, against a seeded install with two keys, a canary with an incident, an upstream and traffic. **0 high, 0 medium that is not the anti-CSRF warning above, no XSS, injection, traversal or redirect**; the rest informational (a comment in `kman.js` that mentions htmx, user-agent fuzzing). Its 97 are the 43 addresses it was given by crawling the pages and what its spider then found. It pushed the plain forms, which work with a cookie and no `HX-Request`: the audit log shows 57 key disables and enables, a canary reset and an incident resolved, and the session survived. |

## Findings

### S-2 Medium, fixed: "This was me" added places the operator had not read

**Evidence.** The command adds "every place it saw, not only those shown" (`admin.ThisWasMe`, read at the time it runs). A test opened the confirmation, which listed `Country FR`, made the key fire from `RU`, and posted the confirmation: the answer was 200, and **four known sources were added, `country FR`, `asn 64500`, `client curl/8` and `country RU`, for the key; with "every key", for every key**. A thief who uses a leaked key while the operator reads the confirmation, which is when it is being used, has that place made known and the key's later use from it unremarked by the location rules.

**Fix** (`incident_actions.go`, `actions.templ`; test `incident_stale_test.go`). A confirmation that adds known sources carries a digest of the places it listed (`seen`), and the change is refused, with nothing done and the incident open, if the incident has seen others since: *"The incident saw something new after you opened this confirmation…"*. Opened again, it lists the new place, and confirming then adds it.

**Not fixed.** The admin command and `kman incident this-was-me` still add every place the incident has seen when they run: the terminal asks about the places it listed, and a detection in between is added with them. The hold is the dashboard's, and there is still the time between its last read and the command's transaction (milliseconds). The complete fix is a precondition on the command, as `kman key update --if-revision` is for a policy; that is an admin API change (OpenAPI, CLI, ADR 0004) and is not made here.

### L-1 Low, fixed: a retired secret's use was said to raise an alert

**Evidence.** The dashboard's glossary hint for **Retired secret**, and `GLOSSARY.md`, said that any use of one raises an alert. Nothing in `detect`, `gateway` or `registry` looks for one: the rule "Retired secret used" is in SPEC §10 and is not built. The hint is not placed on a page yet. An operator who rotated a leaked key would have been told they will hear of its use.

**Fix.** Both now say it no longer works, that its hash is kept 30 days, and (the dashboard) that kman does not yet tell you. `TestNothingPromisesAnAlertForARetiredSecretUntilTheRuleExists` holds them to it; take it out when the rule is built.

### L-2 Informational, hardened: a refused request carried `Clear-Site-Data`

**Evidence.** A request to `/ui/login` or a link, with `Sec-Fetch-Site: cross-site`, was refused with 403 and still carried `Clear-Site-Data: "cache", "storage"`. It looked like a way for any page to make a browser clear what it holds for the dashboard, so `webdriver_storage.py` tried it: a page of another site that loads `<img src="http://kman.localhost:PORT/ui/login">`, or makes a `no-cors` `fetch` of it, with the dashboard's `localStorage` set. **In Chrome 159 and Firefox 161 the storage was not cleared**, before the fix and after it. (The first run of the probe seemed to show it cleared: it read the storage on a sign-in page of the origin, whose own response clears it. The probe reads it on `/ui/alive` now.) The browser's HTTP cache was not checked, and cookies are never cleared by this header here. So no way in was found; the header on a refusal was still pointless.

**Fix** (`dashboard.go`; test `clearsite_test.go`). The header is set after the cross-origin checks, so only a request that passed them clears. A navigation from another site still does, and is visible.

### L-3 Low, fixed: a request body that stops arriving holds its connection for ever

**Evidence.** The listeners have a deadline for a request's head (10 s, and 64 KiB) and an idle one (2 min), and none for a body. `slow_body_probe.py`: 300 connections to `POST /ui/login`, each with `Content-Length: 4000` and 12 bytes sent, were **all still open after 95 seconds**, costing 2 to 3 KB each (500 connections: +1 MB; the same on `POST /admin/v1/keys` with no token: 500 of 500 open after 3 s). The sign-in routes need no session, so no credential is needed; the v0.1.0 review fixed the same for the proxy listener (S-1) and not for this one. With the listener on loopback, the people who can do it are the machine's users; with an admin listener published (a container, TLS on a public address), anyone. The cost is a goroutine, buffers and a file descriptor each, with no amplification: the proxy is hurt only when the process runs out of descriptors (this machine's limit is 1,048,576).

**Fix** (#170; `serve.go`, `connection.go`, `handler.go`; tests `bodydeadline_test.go`, `readdeadline_test.go`, `TestAStreamLiftsTheListenersReadDeadline`). The admin, dashboard and metrics listeners have a `ReadTimeout` of 30 seconds for a request, head and body (the proxy keeps the stall and total bounds of S-1). Each stream handler, `GET /ui/stream` and `GET /admin/v1/events/stream`, lifts the deadline for its connection with `http.NewResponseController(w).SetReadDeadline(time.Time{})`, so a stream is not ended by it; a test holds a stream open past the deadline. A connection cap for the sign-in routes was not added: the deadline bounds how long each connection lives, and the 64 KiB head and 4 KiB form bound what it costs.

### L-4 Low, open: a stream whose client stopped reading outlives its session's timeout

**Evidence (from reading, not run).** `stream` checks its session at each 15-second heartbeat, in the `select` that also sends updates. A write blocked on a client that reads nothing never returns to the `select`, so the check does not run; sign-out, rotation and revocation still end it at once (`session.Ended()` sets a past write deadline: run, 0.0 s), but an idle timeout (12 hours) or the 7 days is found only when some request presents the cookie. The stream then holds one of the session's 6 and the 64 in all, and the one update it holds is delivered if the client starts reading. The client has to hold a session to begin with.

**Proposed fix.** A write deadline on each `send` (a stalled client costs its stream), or a timer beside the heartbeat that checks the session without the writer.

### L-5 Low, open: the dashboard browser job has little time to spare

**Evidence.** On a machine at a load average of about 24 on 12 cores (this review's scans and another test running), the `internal/dashboard` suite took **959.8 s** against `go test -timeout 20m` (80%), and the `e2e` browser set 87.8 s; with the machine quieter (the gates running beside it) the suite took 677 s; the job's own limit is 30 minutes. #161's note had 813 s and #159's 787 s on loaded machines. A slower runner could reach the 20 minutes, and then the whole package fails, and a timeout looks like a failure of whichever test was running.

**Proposed fix.** Split `internal/dashboard`'s browser tests across two jobs, or give the walk of page states at three widths its own `-run` and `-timeout`.

### L-6 Low, fixed: no `Cross-Origin-Embedder-Policy`

**Evidence.** ZAP rule 90004 on every page. The dashboard sets `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Resource-Policy: same-origin`, and loads nothing from another origin, so `Cross-Origin-Embedder-Policy: require-corp` would cost nothing and would put the page in a cross-origin isolated process (a Spectre mitigation). It is not in ADR 0016's header list and `TestDashboardSecurityHeaders` does not expect it.

**Fix** (#173, after this review; `dashboard.go`; tests `TestDashboardSecurityHeaders` and `TestAPageIsCrossOriginIsolated`). The header is in `headers`, ADR 0016 and the threat model.

### L-7 Low, fixed: the audit's address for a dashboard change follows the proxy's `trusted_proxies`

**Evidence.** `cmd/kman/serve.go` gives the dashboard `gateway.ClientIP(r, trustedProxies)`, the setting of the **proxy** listener. With `trusted_proxies` naming `127.0.0.1` (a reverse proxy on the same machine), any local process with a session can write whatever address it likes into the audit entries of its changes by sending `X-Forwarded-For`. The `kman demo` sets it so. The process already holds a session, and the actor is the token's name either way, so it hides nothing the session did not already do; it makes the address in the audit less than a fact.

**Fix (#174).** `dashboard.trusted_proxies` is a setting of the dashboard's own, empty by default, so the dashboard records the connection's address and ignores `X-Forwarded-For`; the proxy listener's `trusted_proxies` no longer applies to it. An operator with a reverse proxy in front of the dashboard names it there. `kman demo` no longer trusts `127.0.0.1` for the dashboard. Tests: `TestDashboardAuditUsesForwardedBrowserAddressOnlyFromATrustedPeer`, `TestDashboardTrustedProxiesAreTheDashboardsOwn`.

### Carried over from the implementers' notes, not re-verified here

From `/tmp/kman-m3/followups.md`; the review neither reproduced nor refuted them, except where it says so.

- **`TestDashboardBrowserLeakResponse` fails now and then** (a confirm's submit click has no effect; the rotate modal never appears). Seen in CI twice and locally 2 of 8 under `taskset`. It passed in each of this review's three runs (the `internal/dashboard` run does not include it; the `e2e` set did, 14 s). Its two suspects, a click while the stream reopens after `kman.link.moved()` and a layout shift under the pointer, are a lost change rather than a wrong one: the page's one-second hold on changes is what swallows a click, and fails safe. Not root-caused.
- A live feed keeps the client addresses it showed after `expose_client_addresses` is turned off, until the page reloads (#160's note).
- `TestDashboardBackShowsNoSecret` flaky (#158), `TestStreamsAreCappedAndHiddenTabsHoldNone` once (#162): both passed in this review's runs.
- Not changed by the click fix: a click before a page's scripts run on a full load is handled by the browser alone, so a plain form could skip the one-second hold; and a live update above an open confirmation could shift its button as it is clicked (the `kman.js` note).
- A SIGKILLed `kman demo` leaves its directory (documented); Safari and `ssh -L` claims of the docs are ADR 0016's, not rechecked.

### Observed and left alone

- `POST /ui/logout` reads no body, so a 3 MiB one is answered 303 (Go discards at most 256 KiB): there is nothing to bound.
- `Origin: http://KMAN.localhost:PORT` (upper case) is refused (observed; it looks like `CrossOriginProtection` comparing it to `Host` as written), and browsers send the host in lower case.
- A client that sends neither `Origin` nor `Sec-Fetch-Site` and holds the cookie is let through (ZAP's scan, `kman`'s own tools): ADR 0016 judges an old browser by `Origin` and has no answer for one that sends neither.

## What this review did not cover

- **Safari**, any version: the cache with Safari opened normally, `Secure` cookies from loopback, and the dashboard's pages in it. Edge, and every browser on Windows and macOS.
- **The page script in Firefox**, beyond rendering hostile pages without a violation: the script's own tests (`TestAPageResumesOnlyWithTheSameServer` and the rest) run in Chromium only.
- A **real `ssh -L`**, a reverse proxy in front of an HTTPS dashboard, Docker's published ports, WSL port forwarding of the browser's loopback (the review ran on WSL, where `kman dashboard` prints the link).
- **`kman dashboard` opening a browser** with its `0600` forwarding page on a Linux desktop; the test with a fake opener passes.
- **Screen readers and touch**, and the pages' text beyond the five claims checked.
- **Windows and macOS** behaviour of the dashboard's server (file modes, the port checks).
- Whether the **systemd and Docker guides** put the dashboard on a loopback address that a browser on the same machine reaches.

## Local gates (SPEC §17)

At the release candidate: `go vet` (both modules), `staticcheck` (both), `govulncheck`, `go mod tidy -diff` (both), `templ generate` with no diff, `go test ./...` and the tools' tests, the five cross-builds, `TestCanaryDeadlineGate`, and `go test -race ./...` all passed. The browser tests of CI's `dashboard-browser` job (`go test ./internal/dashboard`, and the named tests of `./e2e`, one of them new) passed under Chrome 159, at the first commit's parent and again at the final commit. `TestEveryBrowserTestRunsInCI` passes. The secret-leak sweep and `scripts/record-network.sh` (0 packets; the control, 4 UDP packets to the resolver) were rerun at the release candidate and pass. Not run here: the SDK end-to-end job, the benchmark gate, the systemd-credentials job and the `tui` job, which CI runs.
