# Price data

kman's price table says what each model costs and how much it can output in one response. It sizes reservations, so it is an input to enforcement: it changes only with a release ([ADR 0007](adr/0007-price-data-ships-with-releases.md)). kman never fetches price data at runtime. A gate fails if `internal/pricing`, or `server/src/pricing` in the Node server, depends on anything that could reach the network.

## Where it lives

| File | What it is |
|---|---|
| `internal/pricing/table.json` | The table, embedded in the binary, Go's and Node's alike. One model per line. Generated; don't edit it. |
| `internal/pricing/pricegen/maxoutput.json` | The reviewed max output file. Edit this by hand. |
| `internal/pricing/pricegen/disagreements.md` | Every value the sources state differently, and every row left out. Generated. |
| `internal/pricing/NOTICE` | The licences of the datasets the table comes from. |

## How it's generated

`sh scripts/update-price-data.sh` downloads the three datasets and runs the generator in `tools/ts/pricegen`, which reads files and nothing else. It needs Node 26 and nothing installed. To run it on files you have:

```sh
node tools/ts/pricegen/main.ts generate --litellm a.json --genai b.json --modelsdev c.json
```

The Go generator in `internal/pricing/pricegen` gives the same table and stays until Go is removed. Both are tested against the results in `tools/ts/pricegen/testdata`.

It leaves the table alone, `generated_at` included, when no price changed. It refuses a dataset with no rows for kman's providers.

- **Sources:** LiteLLM's `model_prices_and_context_window.json`, genai-prices' `prices/new_data/v2/data.json`, and models.dev's `api.json`.
- **Sections:** `openai` and `anthropic` rows are the `global` section. Each other LLM preset (`gemini`, `groq`, `mistral`, `deepseek`, `xai`, `together`, `fireworks`, `cerebras`, `openrouter`) has its own, under the id its API uses. Lookup tries the preset, then global.
- **Conservative merge:** at every input size, the highest price any source states; the largest context window and max output. Where two sources put a long-context threshold in different places, the lower one wins.
- **DeepSeek is priced at peak.** models.dev holds only the off-peak price, so its DeepSeek prices are never read (its limits are), and a DeepSeek model only models.dev prices is left out.
- **Exact ids:** every id and alias a source lists is a row. A source's prefix match names no id, and is not turned into one. An alias with no limits of its own takes those of the model the source says it names.
- **Rows left out:** LiteLLM modes kman doesn't meter (images, audio, video and so on, whatever the other sources say), rows with no input price, no output price or no max output (an embedding needs neither of the last two, nor does a model billed per minute). A capped key refuses such a model, and an operator can add it with a price override.

## Service tiers and bands

- Tiers are named as the sources name them: `batch`, `flex`, `priority`, `fast`, `ultrafast`, `balanced`. A tier that states only some prices takes the rest from the same source's base prices.
- A reservation with no tier, or a tier the table doesn't know, uses the tier that would charge the most. This means a model with a `fast` tier reserves at the `fast` price unless the request names its tier, and settlement then charges the tier the upstream reports.
- A band over a threshold reprices the whole request. Reservations pick it from the estimated input, settlement from the actual input, counting every kind of input token.

## Reviewing

**The weekly pull request.** `.github/workflows/price-data.yml` regenerates the table every Monday and opens or updates a pull request on `price-data/update` when a price changed. Its body lists each changed value, each added and removed model, and each max output equal to the context window.

1. Check each changed value against the provider's page.
2. Read the new rows in the `disagreements.md` diff. The table already keeps the conservative value; a row needs action only if that value is wrong. To correct a max output, edit `maxoutput.json`. A wrong price is fixed at its source, or by leaving the change out of this release.
3. `TestTheEmbeddedTableAgreesWithTheProviderPages`, and its counterpart in `server/src/pricing/pricing.test.ts`, pin some prices read from provider pages. If they fail, confirm the new price, then update both.
4. A merged data-only change ships as a patch release.

**On every pull request** the `price-flags` CI job does the same check against the base branch and lists the results in its job summary. It fails only on a reviewed max output equal to the context window with no explanation.

**The reviewed file.** An entry records a value someone read on the provider's own page:

```json
{"openai": {"gpt-5.4": {"max_output": 128000, "checked": "2026-11-06", "source": "https://developers.openai.com/api/docs/models/gpt-5.4"}}}
```

It wins over the sources in both directions, since they overstate (a context window listed as the max output) and understate (Cerebras's free-tier limit). A provider that publishes no separate limit gets `equals_context`, saying so. Add an entry only after reading the page.

## Price overrides

Operators can price a model missing from the built-in table, or override an existing model's pricing, without waiting for a release. Manage overrides in the dashboard under **Pricing** (`/ui/pricing`) or via `/admin/v1/pricing/overrides` in the [admin API](admin-api/README.md):

```sh
# Install-wide override (microdollars per million tokens)
curl -sfS -X PUT "$KMAN_ADMIN_URL/admin/v1/pricing/overrides" \
  -H "Authorization: Bearer $KMAN_ADMIN_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"model":"new-model","input_micro":2500000,"output_micro":15000000,"max_output":128000}'

# Per-upstream override, or atomic bulk import via POST /admin/v1/pricing/overrides/import
curl -sfS -X POST "$KMAN_ADMIN_URL/admin/v1/pricing/overrides/import" \
  -H "Authorization: Bearer $KMAN_ADMIN_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"overrides":[{"model":"new-model","upstream":"eu","input_micro":3000000,"output_micro":18000000,"max_output":128000}]}'
```

- **Lookup order:** upstream-specific override, install-wide override, preset built-in entry, global built-in entry.
- **Overrides replace the whole built-in entry.** Long-context bands, service tiers, and per-call tool fees do not inherit when overridden, so price for the highest applicable case (optional cache/audio prices fall back similarly). Per-minute voice pricing cannot be expressed in overrides.
- **Bulk import format:** JSON `{"overrides": [...]}` matching `GET /admin/v1/pricing/overrides` (`input_micro`, `output_micro`, `max_output`, optional `upstream`, optional cache/audio fields). Unknown JSON fields are rejected.
- **Auditing:** every creation/replacement records `price_override.set`; deletions record `price_override.delete`. Deleting an upstream removes its upstream-scoped overrides atomically.

## Price multiplier

`price_multiplier_ppm` (`1000000` = `1.0x`, configurable per upstream in **Upstreams** or via `PATCH /admin/v1/upstreams/{ref}`) scales built-in prices and install-wide overrides for a regional markup (values `> 0` up to `100000000`, i.e., `100x`). Upstream-scoped overrides and provider-reported costs are left unscaled. Upstream preset sync preserves `price_multiplier_ppm`.

## Staleness

The embedded table records `generated_at`. Both **Pricing** (`/ui/pricing`) and `GET /admin/v1/pricing/status` report its age and warn once older than 60 days so you know to upgrade. Table age never alters enforcement behavior.
