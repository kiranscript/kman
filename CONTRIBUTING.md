# Contributing to kman

This guide covers local development, testing, code generation, and the checks CI runs before merge.

## Prerequisites

- **Go** matching [`go.mod`](go.mod) (`toolchain go1.27.5`). Development tools (`templ`, `staticcheck`, `govulncheck`, `benchstat`) are pinned in [`tools/go.mod`](tools/go.mod) and run via `go tool`, so you do not need to install them globally.
- **Node.js 22+** and `npm` for [`tui/`](tui/README.md) and the Node SDK end-to-end tests.
- **Optional** (only needed for opt-in suites): Python 3 with `venv`/`pip` (Python SDK e2e), Google Chrome or Chromium on Linux (`chromedp` browser tests), Linux unprivileged user namespaces (`scripts/record-network.sh`), or root + systemd as PID 1 (`systemd-creds` tests).

## Day-to-day testing

### Go tests, gates, and e2e

Run the same test script CI uses ([`.github/scripts/test-go.sh`](.github/scripts/test-go.sh)):

```sh
bash .github/scripts/test-go.sh
```

The script runs unit packages normally and runs `./gates` and `./e2e` with `-count=1`, because `e2e` builds `./cmd/kman` in a subprocess and `gates` inspects the repository tree, which Go's test cache can miss.

Other common Go test commands:

```sh
CGO_ENABLED=1 bash .github/scripts/test-go.sh -race   # Race detector
go -C tools test ./...                                # Tools module tests
go test -count=1 ./gates                              # Architectural gates only
go test -count=1 -v -run '^TestCanaryDeadlineGate$' ./e2e  # 5s alert-deadline load test
```

### Terminal client (`tui/`)

Unit and component tests run against fake admin API responses and need no server:

```sh
cd tui
npm ci
npm run typecheck
npm run build
npm test
```

## Linting, templates, and generated docs

These match CI's `lint` and `cross-compile` jobs ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)). On pull requests, CI also runs `bench` (`benchstat` + `go -C tools run ./benchgate`) and `price-flags` (`internal/pricing/pricegen check`), while `dashboard-browser` and `tui` skip when changes are docs-only:

```sh
go vet ./... && go -C tools vet ./...
go tool -modfile=tools/go.mod staticcheck ./... && go -C tools tool staticcheck ./...
go tool -modfile=tools/go.mod govulncheck ./...
go mod tidy -diff && go -C tools mod tidy -diff
```

Cross-compile check (`CGO_ENABLED=0`):

```sh
for target in linux/amd64 linux/arm64 darwin/amd64 darwin/arm64 windows/amd64; do
  CGO_ENABLED=0 GOOS="${target%/*}" GOARCH="${target#*/}" go build -trimpath -o /dev/null ./cmd/kman
done
```

### Regenerating `.templ` and committed docs

If you edit `internal/dashboard/*.templ`, CLI flags/help, admin API routes/schemas, or SDK snippets, regenerate the committed artifacts before committing (tests fail if they are stale):

```sh
# Dashboard HTML templates
go -C tools tool templ generate -path ../internal/dashboard

# Committed docs and OpenAPI spec
go test ./cmd/kman -run CLIReferenceIsCurrent -update             # docs/cli.md
go test ./internal/adminapi -run OpenAPIDocumentIsCurrent -update # docs/admin-api/openapi.json
go test ./internal/adminapi -run AdminAPIReferenceIsCurrent -update # docs/admin-api/README.md
go test ./e2e -run TheSDKDocIsCurrent -update                    # docs/sdks.md
```

## Interactive demos

- **Dashboard + mock traffic (`kman demo`):**

  ```sh
  go run ./cmd/kman demo --print-link
  ```

  Omit `--print-link` if you have a local desktop browser; keep `--print-link` under WSL or SSH. It creates a throwaway install in a temporary directory, ignores `KMAN_*` environment variables, seeds fake traffic and incidents, and deletes everything on `Ctrl+C`.

- **TUI in-memory demo:**

  ```sh
  (cd tui && ./node_modules/.bin/tsx test/demo.tsx)
  ```

- **Full local CLI + TUI + mock-upstream lab:**
  See [`tui/test/usability/README.md`](tui/test/usability/README.md) and [`tui/test/usability/setup.sh`](tui/test/usability/setup.sh).

