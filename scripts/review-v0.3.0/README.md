# Probes of the security review of v0.3.0

What [the review](../../docs/security-review-v0.3.0.md) ran by hand, kept so it can be run again. Every script probes **a kman you start yourself, from a throwaway home**: `mkinstall.sh` makes one, and the others take its directory as `INSTANCE`. Nothing here is a CI job. They need Linux, Python 3, curl and a built `kman`; the browser and scanner ones need what they say.

```sh
export KMAN=$PWD/kman                       # the binary under test
D=$(mktemp -d)                              # where the throwaway install lives
scripts/review-v0.3.0/mkinstall.sh $D/i 18881 18880 18890
export INSTANCE=$D/i
```

| Script | What it does |
|---|---|
| `shell_probes.py ADMINPORT` | The shell of `/ui/`: foreign and loopback `Host`, every other method, the headers on every kind of response, odd paths, a login link (GETs, 30 racing POSTs), the cookie's attributes, fixation, nine cookies, the admin API and `/metrics` with the cookie, cross-site and same-site requests with and without `Origin`, oversize bodies. 79 checks. |
| `stream_probes.py ADMINPORT PROXYPORT` | Streams: 6 a session and 64 in all, a never-reading client while 3,000 requests arrive, and a live stream when its admin token is revoked or rotated. |
| `slow_stream_probe.py ADMINPORT PROXYPORT` | A stream whose client reads nothing, flooded with events, and how fast it ends when its admin token is revoked. |
| `slow_body_probe.py ADMINPORT N SECONDS [login\|link\|unauth-ui\|admin]` | N connections that send a head and a part of a body and stop: how many are still open after SECONDS, and what they cost. |
| `seed_hostile.sh PROXYPORT` | Hostile text through the real binary, where an operator or a stranger can put it: a key's note, a canary's place, known-source labels, the method and path of requests. Start `listener.py` first (`LISTENER_LOG=… python3 listener.py`): a request that reaches it was made by a payload. |
| `webdriver_hostile.py chrome\|firefox ADMINPORT` | Signs a real browser in over WebDriver and opens every page, reporting whether a script ran, whether text became markup, and whether the payload text shows. It cannot see a CSP violation (its listener comes after the load); the hostile-data harness in `internal/dashboard` does. Needs `CHROMEDRIVER` and `CHROME_BIN`, or `GECKODRIVER` and `FIREFOX_BIN`. |
| `webdriver_storage.py chrome\|firefox ADMINPORT` | Whether another site's `<img>` or `fetch` makes the browser clear the dashboard's storage. |
| `zap_scan.py ADMINPORT baseline\|active` | OWASP ZAP (`ghcr.io/zaproxy/zaproxy:stable`) signed in, with `/ui/logout` left out. See its docstring for the container's route to loopback. |

The browser checks of [ADR 0016](../../docs/adr/0016-the-dashboard-signs-in-on-its-own-host-name-and-its-sessions-end-when-kman-stops.md) are the harness on the branch `research/dashboard-browser-checks`: `node harness.mjs chrome|firefox` with `CHROMEDRIVER` or `GECKODRIVER` set. The tests of the review, which run in CI, are `TestDashboardBrowserHostilePagesChangeAndReadNothing` (`e2e`), `TestThisWasMeAddsOnlyWhatItsConfirmationListed`, `TestARefusedRequestToASignInPageClearsNothing` and `TestNothingPromisesAnAlertForARetiredSecretUntilTheRuleExists` (`internal/dashboard`).
