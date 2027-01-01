# Project tools

The project's tools in TypeScript, which take over from the Go ones in `tools/releasecheck` and `internal/pricing/pricegen` when Go goes (#326). Until then CI runs both, and they must agree.

| Folder | What it does |
|---|---|
| `pricegen/` | Generates the price table and flags what to review ([docs/price-data.md](../../docs/price-data.md)). The weekly job runs it. |
| `releasecheck/` | Fails when a change to the workflows, the packaging or the release scripts breaks a rule of the release. |
| `release/` | Makes the SBOMs of the Node build's release, and signs its dry run with an authority made up for the run ([docs/releasing.md](../../docs/releasing.md#the-release-of-the-node-build)). |
| `reference/` | Writes the CLI and admin API reference pages. |

```sh
npm --prefix tools/ts ci --ignore-scripts
npm --prefix tools/ts run typecheck
npm --prefix tools/ts run lint
npm --prefix tools/ts test
```

The tools run on Node 26 with nothing installed. The packages are for the checks: `yaml` reads the workflows in the release checks.

## Go checks that have no TypeScript one

These look at how Go builds kman, so they go with it:

| Check in `tools/releasecheck` | Why it stays behind |
|---|---|
| `TestCrossCompileJobBuildsAllReleaseTargets` | The job is `go build` for each target. The Node build is made on each target, by CI's `server` job. |
| In `TestTheBuildMakesTheSixStaticTargets`: the main package and `CGO_ENABLED=0` | Settings of the Go compiler. The six targets are checked. |
| In `TestTheBuildIsReproducible`: `-trimpath`, the `-ldflags` version stamp and `gomod.proxy` | Settings of the Go compiler. The archives' times and owners are checked. |
| In `TestCIWorkflowBuildsWebAndRunsPlaywright…`: no `templ` in the lint job, and the dashboard built before the Go tests | Both are about Go jobs. The browser job is checked. |
| In `TestPullRequestsTouchingReleaseConfigGetASnapshotDryRun`: `go.mod` and `go.sum` among the paths | Go's own files. |
| In `TestSetRepoMovesEveryPlaceTheRepoIsNamed`: the module paths, and that the moved copy builds | Only Go imports by the repository's name. |
| `tools/benchgate` | It judges `go test -bench` output. |

A check that names Go things the release still has, such as Dependabot's `gomod` folders or the Go tests `docs/v0.1.0-done.md` points to, is in both until those things go.

## Recorded price tables

`pricegen/testdata/` has one folder a case: the files the generator reads, and in `want/` what the Go generator made of them. Both generators are tested against it. After a change that is meant to change a result, record again with the Go one:

```sh
go test ./internal/pricing/pricegen -run Recorded -update
```

`real-models` is cut from the datasets as they were on 2026-12-25; their licences are in `internal/pricing/NOTICE`.
