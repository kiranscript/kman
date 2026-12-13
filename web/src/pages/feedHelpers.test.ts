import { describe, expect, it } from "vitest";
import type { components } from "../api/types.ts";
import {
  buildFeedStreamURL,
  createInitialFeedState,
  evaluateEventMark,
  feedReducer,
  inNetwork,
  isFeedEngaged,
  refusalDescription,
} from "./feedHelpers.ts";

type ApiEvent = components["schemas"]["Event"];
type Incident = components["schemas"]["Incident"];
type IncidentDetail = components["schemas"]["IncidentDetail"];

function makeEvent(overrides: Partial<ApiEvent> = {}): ApiEvent {
  return {
    time: "2026-12-13T18:00:00.000Z",
    kind: "forwarded",
    key_id: "kmn_1",
    key_name: "prod-app",
    client: "openai-python/3",
    country: "US",
    asn: 64500,
    asn_label: "Example AS",
    operation: "POST /v1/chat/completions",
    model: "gpt-4o",
    status: 200,
    ...overrides,
  };
}

describe("buildFeedStreamURL", () => {
  it("always includes feed=1 and appends active filters", () => {
    expect(buildFeedStreamURL({})).toBe("/ui/api/stream?feed=1");
    expect(
      buildFeedStreamURL({ keyId: "kmn_abc", kind: "refused", code: "key_disabled" }),
    ).toBe("/ui/api/stream?feed=1&key_id=kmn_abc&kind=refused&code=key_disabled");
  });
});

describe("inNetwork", () => {
  it("matches IPv4, IPv6, and IPv4-mapped IPv6 CIDRs accurately", () => {
    expect(inNetwork("198.51.100.42", "198.51.100.0/24")).toBe(true);
    expect(inNetwork("198.51.101.42", "198.51.100.0/24")).toBe(false);
    expect(inNetwork("2001:db8:abcd::42", "2001:db8:abcd::/64")).toBe(true);
    expect(inNetwork("2001:db8:abce::42", "2001:db8:abcd::/64")).toBe(false);
    expect(inNetwork("::ffff:198.51.100.42", "198.51.100.0/24")).toBe(true);
    expect(inNetwork("198.51.100.42%eth0", "198.51.100.0/24")).toBe(true);
    expect(inNetwork("", "198.51.100.0/24")).toBe(false);
    expect(inNetwork("198.51.100.42", "")).toBe(false);
    expect(inNetwork("not-an-ip", "198.51.100.0/24")).toBe(false);
  });
});

