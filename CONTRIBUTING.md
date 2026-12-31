# Contributing to kman

This guide covers local development, testing, code generation, and the checks CI runs before merge.

## Prerequisites

- **Node.js** matching the exact version pinned in [`server/package.json`](server/package.json) (`26.15.1`, official nodejs.org binary verified against [`server/node-runtime.json`](server/node-runtime.json)), because a single-file build embeds the Node binary that built it. Node 26 also runs `tools/ts/` and `e2e/ts/`; `web/` requires Node 22+.
- **A C compiler (`cc`)** on Linux and macOS to build `kman-harden.node` (safe-mode process hardening) and, on Linux, the static `/usr/bin/kman` launcher (`packaging/node/launcher.c`).
- **Go** matching [`go.mod`](go.mod) (`toolchain go1.27.5`) while the Go reference server remains in the tree for parity checks. Development tools (`staticcheck`, `govulncheck`, `benchstat`) are pinned in [`tools/go.mod`](tools/go.mod) and run via `go tool`.
- **Optional** (only needed for opt-in suites): Playwright Chromium (`npx playwright install chromium` in `web/`), Python 3 with `venv`/`pip` (Python SDK e2e), Linux unprivileged user namespaces (`scripts/record-network.sh`), root + systemd as PID 1 on a throwaway machine (`server/testing/unit/unit.check.ts`, `systemd-creds` tests), or `gpgv`/`tar`/`xz` (`server/scripts/node-runtime.ts`).

## Day-to-day testing

### Node server (`server/`)

The TypeScript server on Node.js ([ADR 0024](docs/adr/0024-the-server-moves-to-typescript-on-nodejs.md)). Build the web dashboard first (`npm --prefix web run build`) so `server/build.mjs` embeds `internal/dashboard/spadist/` as SEA assets:

```sh
npm --prefix web ci --ignore-scripts && npm --prefix web run build
npm --prefix server ci --ignore-scripts
npm --prefix server run build       # single-file executable: server/build/kman (kman.exe on Windows)
npm --prefix server run typecheck
npm --prefix server run lint        # oxlint --type-aware --deny-warnings (also bans fs.copyFile/fs.cp)
npm --prefix server test            # builds, then runs unit tests, gates, and executable tests
```