## Opt-in test suites

These suites skip automatically unless their environment variable or fixture is present:

- **Dashboard headless browser & accessibility tests (`chromedp` + vendored `axe-core`, Linux only):**

  ```sh
  KMAN_E2E_BROWSER=google-chrome go test -count=1 -parallel 2 -timeout 30m ./internal/dashboard
  KMAN_E2E_BROWSER=google-chrome go test -count=1 -run '^(TestDashboardBrowser.*|TestCrossSiteDeepLinkKeepsTheSession|TestSignInClearsTheBrowsersCacheAndStorage|TestAServiceWorkerCheckGetsOneThatUnregisters|TestPlainHTTPNeverCarriesThePastedAdminToken|TestPlantedSecretsAppearOnlyWhereTheyAreMeantTo)$' ./e2e
  ```

  Unsharded `./internal/dashboard` can exceed Go's default 10m timeout; CI splits it across 5 shards (`KMAN_BROWSER_SHARD=0/5` through `4/5`, `-parallel 2 -timeout 15m`). `KMAN_SCREENSHOTS=<dir>` saves screenshots in `./internal/dashboard` (1440, 1024, and 768 px) and `./e2e`.

- **Pinned Python & Node SDK e2e tests:**

  ```sh
  e2e/testdata/sdk/install.sh
  KMAN_E2E_SDK=required go test -count=1 -run '^(TestOfficialSDKs|TestTheSDKDocSnippets)' ./e2e
  ```

- **Dashboard busy-week render performance tests (700k events in `TestPageRenderTimesOnABusyWeek`, 300k in `TestBusyKeyPageIsUnderTheBudget`):**

  ```sh
  KMAN_PERF=1 go test -v -run 'TestPageRenderTimesOnABusyWeek|TestBusyKeyPageIsUnderTheBudget' ./internal/dashboard
  ```

- **Live TUI API contract tests (`tui/test/live.test.ts`):**
  Point at a throwaway `kman serve` instance running on the same machine with at least one upstream and credential configured:

  ```sh
  (cd tui && KMAN_TUI_LIVE_URL=http://127.0.0.1:18081 KMAN_TUI_LIVE_TOKEN=kma_... npm test -- test/live.test.ts)
  ```

- **Network-egress check (Linux with unprivileged user namespaces):**

  ```sh
  go build -o /tmp/kman ./cmd/kman
  sh scripts/record-network.sh /tmp/kman
  sh scripts/record-network.sh /tmp/kman --control
  ```

- **`systemd-creds` vault tests:** Require root and systemd as PID 1 (`KMAN_TEST_SYSTEMD=1`); CI runs these in a privileged container.

## Architecture and repo conventions

- **Quality gates ([`gates/gates_test.go`](gates/gates_test.go), [`SPEC.md` §17](SPEC.md#17-testing-and-quality-gates)):**
  - `internal/` packages follow a strict dependency graph ([ADR 0006](docs/adr/0006-module-map.md)), and every package under `internal/` must have tests.
  - Only `main` reads the wall clock (`time.Now`, `time.Since`, `time.Until`); timer-driven tests under `internal/` run inside `testing/synctest` instead of calling `time.Sleep`.
  - `internal/pricing` ([ADR 0007](docs/adr/0007-price-data-ships-with-releases.md)) and `internal/policy/geoip` ([ADR 0008](docs/adr/0008-no-network-call-unless-configured.md)) must not depend on network packages.
- **Terminology and ADRs:** Match [`GLOSSARY.md`](GLOSSARY.md) when naming domain concepts, and check [`docs/adr/`](docs/adr) before changing module or API boundaries.
- **Documentation checks:** [`cmd/kman/docs_test.go`](cmd/kman/docs_test.go) verifies relative Markdown links, heading anchors, and `kman` command/flag references across `README.md`, `SECURITY.md`, `THREAT-MODEL.md`, `CHANGELOG.md`, and `docs/` (excluding `docs/adr/` and `docs/agents/`). [`tools/releasecheck`](tools/releasecheck/reposlug_test.go) also verifies that [`docs/releasing.md`](docs/releasing.md) lists every non-Go file that names the repository slug.

## Security reports

Please report vulnerabilities privately instead of opening a public issue or pull request; see [`SECURITY.md`](SECURITY.md).