describe("feedReducer pause/resume, auto-pause engagement, deduplication, and ADR 0010", () => {
  it("buffers live events while manually paused and flushes newest-first on resume", () => {
    let state = createInitialFeedState({ maxRows: 5 });
    const stored = makeEvent({ id: 10, model: "stored-1", time: "2026-12-13T18:00:00.000Z" });
    state = feedReducer(state, { type: "seed_stored", events: [stored], nextBefore: 10, more: true });
    expect(state.rows.map((r) => r.event.model)).toEqual(["stored-1"]);

    state = feedReducer(state, { type: "set_manual_paused", paused: true });
    expect(state.manualPaused).toBe(true);

    const live1 = makeEvent({ model: "live-1", time: "2026-12-13T18:00:01.000Z" });
    const live2 = makeEvent({ model: "live-2", time: "2026-12-13T18:00:02.000Z" });
    state = feedReducer(state, { type: "receive_live", event: live1 });
    state = feedReducer(state, { type: "receive_live", event: live2 });

    // Visible rows must not move while paused.
    expect(state.rows.map((r) => r.event.model)).toEqual(["stored-1"]);
    expect(state.buffered.map((r) => r.event.model)).toEqual(["live-2", "live-1"]);

    state = feedReducer(state, { type: "set_manual_paused", paused: false });
    expect(state.manualPaused).toBe(false);
    expect(state.buffered).toHaveLength(0);
    expect(state.rows.map((r) => r.event.model)).toEqual(["live-2", "live-1", "stored-1"]);
  });

  it("holds incoming rows while hovered or row is selected and flushes once disengaged", () => {
    let state = createInitialFeedState({ maxRows: 5 });
    state = feedReducer(state, {
      type: "seed_stored",
      events: [makeEvent({ id: 1, model: "initial" })],
      more: false,
    });
    const initialRowKey = state.rows[0]!.rowKey;

    // Hovering engages auto-pause.
    state = feedReducer(state, { type: "set_hovered", hovered: true });
    expect(isFeedEngaged(state)).toBe(true);

    state = feedReducer(state, {
      type: "receive_live",
      event: makeEvent({ model: "during-hover", time: "2026-12-13T18:00:05.000Z" }),
    });
    expect(state.rows.map((r) => r.event.model)).toEqual(["initial"]);
    expect(state.buffered.map((r) => r.event.model)).toEqual(["during-hover"]);

    // Leaving hover while row is still selected must KEEP buffering.
    state = feedReducer(state, { type: "select_row", rowKey: initialRowKey });
    state = feedReducer(state, { type: "set_hovered", hovered: false });
    expect(isFeedEngaged(state)).toBe(true);
    expect(state.rows.map((r) => r.event.model)).toEqual(["initial"]);
    expect(state.buffered).toHaveLength(1);

    // Deselecting row when not hovered and not scrolled flushes buffered events automatically.
    state = feedReducer(state, { type: "select_row", rowKey: null });
    expect(isFeedEngaged(state)).toBe(false);
    expect(state.buffered).toHaveLength(0);
    expect(state.rows.map((r) => r.event.model)).toEqual(["during-hover", "initial"]);
  });

  it("deduplicates catch-up live events matching initial stored rows only once per stored copy", () => {
    let state = createInitialFeedState({ maxRows: 10 });
    const ev = makeEvent({ id: 42, model: "gpt-4o", time: "2026-12-13T18:00:00.123Z" });
    state = feedReducer(state, { type: "seed_stored", events: [ev], more: false });

    // First matching live copy (without id) from catch-up window is deduplicated.
    state = feedReducer(state, {
      type: "receive_live",
      event: makeEvent({ id: undefined, model: "gpt-4o", time: "2026-12-13T18:00:00.123Z" }),
    });
    expect(state.rows).toHaveLength(1);

    // A second identical live request is NOT a duplicate and appears.
    state = feedReducer(state, {
      type: "receive_live",
      event: makeEvent({ id: undefined, model: "gpt-4o", time: "2026-12-13T18:00:00.123Z" }),
    });
    expect(state.rows).toHaveLength(2);
  });

  it("strips client addresses from visible and buffered rows when expose_client_addresses turns off", () => {
    let state = createInitialFeedState({ maxRows: 10 });
    state = feedReducer(state, {
      type: "seed_stored",
      events: [makeEvent({ id: 1, client_address: "203.0.113.10" })],
      more: false,
    });
    state = feedReducer(state, { type: "set_manual_paused", paused: true });
    state = feedReducer(state, {
      type: "receive_live",
      event: makeEvent({ model: "live", client_address: "203.0.113.11" }),
    });

    state = feedReducer(state, { type: "hide_client_addresses" });
    expect(state.rows[0]!.event.client_address).toBeUndefined();
    expect(state.rows[0]!.event.client_address_withheld).toBe(true);
    expect(state.buffered[0]!.event.client_address).toBeUndefined();
    expect(state.buffered[0]!.event.client_address_withheld).toBe(true);
  });

  it("trims visible and buffered rows to maxRows and marks trimmed", () => {
    let state = createInitialFeedState({ maxRows: 2 });
    state = feedReducer(state, {
      type: "seed_stored",
      events: [makeEvent({ id: 2, model: "m2" }), makeEvent({ id: 1, model: "m1" })],
      more: false,
    });
    state = feedReducer(state, {
      type: "receive_live",
      event: makeEvent({ model: "m3", time: "2026-12-13T18:00:03.000Z" }),
    });
    expect(state.rows.map((r) => r.event.model)).toEqual(["m3", "m2"]);
    expect(state.trimmed).toBe(true);
  });
});

