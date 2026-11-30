# The dashboard signs in on its own host name, and its sessions end when kman stops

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

`[::1]` behaved as `127.0.0.1` did everywhere. Every browser dropped the control, a `__Host-` cookie sent without `Secure`.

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

Not checked: Windows 11 and desktop Linux installs rather than runner images, browsers older than these, mobile browsers, browsers installed as snap or flatpak, a reverse proxy, Docker's published ports, and a real `ssh -L`.

## Where it is served

- **One origin.** The dashboard answers one origin: `dashboard.url` when set, otherwise `http://kman.localhost:<port>`, the port being its listener's (`admin_listen`, or `dashboard_listen` when the admin API is a Unix socket). Cookies, login links and the allowed `Host` all come from it.
- **`kman.localhost`, and not `localhost`** (RFC 6761). Any development server the operator visits on `localhost` or `127.0.0.1` would receive a dashboard cookie set there. A name of its own closes that. It does not close a server someone runs to catch the cookie: see the threat model.
- **The `Host` allowlist is that origin's host and port,** compared without case. A loopback name or address that is not the origin (`localhost`, `127.0.0.1`, `[::1]`, `kman.localhost`, at any port) gets a fixed page that links to the origin and says to set `dashboard.url` if the browser cannot open it. It reads and sets no cookie and answers only GET. Every other `Host` is refused with 421, which is what stops DNS rebinding.
- **Safari before macOS 26 cannot open `kman.localhost`.** `kman dashboard` says so on a macOS older than 26, and with the headless instructions, naming the two ways out: another browser, or `dashboard.url: http://localhost:8081`, which gives up the separation above.
- **HTTPS, or a loopback name.** `dashboard.url` is an origin with no path, `https`, or `http` only for a loopback name or address. With TLS on the listener it must be set, since no certificate is for `kman.localhost` by default. When either rule is not met, kman runs, serves no dashboard, and logs why. `allow_plain_http` still decides whether the listener may bind off loopback, as in a container; it never lets a browser sign in over plain HTTP to a name that is not loopback.
- **Both loopback addresses.** When the dashboard's listener is loopback (`127.0.0.1`, `[::1]` or `localhost`), kman listens on both `127.0.0.1` and `[::1]` at that port, and `kman serve` refuses to start if another process holds either: whoever holds the other one is the dashboard to a browser that tries it first. A machine with no IPv6 loopback is served on IPv4 alone. A published container port needs both addresses published.
- **The tunnel** `kman dashboard` prints fails unless it gets both local addresses, since `ssh -L 8081:…` carries on when only one binds:

  ```sh
  ssh -o ExitOnForwardFailure=yes -L 127.0.0.1:8081:127.0.0.1:8081 -L '[::1]:8081:127.0.0.1:8081' user@host
  ```

## The cookie

| Origin | Name | Attributes |
|---|---|---|
| `http`, loopback (the default) | `kman_session_<port>` | `HttpOnly; SameSite=Strict; Path=/` |
| `https` | `__Host-kman_session_<port>` | `Secure; HttpOnly; SameSite=Strict; Path=/` |

- **No `__Host-` and no `Secure` over plain HTTP,** because Safari drops both there and sign-in would loop. One cookie for every browser, rather than one chosen by `User-Agent`. On a loopback name the cookie does not leave the machine, and neither attribute would keep it from another port.
- Neither has `Domain`, `Expires` or `Max-Age`, so closing the browser drops it unless the browser restores sessions. The server's timeouts are what end a session.
- The port is in the name so that two installs on one host name, a `kman demo` among them, do not overwrite each other.
- The value is 32 random bytes as 43 base64url characters. The server accepts exactly that, tries at most 8 cookies of the name, and uses the first that is a live session, so a cookie another server adds beside it does not by itself sign anyone in or out. Another port can still overwrite the cookie, which signs the operator out.
- The admin API and `/metrics` never read it.

## The login link

- `kman dashboard` asks `POST /admin/v1/dashboard/login-links`, which needs an admin token as every admin route does. A dashboard session cannot ask, so a session cannot make itself another.
- The link is `<origin>/ui/login/<token>`. The token is 32 random bytes (43 base64url characters). kman holds only its SHA-256, in memory, for 60 seconds, bound to the admin token that asked, at most 16 at a time per admin token (the oldest goes first).
- **A GET never uses it.** The page is one form with a "Sign in" button that POSTs to the same path, with no script and nothing that submits by itself. The POST removes the link and makes the session in one step, so of two POSTs one wins, and answers 303 to `/ui/`.
- A used, expired, unknown or malformed link gets one page that says the link has been used or has expired, to run `kman dashboard` again, and, if the operator did not use it, to check `kman audit` and rotate the admin token.
- **The link is never a program's argument,** which other users of a machine can read. To open a browser, `kman dashboard` writes a `0600` page in the config directory that forwards to the link, and opens that file. When it has no browser to open (and with `--print-link`), it prints the link and the tunnel command instead; when it opens one it prints no link. A browser that may not read hidden directories (a snap or flatpak package) is expected to need `--print-link`.
- Making a link and signing in are audited (`dashboard.login_link`, `dashboard.sign_in`, both low severity). kman never logs the link, and logs dashboard requests by route and not by path.

## The token-paste fallback

`/ui/login` is a form with one password field (`autocomplete="off"`) that POSTs an admin token, checked as the admin API checks one. The body is at most 4 KiB. A wrong token gets the same page and one message, and is neither echoed nor logged; failures are counted in a log line at most once a minute. There is **no lockout or rate limit**, which #6 proposed: an admin token holds 256 random bits, and every user of a machine shares the loopback address, so a lockout would let any of them lock the operator out. An optional `next` returns the operator to the page a session ended on; it is followed only if it is a path under `/ui/` with no scheme, host or backslash, and is `/ui/` otherwise.

