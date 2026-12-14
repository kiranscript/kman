import { describe, expect, it } from "vitest";
import {
  dependentKeysForCredential,
  formatMultiplierPPM,
  formatUpstreamURL,
  hasTargetRedirectRisk,
  parseMultiplierToPPM,
  ppmToMultiplierInput,
  validateCredentialInput,
  validateUpstreamDraft,
} from "./upstreamsHelpers.ts";

describe("upstreamsHelpers", () => {
  it("formats target URLs matching Go upstream target URL rules", () => {
    expect(formatUpstreamURL(true, "api.openai.com", 443, "/v1")).toBe(
      "https://api.openai.com/v1",
    );
    expect(formatUpstreamURL(false, "127.0.0.1", 80, "")).toBe("http://127.0.0.1");
    expect(formatUpstreamURL(false, "127.0.0.1", 8080, "/v1")).toBe(
      "http://127.0.0.1:8080/v1",
    );
    expect(formatUpstreamURL(true, "::1", 443, "/api")).toBe("https://[::1]/api");
    expect(formatUpstreamURL(true, "::1", 8443, "")).toBe("https://[::1]:8443");
  });

  it("converts and formats price multipliers accurately", () => {
    expect(formatMultiplierPPM(1_000_000)).toBe("×1 (1,000,000 ppm)");
    expect(formatMultiplierPPM(1_100_000)).toBe("×1.1 (1,100,000 ppm)");
    expect(ppmToMultiplierInput(1_250_000)).toBe("1.25");
    expect(parseMultiplierToPPM("1")).toEqual({ ppm: 1_000_000 });
    expect(parseMultiplierToPPM("1.15")).toEqual({ ppm: 1_150_000 });
    expect(parseMultiplierToPPM("0").error).toMatch(/greater than 0/i);
    expect(parseMultiplierToPPM("101").error).toMatch(/100/);
  });

  it("detects URL-redirect risk when host, port, tls, server_name, or sdk_base_path change", () => {
    const base = {
      host: "api.openai.com",
      port: 443,
      tls: true,
      server_name: "",
      sdk_base_path: "/v1",
    };

    expect(
      hasTargetRedirectRisk(base, {
        host: "api.openai.com",
        port: "443",
        tls: true,
        serverName: "",
        sdkBasePath: "/v1",
      }),
    ).toBe(false);

    expect(
      hasTargetRedirectRisk(base, {
        host: "evil.example.com",
        port: "443",
        tls: true,
        serverName: "",
        sdkBasePath: "/v1",
      }),
    ).toBe(true);

    expect(
      hasTargetRedirectRisk(base, {
        host: "api.openai.com",
        port: "8443",
        tls: true,
        serverName: "",
        sdkBasePath: "/v1",
      }),
    ).toBe(true);

    expect(
      hasTargetRedirectRisk(base, {
        host: "api.openai.com",
        port: "443",
        tls: false,
        serverName: "",
        sdkBasePath: "/v1",
      }),
    ).toBe(true);
  });

  it("validates upstream settings and basic-auth credential secret rules", () => {
    const badUpstream = validateUpstreamDraft({
      name: "Bad Name",
      profile: "generic",
      host: "https://api.example.com",
      port: "70000",
      tls: false,
      serverName: "sni.example.com",
      pathsText: "",
      injectUsage: true,
      authStyle: "header",
      authHeader: "Host: {key}",
      basicUsername: "",
      sdkEnv: "123_BAD",
      sdkBasePath: "/v1/",
      multiplier: "1",
    });

    expect(badUpstream.name).toBeTruthy();
    expect(badUpstream.host).toBeTruthy();
    expect(badUpstream.port).toBeTruthy();
    expect(badUpstream.serverName).toBeTruthy();
    expect(badUpstream.pathsText).toBeTruthy();
    expect(badUpstream.authHeader).toBeTruthy();
    expect(badUpstream.sdkEnv).toBeTruthy();
    expect(badUpstream.sdkBasePath).toBeTruthy();

    expect(
      validateCredentialInput("main", "secret-only", { style: "basic" }, { requireName: true, requireSecret: true }),
    ).toEqual({
      secret: expect.stringMatching(/user:password/i),
    });

    expect(
      validateCredentialInput("main", "user:pass-0123456789", { style: "basic" }, { requireName: true, requireSecret: true }),
    ).toEqual({});
  });

  it("counts only non-revoked virtual keys as dependent on a credential", () => {
    const deps = dependentKeysForCredential(
      [
        { id: "k1", name: "active-app", credential_id: "cr_1", status: "active" },
        { id: "k2", name: "disabled-app", credential_id: "cr_1", status: "disabled" },
        { id: "k3", name: "revoked-app", credential_id: "cr_1", status: "revoked" },
        { id: "k4", name: "other-app", credential_id: "cr_2", status: "active" },
      ] as never,
      "cr_1",
    );
    expect(deps.map((k) => k.id)).toEqual(["k1", "k2"]);
  });
});