describe("evaluateEventMark & refusalDescription", () => {
  it("badges canary hits with and without open incidents", () => {
    const canaryIds = new Set(["kmn_canary"]);
    const openIncidentsByKey = new Map<string, Incident>();
    const incidentDetailsById = new Map<number, IncidentDetail>();

    const ev = makeEvent({ key_id: "kmn_canary", planted: ".env.production", kind: "refused", refusal_code: "key_disabled" });
    const markWithoutInc = evaluateEventMark(ev, {
      canaryIds,
      openIncidentsByKey,
      incidentDetailsById,
    });
    expect(markWithoutInc).toMatchObject({
      kind: "canary",
      tone: "danger",
      label: "Canary hit",
      to: "/canaries",
    });

    const inc: Incident = {
      id: 7,
      key_id: "kmn_canary",
      opened_at: "2026-12-13T18:00:00.000Z",
      last_fired_at: "2026-12-13T18:00:00.000Z",
      detection_count: 1,
      rules: ["canary"],
      severity: "critical",
      state: "open",
    };
    openIncidentsByKey.set("kmn_canary", inc);

    const markWithInc = evaluateEventMark(ev, {
      canaryIds,
      openIncidentsByKey,
      incidentDetailsById,
    });
    expect(markWithInc).toMatchObject({
      kind: "canary",
      tone: "danger",
      incidentId: 7,
      to: "/incidents/7",
    });
  });

  it("badges open-incident matching events only at or after opened_at", () => {
    const inc: Incident = {
      id: 12,
      key_id: "kmn_app",
      opened_at: "2026-12-13T18:00:00.000Z",
      last_fired_at: "2026-12-13T18:00:05.000Z",
      detection_count: 1,
      rules: ["new_country", "new_network"],
      severity: "high",
      state: "open",
    };
    const detail: IncidentDetail = {
      ...inc,
      actions: [],
      known_source_candidates: [],
      detections: [
        {
          id: 1,
          rule: "new_country",
          severity: "high",
          time: "2026-12-13T18:00:00.000Z",
          evidence: { country: "RU" },
        },
        {
          id: 2,
          rule: "new_network",
          severity: "medium",
          time: "2026-12-13T18:00:05.000Z",
          evidence: { network: "198.51.100.0/24" },
        },
      ],
    };

    const ctx = {
      canaryIds: new Set<string>(),
      openIncidentsByKey: new Map([[inc.key_id, inc]]),
      incidentDetailsById: new Map([[inc.id, detail]]),
    };

    // Before opened_at -> not matched as incident.
    expect(
      evaluateEventMark(
        makeEvent({ key_id: "kmn_app", country: "RU", time: "2026-12-13T17:59:59.000Z" }),
        ctx,
      ),
    ).toBeNull();

    // Matching new_country at/after opened_at -> linked to /incidents/12.
    expect(
      evaluateEventMark(
        makeEvent({ key_id: "kmn_app", country: "RU", time: "2026-12-13T18:00:02.000Z" }),
        ctx,
      ),
    ).toMatchObject({
      kind: "incident",
      tone: "danger",
      incidentId: 12,
      to: "/incidents/12",
    });

    // Matching new_network when client_address is present.
    expect(
      evaluateEventMark(
        makeEvent({
          key_id: "kmn_app",
          country: "US",
          client_address: "198.51.100.55",
          time: "2026-12-13T18:00:06.000Z",
        }),
        ctx,
      ),
    ).toMatchObject({
      kind: "incident",
      incidentId: 12,
      to: "/incidents/12",
    });
  });

  it("badges refused requests with refusal code descriptions", () => {
    const mark = evaluateEventMark(
      makeEvent({ kind: "refused", status: 403, refusal_code: "key_disabled" }),
      {
        canaryIds: new Set(),
        openIncidentsByKey: new Map(),
        incidentDetailsById: new Map(),
      },
    );
    expect(mark).toMatchObject({
      kind: "refused",
      tone: "warn",
      code: "key_disabled",
    });
    expect(refusalDescription("key_disabled")).toBe("The key is disabled");
    expect(refusalDescription("custom_code")).toBe("custom_code");
  });
});
