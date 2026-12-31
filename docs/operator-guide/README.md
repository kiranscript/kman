# Operator guide

For the person who runs kman. New here? Start with the [quickstart](../quickstart.md).

- [Install](install.md): shell & PowerShell installers, system requirements (and unsupported musl/Alpine hosts), Homebrew, Scoop, winget, release archives, OS background services (`kman service`, including Task Scheduler on Windows), and where kman keeps its files.
- [The dashboard](dashboard.md): onboarding wizard, password auth, persistent sessions, step-up confirmation, SSH tunnels, and `kman demo`.
- [Key sources](key-sources.md): where the master key lives, and how to choose.
- [systemd](systemd.md): the `.deb` and `.rpm` packages, safe mode and fast mode (switching modes), and the no-outside-programs sandbox.
- [Docker and Compose](docker.md): the image and the Compose example.
- [TLS and reverse proxies](tls.md): getting an app on another machine to kman safely.
- [Availability, health checks and break-glass](availability.md): what apps see when kman is down, `/kman/readyz` and `kman healthcheck`, and keeping an app running through an outage.
- [Events and metrics](metrics.md): what each request records, the Prometheus metrics, and `metrics_listen`.
- [Alerts](alerts.md): Slack and signed-webhook channels, what raises an alert, retries, and what a channel that hangs does.
- [Address locks and GeoIP](geoip.md): lock a key to networks or countries, and one-click GeoIP updates.
- [Finding leaked and exposed keys](scan.md): secret-scanner configs for gitleaks, Betterleaks, and trufflehog, plus the exposure report.
- [Backup, restore, retention and updates](backup.md): dashboard & API backups, online database restore, data retention, pruning, and the opt-in update check.
- [Upgrade, rekey and old copies](upgrade.md): upgrades, going back to the Go version, the `kman.db.pre-<NNNN>` copies, online master-key rekeying.
- [Canary keys](canaries.md): plant a key that raises an alert the moment anyone uses it, and what the alert says.
- [Incidents, location rules and known sources](incidents.md): the case kman opens for a key, the rules that fire when a key turns up from a new country, ASN, network, or client, how to acknowledge, resolve, and contain it, and how to manage known sources.
- [Rotating keys and replacing a leaked credential](rotation.md): virtual key rotation with a grace period, retired secrets, and atomic credential compromise handling.

And elsewhere:

- [Keys, policy and spend](../policy.md): caps, soft budgets, allowlists, rate limits, what is charged, and the errors an app sees.
- [Using kman from your code](../sdks.md).
- [Price data](../price-data.md), [CLI reference](../cli.md), [admin API reference](../admin-api/README.md).
- [Threat model](../../THREAT-MODEL.md), [security policy](../../SECURITY.md), [verify a release](../verify.md).
