import { describe, expect, it } from "vitest";
import {
  parseTokenList,
  reachesOnlyOwnMachine,
  validateCanaryCreate,
  validateCanaryUpdate,
  validateKnownSourceInput,
} from "./canarySourceValidation.ts";

describe("canarySourceValidation", () => {
  it("parses comma and whitespace separated tag and ignore lists", () => {
    expect(parseTokenList("  team:sec, prod   canary-1\n")).toEqual([
      "team:sec",
      "prod",
      "canary-1",
    ]);
    expect(parseTokenList("")).toEqual([]);
  });

  it("validates canary creation fields matching admin/canaries.go", () => {
    expect(
      validateCanaryCreate({
        name: "Bad Name!",
        planted: "",
        format: "invalid",
        varName: "bad_var",
        baseURL: "ftp://example.com",
        tagsRaw: "bad tag,-bad",
        ignoreRaw: "10.0.0.0/8, not-an-ip",
      }),
    ).toMatchObject({
      name: expect.stringMatching(/1 to 63/i),
      planted: expect.stringMatching(/planted/i),
      format: expect.stringMatching(/format/i),
      var: expect.stringMatching(/capital letters/i),
      base_url: expect.stringMatching(/http or https/i),
      tags: expect.stringMatching(/tag/i),
      ignore: expect.stringMatching(/too wide/i),
    });

    expect(
      validateCanaryCreate({
        name: "deploy-trap_1",
        planted: "deploy repo .env",
        format: "env",
        varName: "OPENAI_API_KEY",
        baseURL: "https://kman.example.com/v1",
        tagsRaw: "team:sec, prod",
        ignoreRaw: "198.51.100.5, 2001:db8:1::/48",
      }),
    ).toEqual({});
  });

  it("rejects duplicate ignore networks after CIDR masking and IPv4-mapped IPv6", () => {
    expect(
      validateCanaryUpdate({
        planted: "the wiki",
        tagsRaw: "ops, ops",
        ignoreRaw: "",
      }).tags,
    ).toMatch(/twice/i);

    expect(
      validateCanaryUpdate({
        planted: "the wiki",
        tagsRaw: "",
        ignoreRaw: "192.0.2.5/24, 192.0.2.99/24",
      }).ignore,
    ).toMatch(/given twice/i);

    expect(
      validateCanaryUpdate({
        planted: "the wiki",
        tagsRaw: "",
        ignoreRaw: "::ffff:192.0.2.0/120",
      }).ignore,
    ).toMatch(/IPv4/i);
  });

  it("detects loopback proxy URLs that only reach the local machine", () => {
    expect(reachesOnlyOwnMachine("http://127.0.0.1:8080/v1")).toBe(true);
    expect(reachesOnlyOwnMachine("http://localhost:8080/v1")).toBe(true);
    expect(reachesOnlyOwnMachine("http://[::1]:8080/v1")).toBe(true);
    expect(reachesOnlyOwnMachine("https://kman.example.com/v1")).toBe(false);
    expect(reachesOnlyOwnMachine("")).toBe(false);
  });

  it("validates known sources matching admin/knownsources.go and events.IsClient", () => {
    expect(validateKnownSourceInput({ kind: "cidr", value: "10.0.0.0/8", label: "Corp" }).value).toMatch(
      /too wide/i,
    );
    expect(validateKnownSourceInput({ kind: "cidr", value: "203.0.113.0/24", label: "Office" })).toEqual(
      {},
    );
    expect(validateKnownSourceInput({ kind: "cidr", value: "2001:db8::/16", label: "V6" }).value).toMatch(
      /too wide/i,
    );
    expect(validateKnownSourceInput({ kind: "country", value: "de", label: "Berlin" }).value).toMatch(
      /ISO 3166-1/i,
    );
    expect(validateKnownSourceInput({ kind: "country", value: "DE", label: "Berlin" })).toEqual({});
    expect(validateKnownSourceInput({ kind: "asn", value: "AS0", label: "Net" }).value).toMatch(
      /AS number/i,
    );
    expect(validateKnownSourceInput({ kind: "asn", value: "AS3320", label: "DTAG" })).toEqual({});
    expect(validateKnownSourceInput({ kind: "client", value: "none", label: "Any" }).value).toMatch(
      /silence every such request/i,
    );
    expect(validateKnownSourceInput({ kind: "client", value: "curl/8.5.0", label: "Curl" }).value).toMatch(
      /major version/i,
    );
    expect(validateKnownSourceInput({ kind: "client", value: "curl/8", label: "Curl" })).toEqual({});
    expect(validateKnownSourceInput({ kind: "cidr", value: "203.0.113.1", label: "   " }).label).toMatch(
      /label/i,
    );
  });
});