To run the built executable in safe mode (disabling V8's JIT compiler, as the packaged Linux systemd service does):

```sh
./server/build/kman --node-options=--jitless version
```

To compare the executable with the Go reference build, build both from the same commit (and never overwrite a shared binary if running suites in parallel):

```sh
go build -trimpath -o /tmp/kman-go ./cmd/kman
KMAN_GO_BIN=/tmp/kman-go npm --prefix server test
```

With `KMAN_LAST_RELEASE_BIN=<kman of the last Go release>` as well, that release must open every install this build has upgraded.

- A module is a folder in `server/src/`, named like its package in `internal/`. Commands are in `server/src/cmd/`; thread wiring and typed thread messages live in `server/src/run/` (`gateway-thread.ts`, `control-thread.ts`, `backup-thread.ts`, `messages.ts`). Tests sit beside the code they test as `*.test.ts`.
- `server/gates/` enforces the import DAG (`imports.ts`), the clock seam (`clock.ts`: only `main.ts`, `cmd/`, and `run/` read the wall clock), that every module has a test (`tested.ts`), and that `pricing` and `policy` never depend on network packages (`offline.ts`). Each gate also tests a planted tree that breaks the rule.
- Files run directly under Node, so imports end in `.ts` and only erasable TypeScript syntax is used.
- `server/scripts/node-runtime.ts` verifies `server/node-runtime.json` against Node's GPG-signed `SHASUMS256.txt.asc`, and `server/scripts/node-version.ts` proposes Node version bumps (see [Moving to a newer Node](docs/releasing.md#moving-to-a-newer-node)).

### Web dashboard (`web/`)

The embedded React 19 + TypeScript SPA lives in `web/` and builds into `internal/dashboard/spadist/` (gitignored except `.keep`; embedded into `server/build/kman` and built before packaging or running browser tests):

```sh
npm --prefix web ci --prefer-offline
npm --prefix web run gen:api        # regenerate src/api/generated.ts from docs/admin-api/openapi.json
npm --prefix web run check:api      # fail if generated.ts is stale
npm --prefix web run typecheck
npm --prefix web run test           # Vitest unit tests
npm --prefix web run build          # builds SPA into internal/dashboard/spadist/
npm --prefix web run test:e2e       # Playwright browser & CSP/security suite
npm --prefix web run test:e2e:node  # specs listed in web/e2e/node-tests.json, against server/build/kman
```

### End-to-end tests in TypeScript (`e2e/ts/`)

The TypeScript end-to-end suite drives any `kman` executable (Node or Go) from outside and requires Node 26. [`COVERAGE.md`](e2e/ts/COVERAGE.md) lists coverage status.

```sh
npm --prefix e2e/ts ci --ignore-scripts
KMAN_E2E_BIN=server/build/kman npm --prefix e2e/ts test -- --node              # Node-enabled groups from node-groups.json
KMAN_E2E_BIN=server/build/kman npm --prefix e2e/ts test -- spend gateway       # spend.test.ts and gateway.test.ts
KMAN_E2E_BIN=server/build/kman npm --prefix e2e/ts test -- canary_deadline     # 5s alert-deadline load test, runs alone
npm --prefix e2e/ts run typecheck
npm --prefix e2e/ts run lint
```

The same suite also runs against a Go build (`KMAN_E2E_BIN=/tmp/kman-go`). The `sdk` group skips until `e2e/testdata/sdk/install.sh` has run. The `version` group needs a `kman` built from the commit that is checked out. The `install_ps1` group runs on Windows, and under WSL when `KMAN_E2E_WINDOWS_BIN` names a `kman.exe`. `KMAN_E2E_UPDATE=1 npm test -- docs` rewrites the generated parts of `docs/sdks.md`. `e2e/ts/node-groups.json` controls which groups `--node` runs: `"all"` or a list of test names.

### Project tools in TypeScript (`tools/ts/`)

The price-table generator, release checks, SBOM/signing helpers, and reference-page generators, beside the Go ones they replace ([README](tools/ts/README.md)):

```sh
npm --prefix tools/ts ci --ignore-scripts
npm --prefix tools/ts run typecheck
npm --prefix tools/ts run lint
KMAN_BIN=/tmp/kman-go npm --prefix tools/ts test   # pass a built kman for the CLI reference check
```

### Go reference tests, gates, and e2e

While the Go server remains in the tree for parity comparisons, run the same test script CI uses ([`.github/scripts/test-go.sh`](.github/scripts/test-go.sh)):

```sh
bash .github/scripts/test-go.sh
```

The script runs unit packages normally and runs `./gates` and `./e2e` with `-count=1`, because `e2e` builds `./cmd/kman` in a subprocess and `gates` inspects the repository tree, which Go's test cache can miss.

Other common Go test commands:

```sh
CGO_ENABLED=1 bash .github/scripts/test-go.sh -race   # Race detector
go -C tools test -count=1 ./releasecheck              # Release checks (always pass -count=1)
go test -count=1 ./gates                              # Go architectural gates only
go test -count=1 -v -run '^TestCanaryDeadlineGate$' ./e2e  # 5s alert-deadline load test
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
./server/build/kman demo --print-link
```

(While the Go reference build remains, `go run ./cmd/kman demo --print-link` also runs the Go demo.) Omit `--print-link` when running locally with a desktop browser; keep `--print-link` over SSH or WSL. It launches an isolated temporary install with synthetic traffic and deletes everything on `Ctrl+C`.

## Opt-in test suites

- **Pinned Python & Node SDK e2e tests:**

  ```sh
  e2e/testdata/sdk/install.sh
  KMAN_E2E_SDK=required go test -count=1 -run '^(TestOfficialSDKs|TestTheSDKDocSnippets)' ./e2e
  ```

- **Network-egress check (Linux with unprivileged user namespaces):**

  ```sh
  sh scripts/record-network.sh server/build/kman
  sh scripts/record-network.sh server/build/kman --control
  ```

- **Packaged systemd unit check (throwaway Linux machine as root):** `server/testing/unit/unit.check.ts` exercises `packaging/node/kman.service` in both safe mode and fast mode, including the no-outside-programs rule. CI runs it on `amd64` and `arm64` in job `systemd-unit`.
- **`systemd-creds` vault tests:** Require root and systemd as PID 1 (`KMAN_TEST_SYSTEMD=1`); CI runs these in a privileged container.

## Architecture and repo conventions

- **Quality gates ([`server/gates/`](server/gates), [`gates/gates_test.go`](gates/gates_test.go), [`SPEC.md` §17](SPEC.md#17-testing-and-quality-gates)):**
  - `server/src/` modules follow a strict dependency graph ([ADR 0006](docs/adr/0006-module-map.md), amended by [ADR 0024](docs/adr/0024-the-server-moves-to-typescript-on-nodejs.md)), and every module directory must have tests.
  - Only `main.ts`, `cmd/`, and `run/` read the wall clock; module tests use `node:test`'s `mock.timers` rather than real sleeps.
  - `server/src/pricing/` ([ADR 0007](docs/adr/0007-price-data-ships-with-releases.md)) and `server/src/policy/` ([ADR 0008](docs/adr/0008-no-network-call-unless-configured.md)) must not depend on network modules (`server/gates/offline.ts`). The Go gates enforce the same rules on `internal/` while Go remains.
- **Release checks:** `tools/ts/releasecheck` and `tools/releasecheck` enforce the same rules until Go is removed; update both when changing workflows or packaging.
- **Terminology and ADRs:** Match [`GLOSSARY.md`](GLOSSARY.md) when naming domain concepts, and consult [`docs/adr/`](docs/adr) before altering module boundaries.
- **Documentation checks:** [`cmd/kman/docs_test.go`](cmd/kman/docs_test.go) verifies relative Markdown links, heading anchors, and `kman` command/flag references across docs; [`tools/ts/releasecheck/reposlug.test.ts`](tools/ts/releasecheck/reposlug.test.ts) and [`tools/releasecheck/reposlug_test.go`](tools/releasecheck/reposlug_test.go) verify that [`docs/releasing.md`](docs/releasing.md) lists every non-Go file naming the repository slug.

## Security reports

Please report vulnerabilities privately instead of opening a public issue or pull request; see [`SECURITY.md`](SECURITY.md).
