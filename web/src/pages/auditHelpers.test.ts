import { describe, expect, it } from "vitest";
import type { components } from "../api/types.ts";
import {
  auditActionLabel,
  auditTargetDisplay,
  computeAuditDiff,
  escapeCsvCell,
  formatAuditCSV,
  formatAuditJSON,
  matchesAuditSearch,
} from "./auditHelpers.ts";

type AuditEntry = components["schemas"]["AuditEntry"];

function makeEntry(overrides: Partial<AuditEntry> = {}): AuditEntry {
  return {
    id: 1,
    time: "2026-12-13T18:00:00.000Z",
    actor: "operator",
    action: "key.create",
    target_kind: "key",
    target_id: "kmn_1",
    ...overrides,
  };
}

describe("computeAuditDiff", () => {
  it("computes sorted object field diffs while ignoring unchanged fields and updated_at", () => {
    const diffs = computeAuditDiff(
      { name: "old-name", status: "active", updated_at: "t1", same: true },
      { name: "new-name", status: "disabled", updated_at: "t2", same: true, extra: 42 },
    );

    expect(diffs).toEqual([
      { field: "extra", beforeText: undefined, afterText: "42", kind: "added" },
      { field: "name", beforeText: "old-name", afterText: "new-name", kind: "changed" },
      { field: "status", beforeText: "active", afterText: "disabled", kind: "changed" },
    ]);
  });

  it("handles primitive values and preserves hostile XSS payloads verbatim without HTML unescaping", () => {
    const diffs = computeAuditDiff(
      '<script>alert("old")</script>',
      { note: '<img src=x onerror="alert(1)"> &lt;b&gt;' },
    );

    expect(diffs).toEqual([
      {
        field: "value",
        beforeText: '<script>alert("old")</script>',
        afterText: '{"note":"<img src=x onerror=\\"alert(1)\\"> &lt;b&gt;"}',
        kind: "changed",
      },
    ]);
  });

  it("returns empty array when both before and after are absent", () => {
    expect(computeAuditDiff(undefined, undefined)).toEqual([]);
  });
});

describe("RFC 4180 CSV escaping, formula injection protection, and JSON export", () => {
  it("escapes quotes, commas, newlines, and neutralizes spreadsheet formula prefixes", () => {
    expect(escapeCsvCell('hello, "world"')).toBe('"hello, ""world"""');
    expect(escapeCsvCell("line1\nline2")).toBe('"line1\nline2"');
    expect(escapeCsvCell("=CMD|' /C calc'!A0")).toBe("'=CMD|' /C calc'!A0");
    expect(escapeCsvCell("+SUM(A1:A2)")).toBe("'+SUM(A1:A2)");
    expect(escapeCsvCell("-1+1")).toBe("'-1+1");
    expect(escapeCsvCell("@evil")).toBe("'@evil");
    expect(escapeCsvCell("\tformula")).toBe("'\tformula");
  });

  it("formats AuditEntry records into valid RFC 4180 CSV and JSON", () => {
    const entries: AuditEntry[] = [
      makeEntry({
        id: 12,
        actor: "operator",
        action: "settings.set",
        target_kind: "setting",
        target_id: "expose_client_addresses",
        client_ip: "127.0.0.1",
        before: { expose_client_addresses: false },
        after: { expose_client_addresses: true },
      }),
      makeEntry({
        id: 11,
        actor: "=attacker",
        action: "key.update",
        target_kind: "key",
        target_id: 'kmn_2,"quote"\nline',
        incident_id: 5,
        before: { note: "old\nline" },
      }),
    ];

    const csv = formatAuditCSV(entries);
    const lines = csv.split("\r\n");
    expect(lines[0]).toBe(
      "id,time,actor,action,target_kind,target_id,incident_id,client_ip,before_json,after_json",
    );
    expect(lines[1]).toBe(
      '12,2026-12-13T18:00:00.000Z,operator,settings.set,setting,expose_client_addresses,,127.0.0.1,"{""expose_client_addresses"":false}","{""expose_client_addresses"":true}"',
    );
    expect(lines[2]).toContain("'=attacker");
    expect(lines[2]).toContain('"kmn_2,""quote""\nline"');
    expect(lines[2]).toContain(',5,,"{""note"":""old\\nline""}",');

    const parsedJson = JSON.parse(formatAuditJSON(entries)) as AuditEntry[];
    expect(parsedJson).toHaveLength(2);
    expect(parsedJson[0]!.id).toBe(12);
    expect(parsedJson[1]!.actor).toBe("=attacker");
  });
});

describe("matchesAuditSearch & labels", () => {
  it("matches across actor, action, human label, target, and JSON fields", () => {
    const entry = makeEntry({
      actor: "ci-bot",
      action: "dashboard.password_change",
      target_kind: "store",
      target_id: "install",
      after: { note: "rotated quarterly" },
    });

    expect(matchesAuditSearch(entry, "")).toBe(true);
    expect(matchesAuditSearch(entry, "ci-bot")).toBe(true);
    expect(matchesAuditSearch(entry, "quarterly")).toBe(true);
    expect(matchesAuditSearch(entry, "password")).toBe(true);
    expect(matchesAuditSearch(entry, "nonexistent-term")).toBe(false);
    expect(auditActionLabel("dashboard.password_change")).toBe(
      "Changed operator password",
    );
  });

  it("maps target links safely", () => {
    expect(
      auditTargetDisplay(makeEntry({ target_kind: "incident", target_id: "42" })),
    ).toMatchObject({ to: "/incidents/42" });
    expect(
      auditTargetDisplay(
        makeEntry({
          target_kind: "key",
          target_id: "kmn_abc",
          after: { name: "prod-app" },
        }),
      ),
    ).toMatchObject({ label: "prod-app", to: "/keys/kmn_abc" });
  });
});
