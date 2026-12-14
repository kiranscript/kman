import { describe, expect, it } from "vitest";
import type { components } from "../../api/types.ts";
import {
  buildOverviewSummary,
  formatMoneyMicro,
  keyLabel,
  rulesText,
  sortIncidentsByUrgency,
} from "./overviewLogic.ts";

type Incident = components["schemas"]["Incident"];
type Key = components["schemas"]["Key"];
type Upstream = components["schemas"]["Upstream"];
type Canary = components["schemas"]["Canary"];
type Channel = components["schemas"]["Channel"];
type EventItem = components["schemas"]["Event"];
type PriceList = components["schemas"]["PriceList"];
type Exposure = components["schemas"]["Exposure"];

const NOW = new Date("2026-12-13T18:00:00Z");

function makeKey(partial: Partial<Key> & { id: string }): Key {
  return {
    created_at: "2026-12-01T00:00:00Z",
    expired: false,
    expires_at: "2027-03-01T00:00:00Z",
    kind: "standard",
    policy: { allowed_cidrs: ["10.0.0.0/8"] },
    policy_version: 1,
    status: "active",
    tags: [],
    upstream: "openai",
    upstream_id: "up_openai",
    spend: {
      today: {
        cost_micro: 0,
        estimated_micro: 0,
        period: "2026-12-13",
        requests: 0,
        reserved_micro: 0,
        unmetered_requests: 0,
        cap_micro: 5_000_000,
      },
      month: {
        cost_micro: 0,
        estimated_micro: 0,
        period: "2026-12",
        requests: 0,
        reserved_micro: 0,
        unmetered_requests: 0,
      },
    },
    ...partial,
  };
}

function makeIncident(partial: Partial<Incident> & { id: number; key_id: string }): Incident {
  return {
    detection_count: 1,
    last_fired_at: "2026-12-13T17:30:00Z",
    opened_at: "2026-12-13T17:00:00Z",
    rules: ["new_client"],
    severity: "medium",
    state: "open",
    ...partial,
  };
}

