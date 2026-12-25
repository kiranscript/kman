# Project tools

The project's tools in TypeScript, which take over from the Go ones in `tools/releasecheck` and `internal/pricing/pricegen` when Go goes (#326). Until then CI runs both, and they must agree.

| Folder | What it does |
|---|---|
| `pricegen/` | Generates the price table and flags what to review ([docs/price-data.md](../../docs/price-data.md)). The weekly job runs it. |
| `releasecheck/` | Fails when a change to the workflows, the packaging or the release scripts breaks a rule of the release. |
| `reference/` | Writes the CLI and admin API reference pages. |

```sh
npm --prefix tools/ts ci --ignore-scripts
npm --prefix tools/ts run typecheck
npm --prefix tools/ts run lint
npm --prefix tools/ts test
```

The tools run on Node 26 with nothing installed. The packages are for the checks: `yaml` reads the workflows in the release checks.

## Recorded price tables

`pricegen/testdata/` has one folder a case: the files the generator reads, and in `want/` what the Go generator made of them. Both generators are tested against it. After a change that is meant to change a result, record again with the Go one:

```sh
go test ./internal/pricing/pricegen -run Recorded -update
```

`real-models` is cut from the datasets as they were on 2026-12-25; their licences are in `internal/pricing/NOTICE`.
