import { describe, expect, it } from "vitest";
import type { components } from "../api/types.ts";
import {
  buildIncidentChecklist,
  buildSightingRawRows,
  buildSightingSentences,
  groupSightings,
  whoHeardChannels,
} from "./incidentChecklist.ts";

type IncidentDetail = components["schemas"]["IncidentDetail"];
type Key = components["schemas"]["Key"];
type Credential = components["schemas"]["Credential"];
type Channel = components["schemas"]["Channel"];

const NOW = new Date("2026-12-13T18:00:00Z");

function baseIncident(partial: Partial<IncidentDetail> = {}): IncidentDetail {
  return {
    id: 1,
    key_id: "key_1",
    key_name: "prod-web",
    state: "open",
    severity: "high",
    rules: ["new_country"],
    detection_count: 1,
    opened_at: "2026-12-13T17:00:00Z",
    last_fired_at: "2026-12-13T17:30:00Z",
    detections: [],
    actions: [],
    known_source_candidates: [],
    ...partial,
  };
}

function baseKey(partial: Partial<Key> = {}): Key {
  return {
    id: "key_1",
    name: "prod-web",
    kind: "standard",
    status: "active",
    expired: false,
    expires_at: "2027-03-01T00:00:00Z",
    created_at: "2026-12-01T00:00:00Z",
    policy: {},
    policy_version: 1,
    tags: [],
    upstream: "openai",
    upstream_id: "up_1",
    credential: "openai-main",
    credential_id: "cr_1",
    ...partial,
  };
}

const baseCredential: Credential = {
  id: "cr_1",
  name: "openai-main",
  upstream: "openai",
  upstream_id: "up_1",
  created_at: "2026-12-01T00:00:00Z",
};

function stepSummary(steps: ReturnType<typeof buildIncidentChecklist>): string[] {
  return steps.map((s) => `${s.id}:${s.state}`);
}

