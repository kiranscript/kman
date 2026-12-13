# Remove both TUIs in favor of the embedded dashboard

Supersedes [ADR 0009](0009-the-tui-is-a-separate-thin-client.md) (#247).

ADR 0009 added a standalone React/Ink client in `tui/` alongside the in-binary read-only `kman tui` command, noting even then that maintaining two TUIs overlapped and carried its own hand-written API types and CI job. Once the embedded React dashboard covers 100% of operational and maintenance workflows ([ADR 0022](0022-embedded-react-dashboard-password-auth-and-persistent-sessions.md)) and operational CLI parity is dropped ([ADR 0020](0020-drop-cli-parity-keep-admin-service-and-bearer-api.md)), maintaining two terminal UIs splits engineering effort and CI time for no gain.

- **Delete both TUIs.** `kman tui` (along with its Bubbletea and Lipgloss Go dependencies and CLI help entries) and the standalone `tui/` React/Ink package (along with its required CI job) are removed completely.
- **Remote monitoring goes through the web dashboard or `/admin/v1/*`.** Operators working on remote hosts reach the dashboard over HTTPS via `dashboard.url` or an `ssh -L` port forward, or automate against the bearer-token `/admin/v1/*` Admin API.

## Considered options

- **Keep `kman tui` only as a read-only SSH view.** Rejected: it still keeps Go TUI rendering code and Bubbletea/Lipgloss dependencies in the binary, and its guidance assumed operational CLI subcommands that ADR 0020 removes.
- **Keep `tui/` only as a thin React/Ink client.** Rejected: it duplicates React UI maintenance in a separate workspace, keeps hand-written API types (`tui/src/api.ts`) that can drift from `docs/admin-api/openapi.json`, and requires an extra Node/Ink CI gate alongside the embedded `web/` dashboard.
- **Replace the TUIs with streaming CLI commands (`kman events --follow`).** Rejected: [ADR 0020](0020-drop-cli-parity-keep-admin-service-and-bearer-api.md) drops operational CLI commands in favor of the dashboard's live SSE feed and `/admin/v1/events/stream`.

## Consequences

- The project maintains a single interactive UI codebase (`web/`), removing Bubbletea/Lipgloss from `go.mod` and deleting the `tui/` CI job.
- Terminal-only environments without a browser, HTTPS `dashboard.url`, or SSH port forwarding inspect server logs or call `/admin/v1/*` directly instead of opening a TUI.
