import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { errorBody, statusOf, type Code } from "./errors.ts";

test("every code has the status, type and message that Go gives it", () => {
  const source = fs.readFileSync(path.join(import.meta.dirname, "../../../internal/gateway/errors.go"), "utf8");
  const statuses: Record<string, number> = { Unauthorized: 401, Forbidden: 403, RequestEntityTooLarge: 413, TooManyRequests: 429, BadGateway: 502, ServiceUnavailable: 503 };
  const codes = new Map(Array.from(source.matchAll(/^\t(code\w+) +code = "(\w+)"/gm), ([, name, code]) => [name, code]));
  const kinds = new Map(Array.from(source.matchAll(/^\t(kind\w+) += "(\w+)"/gm), ([, name, kind]) => [name, kind]));
  const meanings = [...source.matchAll(/^\t(code\w+): +\{http\.Status(\w+), (kind\w+), "(.*)"\},$/gm)];
  assert.deepEqual([codes.size, meanings.length], [14, 14]);
  for (const [, name, status, kind, message] of meanings) {
    const code = codes.get(name) as Code;
    assert.equal(statusOf(code), statuses[status], code);
    assert.equal(errorBody(code).toString(), `{"error":{"message":"${message}","type":"${kinds.get(kind)}","param":null,"code":"${code}"}}\n`);
  }
});

test("a message is written as it reads, whatever is in it", () => {
  assert.equal(errorBody("rate_limited", "wait <a> & é").toString(), '{"error":{"message":"wait <a> & é","type":"rate_limit_error","param":null,"code":"rate_limited"}}\n');
});
