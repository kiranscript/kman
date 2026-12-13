# The dashboard signs in on its own host name, and its sessions end when kman stops

> **Superseded by [ADR 0022](0022-embedded-react-dashboard-password-auth-and-persistent-sessions.md).** `templ` + `htmx`, terminal login links, RAM-only sessions, and the restricted dashboard allowlist are replaced by an embedded React SPA, Argon2id password auth, SQLite-persisted revocable sessions, and full operational coverage with step-up elevation; origin isolation, cookie attributes, and strict CSP are preserved.

The dashboard (M3) is the most trusted page kman has: it shows who uses every key, hands out new secrets, and shows strings an attacker chose. [#6](https://github.com/kiranscript/kman/issues/6) and [#10](https://github.com/kiranscript/kman/issues/10) settled its shape (templ, vendored htmx and SSE; a single-use login link or a pasted admin token; a server-side session cookie) and left the details open. This ADR settles them before any dashboard code. The threats each defence answers, and the test that will prove it, are in [the threat model](../../THREAT-MODEL.md#dashboard).

## What the browsers do

Checked on 2026-11-30 with a harness on the branch [`research/dashboard-browser-checks`](https://github.com/kiranscript/kman/tree/research/dashboard-browser-checks) (never merged), which served two ports on `127.0.0.1` and `[::1]` and logged what each request carried. Chrome, Edge and Firefox ran headless under WebDriver on GitHub's runners; Safari ran under WebDriver and again opened normally, with no WebDriver, on each macOS.

| Browser, version | System | `kman.localhost` reaches loopback with no setup | `__Host-` cookie over `http://localhost`, `127.0.0.1`, `kman.localhost` | `Secure` cookie, no prefix, same names | Cookie without `Secure` |
|---|---|---|---|---|---|
| Chrome 158.0.8127.36 | Ubuntu runner (Linux 7.0) | yes | kept | kept | kept |
| Chrome 158.0.8127.36 | macOS 15, macOS 26 | yes | kept | kept | kept |
| Chrome 158.0.8127.89 | Windows Server 2025 | yes | kept | kept | kept |
| Edge 158.0.4370.33 | Windows Server 2025 | yes | kept | kept | kept |
| Firefox 160.0.1 | Ubuntu runner (Linux 7.0) | yes | kept | kept | kept |
| Firefox 160.0.1 | macOS 15, macOS 26 | yes | kept | kept | kept |
| Firefox 160.0.1 | Windows Server 2025 | yes | kept | kept | kept |
| Safari 27.2 | macOS 26.7.2 | yes | **dropped** | **dropped** | kept |
| Safari 27.2 | macOS 15.8.2 | **no** | **dropped** (`localhost`, `127.0.0.1`) | **dropped** | kept |

For cookies, `[::1]` behaved as `127.0.0.1` did everywhere. Every browser dropped the control, a `__Host-` cookie sent without `Secure`.

**Rerun on 2026-12-01** for the security review before v0.3.0 ([#165](https://github.com/kiranscript/kman/issues/165)), with the same harness, headless under WebDriver, on Chrome for Testing 159.0.8154.6 and Firefox 161.0, both on Linux (WSL2, not a runner). Every value the harness records, 474 for each browser, matches the run above and the list below, except that Firefox reached `localhost` over IPv4 where the runner reached it over IPv6. Nothing in this ADR changes for them. **Safari was not rerun**: it needs macOS opened normally, which the review had no way to do, so Safari's cache with Safari opened normally is still unchecked, and nothing says whether a Safari newer than 27.2 keeps `Secure` cookies from loopback: the cookie stays as it is, with no `__Host-`. Edge, Windows and macOS were not rerun either.

The same run showed:

- **A cookie goes to every port of its host,** in every browser and for every host name: a server on another port received it, and a page there could POST to kman's port with it (`Sec-Fetch-Site: same-site`; Firefox says `cross-site` on `[::1]`). In Chrome, Edge and Firefox the other port could also overwrite even the `__Host-` cookie.
- **A cookie for `kman.localhost` was not sent** to `localhost`, `127.0.0.1` or `other.localhost`.
- **It was sent to `kman.localhost:<another port>`** once the browser was brought there: after a navigation from another site (which carried no `SameSite=Strict` cookie), the page's next request to its own port carried it. Safari on macOS 26 under WebDriver sent it on the navigation itself, when that came from a page on `localhost`.
- **A sibling name can add a cookie.** In Chrome, Edge and Firefox a page on `x.kman.localhost` set an unprefixed cookie with `Domain=kman.localhost`, which then arrived beside kman's own.
- **`Referrer-Policy: no-referrer` makes a form POST say `Origin: null`** in every browser. `Sec-Fetch-Site` still said `same-origin`.
- **Browsers use both loopback addresses** for `localhost` and `kman.localhost`. Chrome, Edge and Safari mostly reached `[::1]`; Firefox used both.
- **`Cache-Control: no-store` does not keep a page out of the back/forward cache.** Chrome, Edge and Safari brought a page back with the text a script had put into it; Firefox fetched it again. With a `pagehide` handler that removed the node, it came back in none of them.
- **htmx 2.0.11 and its SSE extension 2.2.4 broke nothing in the policy below** when set up as below: a clean page, swap, stream and Back raised no violation, and no script in a hostile fragment ran. With htmx's defaults the same pages broke the policy, ran a `<script src>` from a fragment, and kept the fragment's secret in `sessionStorage` and showed it again on Back.
- **A `file://` page that forwards to the dashboard works:** the GET arrives as `cross-site` and the form POST after it as `same-origin`. Safari did this when opened normally; under its WebDriver the file did not load.
- **What another process serves on the port can outlast it** ([a second run](https://github.com/kiranscript/kman/actions/runs/46420331415), `localhost` and `kman.localhost`, every browser under WebDriver). In Chrome, Edge and Firefox a page it served with a long `max-age` was shown again after the real server returned, with no request; Safari under WebDriver asked the server, which may be WebDriver's doing. `Clear-Site-Data: "cache", "storage"`, on a 303 too, removed it.
- **It can also register a service worker,** over plain HTTP, in every browser that opens the name. The worker stayed when the returned server answered 404 to its update check. A script that unregisters itself, answered to that check, removed it from the next page load, except for a worker registered with `updateViaCache: 'all'`, which sent no check during the run. `Clear-Site-Data` removed a worker on a response it let through, but a worker can answer every page itself.

Not checked: Windows 11 and desktop Linux installs rather than runner images, browsers older than these, mobile browsers, browsers installed as snap or flatpak, a reverse proxy, Docker's published ports, WSL or other port forwarding, a real `ssh -L`, Safari's cache when opened normally, the forced worker update after 24 hours, screen readers and touch.

## Where it is served

- **One origin.** The dashboard answers one origin: `dashboard.url` when set, otherwise `http://kman.localhost:<port>`, the port being its listener's (`admin_listen`, or `dashboard_listen` when the admin API is a Unix socket). Cookies, login links and the allowed `Host` all come from it.
- **`kman.localhost`, and not `localhost`** (RFC 6761). Any development server the operator visits on `localhost` or `127.0.0.1` would receive a dashboard cookie set there. A name of its own closes that. It does not close a server someone runs to catch the cookie: see the threat model.
- **The `Host` allowlist is that origin's host and port,** compared without case, the port being the scheme's own when the origin names none. A reverse proxy must pass the browser's `Host` on unchanged (in nginx, `proxy_set_header Host $http_host`). A loopback name or address that is not the origin (`localhost`, `127.0.0.1`, `[::1]`, `kman.localhost`, at any port) gets a fixed page that links to the origin and says to set `dashboard.url` if the browser cannot open it. It reads and sets no cookie and answers only GET. Every other `Host` is refused with 421, which is what stops DNS rebinding.
- **Safari before macOS 26 cannot open `kman.localhost`.** `kman dashboard` says so on a macOS older than 26 when it opens a browser, and with `--remote`, over SSH, or with an admin listener that is not on this machine's loopback, naming the two ways out: another browser, or `dashboard.url: http://localhost:8081`, which gives up the separation above.
- **HTTPS, or a loopback name.** `dashboard.url` is an origin with no path, `https`, or `http` only for a loopback name or address. With TLS on the listener it must be set, since no certificate is for `kman.localhost` by default. When either rule is not met, kman runs, serves no dashboard, and logs why. `allow_plain_http` still decides whether the listener may bind off loopback, as in a container; it never lets a browser sign in over plain HTTP to a name that is not loopback.
- **Both loopback addresses.** When the dashboard's listener is loopback (`127.0.0.1`, `[::1]` or `localhost`), kman listens on both `127.0.0.1` and `[::1]` at that port, and `kman serve` refuses to start if another process holds either: whoever holds the other one is the dashboard to a browser that tries it first. A machine with no IPv6 loopback is served on IPv4 alone. A published container port needs both addresses published. This check covers only the machine or virtual machine kman runs on: under WSL2, Docker Desktop or a virtual machine's port forwarding the browser's loopback is another one, which kman cannot check, and `kman dashboard --remote` says so under WSL.
- **The tunnel** `kman dashboard --remote` prints (and `kman dashboard` prints without the flag over SSH or when the admin listener is not on this machine's loopback) fails unless it gets both local addresses, since `ssh -L 8081:…` carries on when only one binds:

  ```sh
  ssh -o ExitOnForwardFailure=yes -L 127.0.0.1:8081:127.0.0.1:8081 -L "[::1]:8081:127.0.0.1:8081" user@host
  ```

  The double quotes work in a POSIX shell, PowerShell and `cmd.exe`. The command fails on a machine with no IPv6 loopback, so a second one without the second `-L` is printed, marked as for such a machine only.

## The cookie

| Origin | Name | Attributes |
|---|---|---|
| `http`, loopback (the default) | `kman_session_<port>` | `HttpOnly; SameSite=Strict; Path=/` |
| `https` | `__Host-kman_session_<port>` | `Secure; HttpOnly; SameSite=Strict; Path=/` |

- **No `__Host-` and no `Secure` over plain HTTP,** because Safari drops both there and sign-in would loop. One cookie for every browser, rather than one chosen by `User-Agent`. On a loopback name the cookie does not leave the machine, and neither attribute would keep it from another port.
- Neither has `Domain`, `Expires` or `Max-Age`, so closing the browser drops it unless the browser restores sessions. The server's timeouts are what end a session.
- `<port>` is the origin's, 443 for an `https` origin that names none. It is in the name so that two installs on one host name, a `kman demo` among them, do not overwrite each other.
- The value is 32 random bytes as 43 base64url characters. The server accepts exactly that, tries at most 8 cookies of the name, and uses the first that is a live session, so a cookie another server adds beside it does not by itself sign anyone in or out. Another port can still overwrite the cookie, which signs the operator out.
- The admin API and `/metrics` never read it.

## The login link

- `kman dashboard` asks `POST /admin/v1/dashboard/login-links`, which needs an admin token as every admin route does. A dashboard session cannot ask, so a session cannot make itself another.
- The link is `<origin>/ui/login/<token>`, with `?next=<path>` after `kman dashboard --next <path>`. The token is 32 random bytes (43 base64url characters). kman holds only its SHA-256, in memory, for 60 seconds, bound to the admin token that asked, at most 16 at a time per admin token (the oldest goes first).
- **A GET never uses it.** The page is one form with a "Sign in" button that POSTs to the same path, with no script and nothing that submits by itself. The POST removes the link and makes the session in one step, so of two POSTs one wins, and answers 303 to `/ui/`, or to `next` under the rule below, which the page carries in a hidden field.
- A used, expired, unknown or malformed link gets one page that says the link has been used or has expired, to run `kman dashboard` again, and, if the operator did not use it, to check `kman audit` and rotate the admin token.
- **The link is never a program's argument,** which other users of a machine can read. To open a browser, `kman dashboard` writes a `0600` page that forwards to the link into `dashboard-login/` under the config directory, a directory that holds nothing else and the only one it removes old pages from, and opens that file. When it has no browser to open, under WSL, and with `--print-link`, it prints the link instead, and nothing else when the admin listener is on this machine's loopback: the tunnel command, the Safari note and the WSL note follow only with `--remote` (which implies `--print-link`) or when the listener is elsewhere, so that a first-time operator reads one line inside the link's minute. When it opens one it prints no link, but always says that if no dashboard appeared, to run `kman dashboard --print-link`: kman cannot tell that a browser failed to read the file (a snap or flatpak package may not read a hidden directory) or that something else opened it.
- Making a link and signing in are audited (`dashboard.login_link`, `dashboard.sign_in`, both low severity). kman never logs the link, and logs dashboard requests by route and not by path.

## The token-paste fallback

`/ui/login` is a form with one password field (`autocomplete="off"`) that POSTs an admin token, checked as the admin API checks one. The form posts to the full address on the origin, not to a relative path: a TLS proxy's plain HTTP backend can be asked for this page directly, and a token typed into it must still leave over HTTPS. kman then refuses that POST as cross-origin. The body is at most 4 KiB. A wrong token gets the same page and one message, and is neither echoed nor logged; failures are counted in a log line at most once a minute: the first is logged at once, those that follow when the minute ends, and what is still uncounted when kman stops. There is **no lockout or rate limit**, which #6 proposed: an admin token holds 256 random bits, and every user of a machine shares the loopback address, so a lockout would let any of them lock the operator out.

`/ui/login`, and what a page shows when its session ends, **lead with the `kman dashboard` command** and keep this form closed under "No terminal?", so that signing in after a restart does not teach an operator to type an admin token into whatever page asks.

## Where a sign-in returns to

Both ways in take an optional `next`, so an operator returns to the page they were on, or were sent to: kman shows `kman dashboard --next <that path>`. Anyone can choose a path, by sending the operator's browser to it, and this one ends up in a command to copy into a shell. So `next` is followed, accepted and shown only if it matches `^/ui/[A-Za-z0-9._/-]{0,200}$` and has no `//` and no `.` or `..` segment: the path of any dashboard page fits, with no query or fragment. Anything else is `/ui/`. The server, `kman dashboard --next` (which refuses another) and the page that prints the command use the same check, so what is printed holds nothing a shell reads as more than a path.

## Sessions

- **In memory, in the admin service,** keyed by the SHA-256 of the cookie's value, holding the admin token's name and hash and when it was made and last used. The hash is the one of the token that proved the sign-in: the one bound to the link when it was minted, or the one pasted. It is never read again at sign-in, so a rotation that races a sign-in ends the session too. **They end when kman stops.** A reload or a click while kman is down sends the cookie to whatever has taken the port: that cookie must be worth nothing when kman returns. Signing in again is one command.
- **Idle for 12 hours, or 7 days old,** whichever comes first; neither is configurable. Only the operator's own requests count as use. The live stream, the aliveness proof and the session check (below) do not, a page's script makes no other request by itself, and no page polls or fetches because an event arrived, so a tab left open does go idle.
- **Each request checks** the age, the idleness, and that the admin token still exists, is not revoked and has the same hash.
- A sign-in always makes a new session and ends the one the browser held. At most 32 per admin token, the oldest ending first.
- **A session ends** on sign-out (`POST /ui/logout`, which also expires the cookie), on timeout, on rotation or revocation of its admin token (with that token's unused links), and when kman stops. Its live streams close within a second of sign-out, rotation or revocation, and within 15 seconds of a timeout.
- Commands run from the dashboard have the admin token's name as their actor and the browser's address as the client address (ADR 0009 and [#153](https://github.com/kiranscript/kman/issues/153): no separate "via dashboard" mark). Sign-out is audited (`dashboard.sign_out`); a timeout changes nothing in the install and is not.

## What a session may do

The dashboard calls a fixed list of admin commands, and a test holds it to that list: what its pages show; incidents (acknowledge, resolve, this was me); known sources; keys (create, update, enable, disable, rotate, revoke); canaries (create, update, reset); adding an upstream and a credential; credential compromise; alert channels (add, test, remove). It has **no** route to admin tokens, login links, settings, price overrides, backup or prune, and **never changes where an existing upstream sends requests** (`upstream update` and `sync`), which would send a stored credential somewhere new. Alert channels were in that list until [ADR 0018](0018-the-dashboard-manages-alert-channels.md): a session may now add, test and remove them.

## Every request

First, and on every path of the dashboard's listener, `/admin/v1` and `/metrics` included when they share it: while the dashboard is served, a request that carries `Service-Worker: script` gets a script that unregisters itself (below). Then, in this order, on every route under `/ui/`:

1. The response headers below are set, so a refusal carries them too.
2. `Host` is checked.
3. Only GET, HEAD and POST are served, and only a POST changes anything.
4. A request whose `Sec-Fetch-Site` is `same-site` or `cross-site` is refused unless it is a GET or HEAD that navigates a top-level page.
5. `http.CrossOriginProtection` checks it. It has no trusted origins and no bypasses.
6. Every route but the sign-in pages, the static files and the aliveness route needs a session. Without one:
   - a top-level GET whose `Sec-Fetch-Site` is present and not `same-origin` gets a small page that reloads the same path. A navigation from another site (a link to an incident in an alert, for one) arrives without the `Strict` cookie, and the reload is same-origin and carries it. `none` is included because Safari says it for such a navigation to `[::1]`;
   - any other top-level GET gets the page of `/ui/login`, with the path as `next`;
   - any other request gets 401 with the header `Kman-Session: ended`.

## Headers

On every response, static files included:

```
Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; form-action 'self'; worker-src 'none'; base-uri 'none'; frame-ancestors 'none'
X-Frame-Options: DENY
X-Content-Type-Options: nosniff
Referrer-Policy: same-origin
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Resource-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
Permissions-Policy: camera=(), geolocation=(), microphone=(), payment=(), usb=()
Cache-Control: no-store
```

- No `unsafe-inline`, `unsafe-eval`, `data:` or other origin. There are no web fonts; adding one means adding `font-src 'self'` here. `worker-src` is named because scripts' `'self'` would otherwise allow a worker; the browser checks ran without it, and it only adds a refusal.
- `same-origin`, and not the `no-referrer` that #6 proposed: no other origin learns anything either way, and `no-referrer` sends `Origin: null` on the dashboard's own forms, which `CrossOriginProtection` refuses from a browser that sends no `Sec-Fetch-Site`.
- `require-corp` costs nothing: the policy loads nothing from another origin and every response carries `Cross-Origin-Resource-Policy: same-origin`, so the page is cross-origin isolated (a Spectre mitigation) and a future cross-origin subresource has to opt in.
- No `Access-Control-*` header, ever. No `Strict-Transport-Security`: it covers every port of a host name, so it is the TLS proxy's to set.

## htmx

htmx 2 is vendored at a pinned version with a checksum test (its SSE extension was to be too; #156 does without it, since it reconnects by itself, and the page's own script opens the stream), configured by

```html
<meta name="htmx-config" content='{"allowEval":false,"allowScriptTags":false,"selfRequestsOnly":true,"includeIndicatorStyles":false,"historyCacheSize":0,"refreshOnHistoryMiss":true,"defaultSettleDelay":0}'>
```

The first four are what the policy needs (the indicator styles move into the stylesheet). The next two keep htmx from saving pages in `sessionStorage` for Back, which then loads from the server. The last has htmx wire up what it swaps in as it swaps it in, rather than 20 ms after showing it, so that a button works as soon as it can be pressed and no live update arrives while a confirmation is shown and not yet focused. Moving to htmx 4 means running these checks again.

A show-once secret is only ever in the response to an htmx POST: never in a GET, a URL, a redirect, a cookie or an event. kman's own script removes it when the dialog closes and on `pagehide`, clears secret fields on `pagehide`, and reloads a page restored from the back/forward cache. Actions that issue or take a secret need script and have no plain-form fallback.

## What a page does by itself

kman's own script, besides handling secrets as above:

- **A change waits a moment.** For one second after a signed-in page appears or regains focus, activating a control that changes something does nothing, and the page says why. Framing is refused, but another page can still bring a dashboard page up under the second click of a double-click, or the second press of a key. Nothing is asked of the input itself (no pointer movement first), so a keyboard, a touch screen, a screen reader and voice control work as usual after that second.
- **It unregisters any service worker** of the origin when it loads. kman registers none.

## The live stream, and losing the server

- **One stream for each visible tab.** A tab closes its stream when hidden and opens it again when shown, because plain HTTP allows a browser six connections to an origin across all its tabs. At most 6 streams per session and 64 in all, counted apart from the admin API's 16 (ADR 0011). One more is refused. A page numbers its streams, and one that reaches kman after a newer one of the same page, as the page closes a stream as it opens the next, is refused (409) instead of replacing it: it would end the stream the page is on, which the page would take for a loss of the server. A page whose stream fails again right after both checks below pass says live updates are off, and tries again, waiting longer each time.
- **A heartbeat comment every 15 seconds,** so a proxy does not take a quiet stream for a dead one. kman checks the session at each.
- **Each connection begins with the current state** of what it feeds, so a reconnect needs no replay and no fetch, and it changes the page as any live update does: never a form being typed in.
- **A page that loses its server goes quiet.** On any stream error it closes the stream before the browser reconnects by itself and, until the checks below pass, sends nothing that carries the cookie, the operator's actions included, and swaps nothing in.
- **Before it opens the stream again,** after an error or on being shown, it asks for proof that the server is the same run, with no cookie: kman makes a random key at each start, and writes into each signed-in page a random page id and that page's own key, the HMAC-SHA256 of the id under the run's key. The page sends its id and a fresh nonce to a sessionless route, which answers the nonce's HMAC-SHA256 under that page's key. No key is ever sent by the browser, and a thief with a session learns the keys of the pages they load and never of the operator's.
  - No answer: the page says the server cannot be reached, and tries again.
  - An answer without the proof (kman restarted, or something else is there): the page says so, with how to sign in again, and stops.
  - Proof: the page asks `GET /ui/session`, with the cookie. 204 means open the stream; 401 with `Kman-Session: ended` means the session ended. A stream reports no status, so this is how the page tells the two apart.
- **A session that ends is shown over the page,** on any 401 with that header, with the command that returns to it. The page does not navigate or reload by itself, so what was typed in a form is still there to read.

## After something else held the port

While kman is down, whatever listens on its port serves pages for its origin. Over HTTPS it cannot, without the certificate's key. Over plain HTTP, kman undoes what it can:

- Static files are served under a path with a random part made at each start, so nothing cached earlier is loaded as kman's script or stylesheet.
- Every sign-in response (the sign-in pages and the redirect after them) that passed the checks above carries `Clear-Site-Data: "cache", "storage"`, and every operator signs in again after a restart. A request the checks refused carries none. It did, until the review of v0.3.0, which could not make a browser act on it from another site but saw no use for it.
- Any request, on any path of the dashboard's listener, that carries `Service-Worker: script` is answered with a script that unregisters itself. kman registers no worker, its policy allows none, and its page script unregisters any it finds, which reaches a worker that passes kman's pages through.

This is not complete. A worker registered to hold on keeps answering until the browser next fetches its script (the specification forces that after 24 hours; not checked here), and a page cached at a fixed address, the paste form's included, is shown until something clears it. If anything else held the port, clear the browser's data for the dashboard's origin and sign in with a link.

## Changes to earlier decisions

- **SPEC §13** now names the origin, the cookie, the sessions in memory, the live stream's rules and the headers' source. **§9** keeps alert links to a `dashboard.url` the dashboard is served from. **§1** invariant 8 and **§3** say both loopback addresses and HTTPS or a loopback name. **§12** says what ends a session, and gives `dashboard` its two flags.
- **SPEC §14 and the build order** had dashboard sessions in migration `0003` ([#25](https://github.com/kiranscript/kman/issues/25): "sessions survive a restart"). They are not stored, and login links were never to be. M3 adds no migration for sign-in. [#155](https://github.com/kiranscript/kman/issues/155) asks for both tables in `0003`, for plain HTTP off loopback to be refused only unless explicitly enabled, and for a route gate that excepts the sign-in pages alone; this ADR replaces all three (the static files, the aliveness route and the worker script need no session either). #156 gains the page script's and the stream's rules above.
- **ADR 0004** holds: sign-in and sign-out go through the admin service and are audited, and the session cookie is refused on `/admin/v1/*`. Sessions and links are memory-only, as child keys are.
- **#10** said an `HttpOnly`, `SameSite=Strict` cookie, about 12 h idle and 7 d absolute, ended by rotation: kept. It said plain HTTP off loopback is refused unless explicitly enabled: for signing in, it is now refused always. Its `ssh -L` command gains the second forward.
- **[#153](https://github.com/kiranscript/kman/issues/153)** said the dashboard is on by default wherever the admin listener is TCP: with TLS on that listener it also needs `dashboard.url`.

## Considered options

- **`localhost` with a short idle timeout.** Rejected as the answer to shared cookies. A timeout does nothing to a thief who uses a cookie at once, since each use renews it, and it signs the operator out. The host name keeps the cookie from ordinary development servers; the idle timeout stays at 12 hours.
- **A random host name per install.** Rejected: the name would be the secret, and it shows in history, logs, certificates and every `Host`.
- **`__Host-` everywhere, and tell Safari users to use another browser.** Rejected: Safari is a Mac's default browser.
- **Sessions in SQLite, surviving a restart.** Rejected for the replay above. It also made `kman restore` bring back signed-out sessions.
- **CSRF tokens in forms.** Rejected: `CrossOriginProtection` with `SameSite=Strict` covers the browsers kman supports, and there would be a token to leak.
- **The link's token in the URL fragment,** so no server or proxy log sees it. Rejected: it needs a script to read it on the sign-in page, and a used token is worthless.
- **A code typed from the terminal as a second part of the link.** Rejected: more typing on every sign-in, against someone who reads the operator's screen within 60 seconds.
- **Asking for the admin token again before a destructive action.** Rejected: it puts the long-lived secret into the browser again and again, and slows leak response.

## Consequences

- #155 builds the sign-in, sessions and protections; #156 the page script (secrets, Back, the wait before a change, workers, losing and resuming the server) and the stream, which htmx's SSE extension does not give as it comes, since it reconnects by itself: #156 changes how it makes its stream or does without it; #157 to #162 the hostile-data tests.
- Alerts link to an incident only when `dashboard.url` is set, as today, and only while the dashboard is served from it. A value kman accepts today and the rules above refuse (a path, or `http` to a name that is not loopback) gives no dashboard and no link. #153's three clicks from an alert's link hold for operators who set it: a default `kman.localhost` link in a chat would work only on one machine.
- An operator signs in again after every restart or upgrade, and after closing the browser. Signing in clears what the browser had cached for the origin.
- An existing install with another process on `[::1]` at the admin port stops starting once the dashboard ships, with a message naming the address. `dashboard: false` avoids it.
- `dashboard: false` ([#153](https://github.com/kiranscript/kman/issues/153)) and the `dashboard.url` that ships today share a key in `kman.yaml`, so #155 has to read both shapes or rename one, and say which in SPEC.
- The browser checks are a snapshot. The security review before `v0.3.0` ran them again, in Chrome and Firefox only (above). They are to be run again, with Safari's cache checked with Safari opened normally, when a browser changes how it treats cookies or caches from loopback; and if Safari starts to keep `Secure` cookies from loopback, the cookie can gain `__Host-` there.
