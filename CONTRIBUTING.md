# Contributing to kman

This guide covers local development, testing, code generation, and the checks CI runs before merge.

## Prerequisites

- **Go** matching [`go.mod`](go.mod) (`toolchain go1.27.5`). Development tools (`staticcheck`, `govulncheck`, `benchstat`) are pinned in [`tools/go.mod`](tools/go.mod) and run via `go tool`.
- **Node.js 22+** (26 for the project tools in `tools/ts/`) and `npm` for the React dashboard (`web/`) and Node SDK end-to-end tests. The Node server (`server/`) needs the exact version pinned in [`server/package.json`](server/package.json), because a build carries the Node that made it.
- **Optional** (only needed for opt-in suites): Playwright Chromium (`npx playwright install chromium` in `web/`), Python 3 with `venv`/`pip` (Python SDK e2e), Linux unprivileged user namespaces (`scripts/record-network.sh`), or root + systemd as PID 1 (`systemd-creds` tests).

## Day-to-day testing

### Web dashboard (`web/`)

The embedded React 19 + TypeScript SPA lives in `web/` and builds into `internal/dashboard/spadist/` (gitignored except `.keep`; built before packaging/running full browser tests):

```sh
npm --prefix web ci --prefer-offline
npm --prefix web run gen:api        # regenerate src/api/generated.ts from docs/admin-api/openapi.json
npm --prefix web run check:api      # fail if generated.ts is stale
npm --prefix web run typecheck
npm --prefix web run test           # Vitest unit tests
npm --prefix web run build          # builds SPA into internal/dashboard/spadist/
npm --prefix web run test:e2e       # Playwright browser & CSP/security suite
npm --prefix web run test:e2e:node  # What of it web/e2e/node-tests.json lists, against server/build/kman
```

### Node server (`server/`)

The TypeScript server that will replace the Go one ([ADR 0024](docs/adr/0024-the-server-moves-to-typescript-on-nodejs.md)). The Go build stays the released kman until then.

```sh
npm --prefix server ci
npm --prefix server run build       # the single-file executable, server/build/kman
npm --prefix server run typecheck
npm --prefix server run lint
npm --prefix server test            # builds, then runs the unit tests, the gates and the executable's tests
```

To compare the executable with the Go build, make both from the same commit:

```sh
go build -trimpath -o /tmp/kman-go ./cmd/kman
KMAN_GO_BIN=/tmp/kman-go npm --prefix server test
```

With `KMAN_LAST_RELEASE_BIN=<kman of the last Go release>` as well, that release must open every install this build has upgraded.

- A module is a folder in `server/src/`, named like its package in `internal/`. Commands are in `server/src/cmd/`. A test sits beside the code it tests.
- `server/gates/` holds the import rule, the clock seam (only `main.ts`, `cmd/` and `run/` read the clock), the rule that every module has a test, and the one that price data is never fetched. Their tests also run on a planted tree that breaks each rule on purpose.
- Files run as they are under Node, so imports end in `.ts` and only erasable TypeScript syntax is used.

### Go tests, gates, and e2e

Run the same test script CI uses ([`.github/scripts/test-go.sh`](.github/scripts/test-go.sh)):

```sh
bash .github/scripts/test-go.sh
```

The script runs unit packages normally and runs `./gates` and `./e2e` with `-count=1`, because `e2e` builds `./cmd/kman` in a subprocess and `gates` inspects the repository tree, which Go's test cache can miss.

Other common Go test commands:

```sh
CGO_ENABLED=1 bash .github/scripts/test-go.sh -race   # Race detector
go -C tools test -count=1 ./...                       # Tools module tests
go test -count=1 ./gates                              # Architectural gates only
go test -count=1 -v -run '^TestCanaryDeadlineGate$' ./e2e  # 5s alert-deadline load test
```

### End-to-end tests in TypeScript (`e2e/ts/`)

