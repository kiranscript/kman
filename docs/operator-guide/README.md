# Operator guide

For the person who runs kman. New here? Start with the [quickstart](../quickstart.md).

- [Install](install.md): every channel and platform, macOS quarantine, the Windows SmartScreen warning, where kman keeps its files.
- [The dashboard](dashboard.md): opening it, signing in over SSH, turning it off, what it can and cannot do and the command for each action, and `kman demo`, which shows it on fake data.
- [Key sources](key-sources.md): where the master key lives, and how to choose.
- [systemd](systemd.md): the `.deb` and `.rpm` packages and the service.
- [Docker and Compose](docker.md): the image and the Compose example.
- [TLS and reverse proxies](tls.md): getting an app on another machine to kman safely.
- [Events and metrics](metrics.md): what each request records, the Prometheus metrics, and `metrics_listen`.
- [Alerts](alerts.md): Slack and signed-webhook channels, what raises an alert, retries, and what a channel that hangs does.
- [Address locks and GeoIP](geoip.md): lock a key to networks or countries, and `kman geoip update`.
- [Finding leaked and exposed keys](scan.md): `kman scan` searches files for kman keys, offline; `kman exposure` lists keys that are easy to abuse, with the fix.
- [Backup, restore, retention and updates](backup.md): `kman backup`, `kman restore`, what kman prunes by itself, `kman prune`, and the opt-in update check.
- [Upgrade, rekey and old copies](upgrade.md): upgrades, the `kman.db.pre-<NNNN>` copies, replacing the master key.
- [Canary keys](canaries.md): plant a key that raises an alert the moment anyone uses it, and what the alert says.
- [Incidents, location rules and known sources](incidents.md): the case kman opens for a key, the rules that fire when a key turns up from a new country, ASN, network or client, how to acknowledge, resolve and contain it, and how to tell kman a place is legitimate.
- [Rotating keys and replacing a leaked credential](rotation.md): `kman key rotate`, the grace period, retired secrets, `kman credential compromise`.

And elsewhere:

- [Keys, policy and spend](../policy.md): caps, allowlists, rate limits, what is charged, the errors an app sees.
- [Using kman from your code](../sdks.md).
- [What the first milestone left out](../v0.1.0-scope.md), as it stood before detection landed, and what to do meanwhile: a leaked key (`kman key rotate`), a leaked credential (`kman credential compromise`).
- [Price data](../price-data.md), [CLI reference](../cli.md), [admin API reference](../admin-api/README.md).
- [Threat model](../../THREAT-MODEL.md), [security policy](../../SECURITY.md), [verify a release](../verify.md).
