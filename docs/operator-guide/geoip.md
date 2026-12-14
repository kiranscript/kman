# Address locks and GeoIP

A virtual key can be locked to specific IP networks (`allowed_cidrs`) or countries (`allowed_countries`) so a stolen secret fails anywhere else. Disallowed addresses receive `403 address_not_allowed` before the request body is read.

## Lock a key to networks

Network locks work with no GeoIP database: set `allowed_cidrs` in the dashboard under **Keys → Edit policy** or via `PATCH /admin/v1/keys/{id}` (see [Policy](../policy.md)). Bare IP addresses match a single host; malformed prefix bits (`10.0.0.5/8`), `0.0.0.0/0`, and IPv4-mapped IPv6 prefixes are rejected.

Behind a reverse proxy, set `trusted_proxies` in `kman.yaml` ([TLS and reverse proxies](tls.md)) so kman evaluates the client IP rather than the proxy IP.

## Lock a key to countries

Country locks and GeoIP enrichment on events/incidents read [MaxMind DB](https://maxmind.github.io/MaxMind-DB/) (`.mmdb`) files. Populate them in either of two ways:

- **One-click download & hot reload in the dashboard:** open **Maintenance → GeoIP databases** (`/ui/maintenance`, backed by `POST /ui/api/system/geoip/update`). kman downloads DB-IP Lite country and ASN databases (~10 MB, or from a custom mirror URL you specify), validates that both `.mmdb` databases open, writes them to `<data_dir>/geoip/` (or your configured paths), persists `geoip` paths to `kman.yaml` when unset, and **hot-reloads them into memory with no restart**. Only explicit operator action triggers this download ([ADR 0008](../adr/0008-no-network-call-unless-configured.md)).
- **Manual `.mmdb` files:** configure paths in `kman.yaml` and restart (or run a hot reload):

```yaml
geoip:
  country_db: /var/lib/kman/geoip/dbip-country-lite.mmdb   # country locks and event countries
  asn_db: /var/lib/kman/geoip/dbip-asn-lite.mmdb           # optional: ASN enrichment on events
```

IP geolocation data by [DB-IP.com](https://db-ip.com), licensed [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).

Once a country database is loaded, set `allowed_countries` using ISO 3166-1 alpha-2 codes (`["US", "DE"]`).

## Dashboard enrichment

Without GeoIP databases, caller countries and ASNs display as unknown across **Callers**, **Known places**, **Incidents**, and the **Live feed**, and those pages link directly to GeoIP setup. Once loaded, unknown/private IPs simply remain unmapped.

## GeoIP and the location rules

The [location rules](incidents.md#location-rules) fire `new_country` and `new_asn` from loaded GeoIP databases. **Load GeoIP before issuing keys whenever possible:** adding GeoIP after existing keys complete their learning period establishes countries/ASNs on their next request, raising initial `new_country` / `new_asn` incidents you can verify and dismiss with **This was me** (`POST /admin/v1/incidents/{id}/this-was-me`).

## Safety rules and limitations

- Setting `allowed_countries` without a loaded `country_db` is refused immediately rather than silently ignored.
- Startup refuses to boot if stored keys require country locks while `geoip.country_db` is missing or unreadable.
- Addresses unmapped by the database fail country locks (fail closed).
- When both `allowed_cidrs` and `allowed_countries` are set, requests must match both.
- GeoIP accuracy varies across VPNs, mobile carriers, and cloud egress; prefer CIDR locks whenever client egress IPs are known.