describe("overviewLogic", () => {
  it("formats microdollar amounts cleanly including sub-cent amounts", () => {
    expect(formatMoneyMicro(0)).toBe("$0.00");
    expect(formatMoneyMicro(4200)).toBe("under $0.01");
    expect(formatMoneyMicro(1234567)).toBe("$1.23");
    expect(formatMoneyMicro(1234567890)).toBe("$1,234.57");
  });

  it("formats key labels and rule summaries matching domain rules", () => {
    expect(keyLabel("prod-web", "", "k1")).toBe("prod-web");
    expect(keyLabel("", "the deploy repo .env", "k2")).toBe("the deploy repo .env");
    expect(keyLabel("", "", "k3")).toBe("k3");
    expect(keyLabel("", "a".repeat(65), "k4")).toBe(`${"a".repeat(60)}…`);
    expect(rulesText(["new_country", "new_asn", "new_client"])).toBe(
      "New country, new network operator, new client",
    );
  });

  it("sorts open incidents by severity descending, then last_fired_at descending, then id descending", () => {
    const lowNew = makeIncident({
      id: 1,
      key_id: "k1",
      severity: "low",
      last_fired_at: "2026-12-13T17:59:00Z",
    });
    const criticalOld = makeIncident({
      id: 2,
      key_id: "k2",
      severity: "critical",
      last_fired_at: "2026-12-13T15:00:00Z",
    });
    const highEarlier = makeIncident({
      id: 3,
      key_id: "k3",
      severity: "high",
      last_fired_at: "2026-12-13T16:00:00Z",
    });
    const highLater = makeIncident({
      id: 4,
      key_id: "k4",
      severity: "high",
      last_fired_at: "2026-12-13T17:00:00Z",
    });

    const sorted = sortIncidentsByUrgency([lowNew, highEarlier, criticalOld, highLater]);
    expect(sorted.map((i) => i.id)).toEqual([2, 4, 3, 1]);
  });

  it("computes Needs attention highlights, excluding keys with open incidents from atRisk list while counting total risky", () => {
    const upstreams: Upstream[] = [
      {
        id: "up_openai",
        name: "openai",
        profile: "openai",
        preset: "openai",
        host: "api.openai.com",
        port: 443,
        tls: true,
        inject_usage: true,
        path_allowlist: ["POST /v1/**"],
        price_multiplier_ppm: 1_000_000,
        auth: { style: "header" },
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-01T00:00:00Z",
      },
      {
        id: "up_generic",
        name: "github",
        profile: "generic",
        host: "api.github.com",
        port: 443,
        tls: true,
        inject_usage: false,
        path_allowlist: ["* /**"],
        price_multiplier_ppm: 1_000_000,
        auth: { style: "header" },
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-01T00:00:00Z",
      },
    ];

    const keys: Key[] = [
      // Open incident key AND at risk -> counted in totalRiskyCount, excluded from atRiskHighlights
      makeKey({ id: "k_open", name: "web", policy: {} }),
      // Uncapped & open to any address -> at risk
      makeKey({
        id: "k_worker",
        name: "worker",
        policy: {},
        spend: {
          today: {
            cost_micro: 120_000,
            estimated_micro: 0,
            period: "2026-12-13",
            requests: 2,
            reserved_micro: 0,
            unmetered_requests: 0,
          },
          month: {
            cost_micro: 120_000,
            estimated_micro: 0,
            period: "2026-12",
            requests: 2,
            reserved_micro: 0,
            unmetered_requests: 0,
          },
        },
      }),
      // Near spend cap (91%)
      makeKey({
        id: "k_batch",
        name: "batch",
        spend: {
          today: {
            cost_micro: 910_000,
            estimated_micro: 0,
            period: "2026-12-13",
            requests: 5,
            reserved_micro: 0,
            unmetered_requests: 0,
            cap_micro: 1_000_000,
          },
          month: {
            cost_micro: 910_000,
            estimated_micro: 0,
            period: "2026-12",
            requests: 5,
            reserved_micro: 0,
            unmetered_requests: 0,
          },
        },
      }),
      // Generic upstream, CIDR locked -> NOT at risk for missing spend cap
      makeKey({
        id: "k_github",
        name: "repo-bot",
        upstream: "github",
        upstream_id: "up_generic",
        spend: undefined,
      }),
    ];

    const canaries: Canary[] = [
      {
        id: "can_1",
        name: "decoy",
        planted: "deploy repo .env",
        state: "fired",
        armed_at: "2026-12-01T00:00:00Z",
        created_at: "2026-12-01T00:00:00Z",
        fires: 1,
        ignore: [],
        tags: [],
      },
      {
        id: "can_rev",
        planted: "old ci",
        state: "revoked",
        armed_at: "2026-12-01T00:00:00Z",
        created_at: "2026-12-01T00:00:00Z",
        fires: 0,
        ignore: [],
        tags: [],
      },
    ];

    const openIncidents: Incident[] = [
      makeIncident({ id: 10, key_id: "k_open", key_name: "web", severity: "high" }),
    ];

    const recentIncidents: Incident[] = [
      ...openIncidents,
      makeIncident({
        id: 1,
        key_id: "k_worker",
        key_name: "worker",
        state: "resolved",
        resolution: "confirmed",
        resolved_at: "2026-12-13T10:00:00Z",
      }),
      makeIncident({
        id: 2,
        key_id: "k_batch",
        key_name: "batch",
        state: "resolved",
        resolution: "false_positive",
        resolved_at: "2026-12-13T12:00:00Z",
      }),
    ];

    const channels: Channel[] = [];
    const exposure: Exposure = {
      keys_checked: 4,
      findings: [
        {
          key_id: "k_worker",
          name: "worker",
          rule: "open_to_every_address",
          message: "Its policy has no allowed_cidrs.",
          fix: "kman key update worker --policy '{}'",
        },
      ],
    };

    const unpricedEvents: EventItem[] = [
      {
        id: 50,
        kind: "refused",
        key_id: "k_worker",
        key_name: "worker",
        model: "gpt-unpriced-preview",
        refusal_code: "unknown_model_price",
        time: "2026-12-13T17:45:00Z",
      },
      {
        id: 49,
        kind: "refused",
        key_id: "k_batch",
        key_name: "batch",
        model: "gpt-already-priced",
        refusal_code: "unknown_model_price",
        time: "2026-12-13T17:40:00Z",
      },
    ];

    const prices: PriceList = {
      models: [
        {
          model: "gpt-already-priced",
          preset: "openai",
          mode: "chat",
          input_micro: 1000,
          output_micro: 2000,
          max_output: 4096,
          reviewed: true,
        },
      ],
      overrides: [],
      status: {
        age_days: 75,
        age_seconds: 75 * 86400,
        generated_at: "2026-09-29T00:00:00Z",
        stale: true,
        notice: "Upgrade kman to refresh built-in pricing.",
      },
    };

    const summary = buildOverviewSummary({
      openIncidents,
      recentIncidents,
      keys,
      upstreams,
      canaries,
      channels,
      exposure,
      unpricedEvents,
      prices,
      now: NOW,
    });

    expect(summary.alertsOff).toBe(true);
    expect(summary.activeKeysCount).toBe(4);
    expect(summary.activeCanariesCount).toBe(1);
    expect(summary.firedCanariesCount).toBe(1);
    expect(summary.upstreamsCount).toBe(2);
    expect(summary.spentTodayMicro).toBe(1_030_000);
    expect(summary.meteredAny).toBe(true);
    expect(summary.totalRiskyKeysCount).toBe(3);
    expect(summary.atRiskKeys.map((k) => k.key.id)).toEqual(["k_worker", "k_batch"]);
    expect(summary.atRiskKeys[0]?.reasons).toEqual(["Open to any address", "No spend cap"]);
    expect(summary.atRiskKeys[1]?.reasons).toEqual(["91% of its daily cap"]);
    expect(summary.recentlyResolved.map((i) => i.id)).toEqual([2, 1]);
    expect(summary.unpricedModels).toHaveLength(1);
    expect(summary.unpricedModels[0]?.model).toBe("gpt-unpriced-preview");
    expect(summary.unpricedModels[0]?.upstreamName).toBe("openai");
    expect(summary.priceStatus?.stale).toBe(true);
    expect(summary.calm).toBe(false);
  });
});
