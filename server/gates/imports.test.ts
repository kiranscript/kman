import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { checkImports } from "./imports.ts";

test("the import rule catches planted violations", () => {
  assert.deepEqual(checkImports(path.join(import.meta.dirname, "testdata", "planted")), [
    "admin/admin.ts: imports detect (admin may import only store, registry, vault, events and token)",
    "adminapi/adminapi.ts: imports store (a transport may import only admin and token)",
    "alerts/alerts.ts: imports admin (alerts may import only store, events and token)",
    "dashboard/dashboard.ts: imports adminapi (nothing may import a transport)",
    "events/events.ts: imports main.ts (no module may import the composition root)",
    "extra/extra.ts: is in no module of ADR 0006",
    "gateway/forward/later.ts: imports admin (gateway may import only registry, policy, limiter, meter, vault, profiles, events and token)",
    "gateway/gateway.ts: imports admin (gateway may import only registry, policy, limiter, meter, vault, profiles, events and token)",
    "limiter/limiter.ts: imports run (no module may import the composition root)",
    "policy/policy.ts: imports adminapi (nothing may import a transport)",
    "store/loose.js: is not TypeScript, so nothing checks it",
    "token/token.ts: imports store (token is a leaf and imports no other module)",
  ]);
});

test("the server keeps the import rule", () => {
  assert.deepEqual(checkImports(path.join(import.meta.dirname, "..", "src")), []);
});
