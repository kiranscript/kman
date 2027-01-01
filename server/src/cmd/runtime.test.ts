import assert from "node:assert/strict";
import { test } from "node:test";
import { tellingVariable } from "./runtime.ts";

test("a variable that makes Node load bytecode, log requests or write files is found, whatever its case", () => {
  for (const name of ["NODE_COMPILE_CACHE", "node_compile_cache", "NODE_DEBUG", "node_debug", "NODE_DEBUG_NATIVE", "Node_V8_Coverage", "NODE_REDIRECT_WARNINGS"]) assert.equal(tellingVariable({ PATH: "x", [name]: "http" }), name);
  assert.equal(tellingVariable({ PATH: "x", NODE_COMPILE_CACHE: "", NODE_DEBUG: "", NODE_ENV: "production", NODE_EXTRA_CA_CERTS: "ca.pem", NODE_OPTIONS: "--inspect", MY_NODE_DEBUG: "1" }), undefined);
});