describe("incidentChecklist", () => {
  it("starts an open standard incident at Seen it with full 6-step workflow and no CLI snippets", () => {
    const steps = buildIncidentChecklist({
      incident: baseIncident(),
      key: baseKey(),
      isCanary: false,
      credential: baseCredential,
      now: NOW,
    });
    expect(stepSummary(steps)).toEqual([
      "seen:current",
      "was-this-you:ahead",
      "contain:ahead",
      "replace:ahead",
      "leaked:ahead",
      "close:ahead",
    ]);
    expect(steps[0]?.offers).toEqual(["acknowledge"]);
    expect(steps[3]?.offers).toEqual(["rotate", "revoke"]);
    expect(steps[5]?.offers).toEqual(["resolve"]);
    for (const step of steps) {
      expect(step.summary).not.toMatch(/\bkman\s+[a-z]/i);
    }
  });

  it("uses the shorter 3-step checklist for a canary and advances when acknowledged", () => {
    const canaryInc = baseIncident({
      rules: ["canary"],
      severity: "critical",
      planted: "deploy repo .env",
    });
    const canaryKey = baseKey({ kind: "canary" });
    expect(
      stepSummary(
        buildIncidentChecklist({
          incident: canaryInc,
          key: canaryKey,
          isCanary: true,
          credential: null,
          canaryPlanted: "deploy repo .env",
          now: NOW,
        }),
      ),
    ).toEqual(["seen:current", "planted:ahead", "close:ahead"]);

    const acked = buildIncidentChecklist({
      incident: {
        ...canaryInc,
        state: "acknowledged",
        acknowledged_at: "2026-12-13T17:45:00Z",
        acknowledged_by: "operator",
      },
      key: canaryKey,
      isCanary: true,
      credential: null,
      canaryPlanted: "deploy repo .env",
      now: NOW,
    });
    expect(stepSummary(acked)).toEqual(["seen:done", "planted:current", "close:ahead"]);
    expect(acked[1]?.summary).toContain("deploy repo .env");
  });

  it("marks disabled key as contained, offers enable, and keeps leaked open after rotation resolves incident", () => {
    const stepsDisabled = buildIncidentChecklist({
      incident: baseIncident({
        state: "acknowledged",
        acknowledged_at: "2026-12-13T17:10:00Z",
        acknowledged_by: "operator",
      }),
      key: baseKey({ status: "disabled" }),
      isCanary: false,
      credential: baseCredential,
      now: NOW,
    });
    expect(stepSummary(stepsDisabled)).toEqual([
      "seen:done",
      "was-this-you:passed",
      "contain:done",
      "replace:current",
      "leaked:ahead",
      "close:ahead",
    ]);
    expect(stepsDisabled[2]?.offers).toEqual(["enable"]);

    // After rotation with grace period ending in the future -> contain is in grace!
    const graceUntil = new Date(NOW.getTime() + 3600_000).toISOString();
    const stepsGrace = buildIncidentChecklist({
      incident: baseIncident({
        state: "resolved",
        resolution: "confirmed",
        acknowledged_at: "2026-12-13T17:10:00Z",
        acknowledged_by: "operator",
        resolved_at: "2026-12-13T17:50:00Z",
        resolved_by: "operator",
        actions: [
          {
            id: 2,
            action: "key.rotate",
            actor: "operator",
            target_id: "key_1",
            target_kind: "key",
            time: "2026-12-13T17:50:00Z",
            after: { previous_valid_until: graceUntil },
          },
        ],
      }),
      key: baseKey({ status: "active" }),
      isCanary: false,
      credential: baseCredential,
      now: NOW,
    });
    expect(stepsGrace[2]?.why).toBe("grace");
    expect(stepsGrace[2]?.offers).toEqual(["disable"]);
    expect(stepsGrace[3]?.done).toBe(true);
    expect(stepsGrace[4]?.state).toBe("current");
    expect(stepsGrace[4]?.offers).toEqual(["compromise"]);
  });

  it("handles retired_secret-only and false_positive checklists accurately", () => {
    const retired = buildIncidentChecklist({
      incident: baseIncident({ rules: ["retired_secret"] }),
      key: baseKey(),
      isCanary: false,
      credential: baseCredential,
      now: NOW,
    });
    expect(retired[2]?.closed).toBe(true);
    expect(retired[2]?.why).toBe("old_secret");
    expect(retired[3]?.closed).toBe(true);

    const fp = buildIncidentChecklist({
      incident: baseIncident({
        state: "resolved",
        resolution: "false_positive",
        resolved_at: "2026-12-13T17:55:00Z",
        resolved_by: "operator",
      }),
      key: baseKey(),
      isCanary: false,
      credential: baseCredential,
      now: NOW,
    });
    expect(stepSummary(fp)).toEqual([
      "seen:skipped",
      "was-this-you:done",
      "contain:skipped",
      "replace:skipped",
      "leaked:skipped",
      "close:done",
    ]);
    for (const s of fp) {
      expect(s.offers).toEqual([]);
    }
  });

  it("groups sightings, formats plain-English sentences + raw values, and checks alert channels", () => {
    const detections: IncidentDetail["detections"] = [
      {
        id: 1,
        rule: "new_country",
        severity: "high",
        time: "2026-12-13T17:05:00Z",
        evidence: {
          country: "FR",
          asn: 64500,
          as_org: "Example Net",
          client: "curl/8",
          observed: "new country FR",
          baseline: "US (412 requests)",
        },
      },
      {
        id: 2,
        rule: "new_country",
        severity: "high",
        time: "2026-12-13T17:20:00Z",
        evidence: {
          country: "FR",
          asn: 64500,
          as_org: "Example Net",
          client: "curl/8",
          observed: "new country FR",
          baseline: "US (412 requests)",
        },
      },
      {
        id: 3,
        rule: "new_client",
        severity: "medium",
        time: "2026-12-13T17:25:00Z",
        evidence: {
          client: "python-requests/2",
          observed: "new client python-requests/2",
          detail: "the request was refused (address_not_allowed)",
        },
      },
    ];

    const grouped = groupSightings(detections);
    expect(grouped).toHaveLength(2);
    expect(grouped[0]?.rule).toBe("new_country");
    expect(grouped[0]?.times).toBe(2);
    expect(grouped[1]?.rule).toBe("new_client");

    const sentences = buildSightingSentences(grouped[0]!);
    expect(sentences.join(" ")).toContain(
      "This key was used from a country it had never been used from: FR.",
    );
    expect(sentences.join(" ")).toContain(
      "The request came from FR, AS64500 Example Net, from a program calling itself curl/8.",
    );
    expect(sentences.join(" ")).toContain("kman forwarded it.");

    const raw = buildSightingRawRows(grouped[0]!);
    expect(raw).toContainEqual(["Observed", "new country FR"]);
    expect(raw).toContainEqual(["Usual", "US (412 requests)"]);
    expect(raw).toContainEqual(["Network operator", "AS64500 Example Net"]);

    const channels: Channel[] = [
      {
        id: "ch1",
        name: "slack-ops",
        kind: "slack",
        host: "hooks.slack.com",
        min_severity: "high",
        lifecycle_alerts: true,
        created_at: "2026-12-13T16:00:00Z",
      },
    ];
    expect(whoHeardChannels(channels, "high", "2026-12-13T17:25:00Z")).toEqual({
      heard: true,
      addedSince: false,
    });
    expect(whoHeardChannels(channels, "low", "2026-12-13T17:25:00Z")).toEqual({
      heard: false,
      addedSince: false,
    });
  });
});