The end-to-end suite is moving from Go to TypeScript (#297). It drives any kman executable from outside, and needs Node 26. [`COVERAGE.md`](e2e/ts/COVERAGE.md) lists what has moved.

```sh
npm --prefix e2e/ts ci --ignore-scripts
go build -trimpath -o /tmp/kman ./cmd/kman
KMAN_E2E_BIN=/tmp/kman npm --prefix e2e/ts test                    # every group but canary_deadline
KMAN_E2E_BIN=/tmp/kman npm --prefix e2e/ts test -- spend gateway   # spend.test.ts and gateway.test.ts
KMAN_E2E_BIN=/tmp/kman npm --prefix e2e/ts test -- canary_deadline # 5s alert-deadline load test, which runs alone
npm --prefix e2e/ts run typecheck
npm --prefix e2e/ts run lint
```

The `sdk` group skips until `e2e/testdata/sdk/install.sh` has run. The `version` group needs a kman built from the commit that is checked out. The `install_ps1` group runs on Windows, and under WSL when `KMAN_E2E_WINDOWS_BIN` names a `kman.exe` (`GOOS=windows go build`). `KMAN_E2E_UPDATE=1 npm test -- docs` rewrites the generated parts of `docs/sdks.md`. For the Node build, `npm test -- --node` runs only what `e2e/ts/node-groups.json` switches on: `"all"` of a group, or a list of its tests' names, such as `{"serve": "all", "gateway": ["a stream passes through"]}`.

### Project tools in TypeScript (`tools/ts/`)

The price-table generator, the release checks and the reference-page generators, beside the Go ones they replace ([README](tools/ts/README.md)):

```sh
npm --prefix tools/ts ci --ignore-scripts
npm --prefix tools/ts run typecheck
npm --prefix tools/ts run lint
KMAN_BIN=/tmp/kman npm --prefix tools/ts test   # a kman made with go build, for the CLI page
```

## Linting and generated docs

These match CI's `lint` and `cross-compile` jobs ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)). On pull requests, CI also runs `bench` (`benchstat` + `go -C tools run ./benchgate`) and `price-flags` (the price generator's `check`, in TypeScript and in Go):

```sh
go vet ./... && go -C tools vet ./...
go tool -modfile=tools/go.mod staticcheck ./... && go -C tools tool staticcheck ./...
go tool -modfile=tools/go.mod govulncheck ./...
go mod tidy -diff && go -C tools mod tidy -diff
```

Cross-compile check across all 6 targets (`CGO_ENABLED=0`):

```sh
for target in linux/amd64 linux/arm64 darwin/amd64 darwin/arm64 windows/amd64 windows/arm64; do
  CGO_ENABLED=0 GOOS="${target%/*}" GOARCH="${target#*/}" go build -trimpath -o /dev/null ./cmd/kman
done
```

### Regenerating committed docs and TypeScript types

If you edit CLI help/flags, admin API routes/schemas, SDK snippets, or change a calculation recorded in `golden/`, regenerate committed artifacts before committing (tests fail when stale):

```sh
go test ./cmd/kman -run CLIReferenceIsCurrent -update               # docs/cli.md
go test ./internal/adminapi -run OpenAPIDocumentIsCurrent -update   # docs/admin-api/openapi.json
go test ./internal/adminapi -run AdminAPIReferenceIsCurrent -update # docs/admin-api/README.md
go test ./e2e -run TheSDKDocIsCurrent -update                       # docs/sdks.md
go test ./golden -run Recorded -update                              # golden/data (see golden/README.md)
npm --prefix web run gen:api                                        # web/src/api/generated.ts
```

## Interactive demo (`kman demo`)

```sh
go run ./cmd/kman demo --print-link
```

Omit `--print-link` when running locally with a desktop browser; keep `--print-link` over SSH or WSL. It launches an isolated temporary install with synthetic traffic and deletes everything on `Ctrl+C`.

## Opt-in test suites

- **Pinned Python & Node SDK e2e tests:**

  ```sh
  e2e/testdata/sdk/install.sh
  KMAN_E2E_SDK=required go test -count=1 -run '^(TestOfficialSDKs|TestTheSDKDocSnippets)' ./e2e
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
  - Only `main` reads the wall clock (`time.Now`, `time.Since`, `time.Until`); timer-driven tests under `internal/` use deterministic seams (`testing/synctest`) rather than `time.Sleep`.
  - `internal/pricing` ([ADR 0007](docs/adr/0007-price-data-ships-with-releases.md)) and `internal/policy/geoip` ([ADR 0008](docs/adr/0008-no-network-call-unless-configured.md)) must not depend on network packages.
- **Terminology and ADRs:** Match [`GLOSSARY.md`](GLOSSARY.md) when naming domain concepts, and consult [`docs/adr/`](docs/adr) before altering module boundaries.
- **Documentation checks:** [`cmd/kman/docs_test.go`](cmd/kman/docs_test.go) verifies relative Markdown links, heading anchors, and `kman` command/flag references across docs; [`tools/releasecheck`](tools/releasecheck/reposlug_test.go) verifies that [`docs/releasing.md`](docs/releasing.md) lists every non-Go file naming the repository slug.

## Security reports

Please report vulnerabilities privately instead of opening a public issue or pull request; see [`SECURITY.md`](SECURITY.md).