## Sessions

- **In memory, in the admin service,** keyed by the SHA-256 of the cookie's value, holding the admin token's name and hash and when it was made and last used. **They end when kman stops.** An open tab keeps reconnecting while kman is down, and whatever has taken the port receives its cookie: that cookie must be worth nothing when kman returns. Signing in again is one command.
- **Idle for 12 hours, or 7 days old,** whichever comes first; neither is configurable. Only the operator's own requests count as use. The live stream does not, and no page polls or fetches because an event arrived, so a tab left open does go idle.
- **Each request checks** the age, the idleness, and that the admin token still exists, is not revoked and has the same hash.
- A sign-in always makes a new session and ends the one the browser held. At most 32 per admin token, the oldest ending first.
- **A session ends** on sign-out (`POST /ui/logout`, which also expires the cookie), on timeout, on rotation or revocation of its admin token (with that token's unused links), and when kman stops. Its live streams close within a second of sign-out, rotation or revocation, and within 15 seconds of a timeout.
- Commands run from the dashboard have the admin token's name as their actor and the browser's address as the client address (ADR 0009 and [#153](https://github.com/kiranscript/kman/issues/153): no separate "via dashboard" mark). Sign-out is audited (`dashboard.sign_out`); a timeout changes nothing in the install and is not.

## What a session may do

The dashboard calls a fixed list of admin commands, and a test holds it to that list: what its pages show; incidents (acknowledge, resolve, this was me); known sources; keys (create, update, enable, disable, rotate, revoke); canaries (create, update, reset); adding an upstream and a credential; credential compromise. It has **no** route to admin tokens, login links, settings, alert channels, price overrides, backup or prune, and **never changes where an existing upstream sends requests** (`upstream update` and `sync`), which would send a stored credential somewhere new.

## Every request

In this order, on every route under `/ui/`:

1. The response headers below are set, so a refusal carries them too.
2. `Host` is checked.
3. Only GET, HEAD and POST are served, and only a POST changes anything.
4. A request whose `Sec-Fetch-Site` is `same-site` or `cross-site` is refused unless it is a GET or HEAD that navigates a top-level page.
5. `http.CrossOriginProtection` checks it. It has no trusted origins and no bypasses.
6. Every route but the sign-in pages and the static files needs a session. A navigation from another site arrives without the `Strict` cookie (a link to an incident in an alert, for one), so when such a GET has no session the answer is a small page that reloads the same path; the reload is same-origin and carries the cookie.

## Headers

On every response, static files included:

```
Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'
X-Frame-Options: DENY
X-Content-Type-Options: nosniff
Referrer-Policy: same-origin
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Resource-Policy: same-origin
Permissions-Policy: camera=(), geolocation=(), microphone=(), payment=(), usb=()
Cache-Control: no-store
```

- No `unsafe-inline`, `unsafe-eval`, `data:` or other origin. There are no web fonts; adding one means adding `font-src 'self'` here.
- `same-origin`, and not the `no-referrer` that #6 proposed: no other origin learns anything either way, and `no-referrer` sends `Origin: null` on the dashboard's own forms, which `CrossOriginProtection` refuses from a browser that sends no `Sec-Fetch-Site`.
- No `Access-Control-*` header, ever. No `Strict-Transport-Security`: it covers every port of a host name, so it is the TLS proxy's to set.

## htmx

htmx 2 and its SSE extension are vendored at pinned versions with a checksum test, configured by

```html
<meta name="htmx-config" content='{"allowEval":false,"allowScriptTags":false,"selfRequestsOnly":true,"includeIndicatorStyles":false,"historyCacheSize":0,"refreshOnHistoryMiss":true}'>
```

The first four are what the policy needs (the indicator styles move into the stylesheet). The last two keep htmx from saving pages in `sessionStorage` for Back, which then loads from the server. Moving to htmx 4 means running these checks again.

A show-once secret is only ever in the response to an htmx POST: never in a GET, a URL, a redirect, a cookie or an event. kman's own script removes it when the dialog closes and on `pagehide`, clears secret fields on `pagehide`, and reloads a page restored from the back/forward cache. Actions that issue or take a secret need script and have no plain-form fallback.

## Changes to earlier decisions

- **SPEC §13** now names the origin, the cookie, the sessions in memory and the headers' source. **§1** invariant 8 and **§3** say both loopback addresses and HTTPS or a loopback name. **§12** says what ends a session.
- **SPEC §14 and the build order** had dashboard sessions in migration `0003` ([#25](https://github.com/kiranscript/kman/issues/25): "sessions survive a restart"). They are not stored, and login links were never to be. M3 adds no migration for sign-in. [#155](https://github.com/kiranscript/kman/issues/155) asks for both tables in `0003`; this ADR replaces that.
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

- #155 builds the sign-in, sessions and protections; #156 the script that handles secrets and Back, and the stream's rules; #157 to #161 the hostile-data tests.
- An operator signs in again after every restart or upgrade, and after closing the browser.
- An existing install with another process on `[::1]` at the admin port stops starting once the dashboard ships, with a message naming the address. `dashboard: false` avoids it.
- `dashboard: false` ([#153](https://github.com/kiranscript/kman/issues/153)) and the `dashboard.url` that ships today share a key in `kman.yaml`, so #155 has to read both shapes or rename one, and say which in SPEC.
- The browser checks are a snapshot. The security review before `v0.3.0` ([#165](https://github.com/kiranscript/kman/issues/165)) runs them again, and if Safari starts to keep `Secure` cookies from loopback, the cookie can gain `__Host-` there.
