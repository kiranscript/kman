# Reality check

## 2026-12-20 · idea · GO
- Goal: a self-hosted proxy that shows where each OpenAI/Anthropic key is used and lets the owner kill a leaked one in one click; the owner is the daily user.
- Smallest shippable: the signed `kman` binary with the dashboard (already public as v0.4.0).
- Kill criterion: the owner stops routing their own apps through kman for two consecutive weeks, or v0.5.0 still has 0 stars and under 100 release downloads by the time box.
- Time box: 2027-01-31.
- Evidence:
  - Shipped: `gh release list` shows v0.4.0 (2026-12-16); 52 asset downloads; 0 stars; 137 commits since 2026-11-02.
  - Restarts: sibling folders `hardcap` (init 2026-09-27), `keman` (last commit 2026-11-28) and `mini-kman` chased the same goal; kman replaced them and is the only one with releases.
  - Known answer: LiteLLM proxy and Portkey already issue virtual keys with budgets; what is new here is per-key country/ASN/client tracking, new-location incidents and canary keys (README.md).
  - Resources: nothing missing; the kill experiment is the owner's own use plus `gh release view` counts.
- Next: implement #285 items 1, 2 and 5 (health endpoint, break-glass docs, README availability note); leave active/passive and control-plane mode until someone besides the owner runs kman.
