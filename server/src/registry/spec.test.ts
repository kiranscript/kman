import assert from "node:assert/strict";
import { test } from "node:test";
import { presets } from "../profiles/presets.ts";
import { checkSpec, type Spec } from "./spec.ts";

const good: Spec = {
  profile: "generic", host: "api.example.com", port: 443, tls: true, serverName: "", paths: ["* /**"], injectUsage: false,
  auth: { style: "header", header: "Authorization: Bearer {key}", basicUsername: "" }, sdkEnv: "", sdkBasePath: "",
};

test("every preset is a good upstream", () => {
  for (const { spec } of presets()) checkSpec(spec);
});

test("an upstream with everything an operator can set is good", () => {
  checkSpec({ ...good, host: "2001:db8::1", serverName: "api.internal", sdkEnv: "MY_KEY", sdkBasePath: "/v1" });
  checkSpec({ ...good, tls: false, port: 1, auth: { style: "basic", header: "", basicUsername: "api" } });
  checkSpec({ ...good, profile: "openai", injectUsage: true, auth: { ...good.auth, header: "x-key: {key}" } });
});

test("the first thing wrong is said, with the field and what to do", () => {
  const auth = (change: Partial<Spec["auth"]>) => ({ auth: { ...good.auth, ...change } });
  const cases: [change: Partial<Spec>, message: string][] = [
    [{ profile: "gemini" }, 'profile "gemini": use openai, anthropic or generic'],
    [{ host: "" }, 'host "": use a host name or IP address of 1 to 253 characters'],
    [{ host: "https://api.example.com" }, 'host "https://api.example.com": use a host name or IP address, with no scheme, port or path'],
    [{ host: "fe80::1%eth0" }, 'host "fe80::1%eth0": use a host name or IP address, with no scheme, port or path'],
    [{ port: 0 }, "port 0: use 1 to 65535"],
    [{ port: 65536 }, "port 65536: use 1 to 65535"],
    [{ tls: false, serverName: "a" }, "server name: it only applies with TLS"],
    [{ serverName: "a b" }, 'server name "a b": use a host name or IP address, with no scheme, port or path'],
    [{ paths: [] }, 'path allowlist: give at least one rule, such as "POST /v1/things" ("* /**" allows everything)'],
    [{ paths: ["/v1"] }, 'path allowlist rule "/v1": use the form "METHOD /path", with the method in capitals or *'],
    [{ injectUsage: true }, "inject usage: only the openai profile streams usage this way"],
    [auth({ style: "query" }), 'auth style "query": use header or basic'],
    [auth({ basicUsername: "api" }), "basic username: it only applies to basic auth"],
    [auth({ header: "Bearer {key}" }), 'auth header "Bearer {key}": use the form "Name: value {key}"'],
    [auth({ header: "Host: {key}" }), 'auth header "Host: {key}": kman owns the Host header'],
    [auth({ header: "x-key: {key}{key}" }), 'auth header "x-key: {key}{key}": the value must hold {key} once'],
    [auth({ header: "x-key: \n{key}" }), "auth header: it holds a control character"],
    [auth({ style: "basic" }), "auth header: it only applies to header auth"],
    [auth({ style: "basic", header: "", basicUsername: "a:b" }), "basic username: it may not hold a colon or a control character"],
    [{ sdkEnv: "1KEY" }, 'SDK env "1KEY": not an environment variable name'],
    [{ sdkBasePath: "/v1/" }, 'SDK base path "/v1/": use a path such as /v1, without a trailing slash'],
  ];
  for (const [change, message] of cases) assert.throws(() => checkSpec({ ...good, ...change }), { message });
});
