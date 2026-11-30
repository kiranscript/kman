# Browser checks for the dashboard's login design (kman#154)

Run 2026-11-30. The findings and what kman does about them are in ADR 0016
(`docs/adr/0016-…`) on `main`; this branch keeps the harness and the raw results
and is never merged.

## Run it

- In CI: a push to this branch runs `.github/workflows/dashboard-browser-checks.yml`.
- By hand: `node docs/research/dashboard-browser-checks/harness.mjs chrome|firefox|edge|safari|safari-plain`,
  with the browser's driver on `PATH` (or `CHROMEDRIVER`, `GECKODRIVER`, `EDGEDRIVER`).
  It serves ports 28481 ("kman") and 28499 ("another server") on `127.0.0.1` and `[::1]`.
  `safari` needs `sudo safaridriver --enable`; `safari-plain` opens Safari itself.

## Results

`dashboard-browser-checks/results/` holds one file per system and browser:
every file from [run 46414603685](https://github.com/kiranscript/kman/actions/runs/46414603685),
and macOS 15 Chrome and Firefox from
[run 46415820572](https://github.com/kiranscript/kman/actions/runs/46415820572),
whose other finished jobs agreed with the first run.

The `results-persistence-*` files are from
[run 46420331415](https://github.com/kiranscript/kman/actions/runs/46420331415)
(`ONLY=persistence`, which is also what the workflow now runs): what a process
that held the port can leave in the browser, and what the real server's responses
remove. `reachedServer: false` means the browser showed it without asking.

## Reading them

- Cookie names: `__Host-k` and `ksec` are `Secure`, with and without the prefix;
  `kplain` has no `Secure`; `__Host-nosecure` is the control every browser must drop.
- `otherPortOverwrites`, `subdomainTossing` and `__Host-` rows say nothing about
  Safari: it dropped the `Secure` cookies those checks write.
- In `persistence`, Safari 27.2 on macOS 15 cannot resolve `kman.localhost`, so
  those rows are empty.
- `redirectFile` fails under safaridriver, which does not load `file://`;
  `safari-plain` covers that path.
- `back` under safaridriver on macOS 15 fails for `kman.localhost`, which that
  Safari cannot resolve.
- The `htmx` entry `adr` serves a hostile fragment, so the violations it lists are
  the policy blocking it; `adrClean` is the same configuration with a clean one.

## Vendored for the checks

htmx.org 2.0.11 (`dist/htmx.min.js`) and htmx-ext-sse 2.2.4 (`dist/sse.min.js`), from npm.
