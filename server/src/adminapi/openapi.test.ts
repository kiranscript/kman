import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { documentPath, openAPI, prefix, sorted } from "./openapi.ts";
import { routes } from "./routes.ts";
import { unported } from "./unported.ts";

type Document = { paths: Record<string, Record<string, { operationId: string }>>; components: { schemas: Record<string, unknown> } };

const committed = JSON.parse(fs.readFileSync(new URL("../../../docs/admin-api/openapi.json", import.meta.url), "utf8")) as Document;
const operations = Object.entries(committed.paths).flatMap(([path, methods]) => Object.entries(methods).map(([method, { operationId }]) => ({ id: operationId, at: `${method.toUpperCase()} ${path}` })));

test("every documented operation is served, or listed as not ported, and not both", () => {
  const served = routes.map(({ id }) => id);
  assert.deepEqual([...served, ...unported, "openapi"].sort(), operations.map(({ id }) => id).sort());
  const documented = new Map(operations.map(({ id, at }) => [id, at]));
  for (const { id, method, path } of routes) assert.equal(`${method} ${prefix}${path}`, documented.get(id));
});

// The types that a part of the document refers to, and those that they refer to.
function reachable(from: unknown, found = new Set<string>()): Set<string> {
  for (const [, name] of JSON.stringify(from).matchAll(/"#\/components\/schemas\/(\w+)"/g)) {
    if (found.has(name)) continue;
    found.add(name);
    reachable(committed.components.schemas[name], found);
  }
  return found;
}

test("the generated document is the committed one, for the routes that are ported", () => {
  const paths: Document["paths"] = {};
  for (const [path, methods] of Object.entries(committed.paths)) {
    const kept = Object.entries(methods).filter(([, { operationId }]) => !unported.includes(operationId));
    if (kept.length > 0) paths[path] = Object.fromEntries(kept);
  }
  const types = reachable(paths);
  const schemas = Object.fromEntries(Object.entries(committed.components.schemas).filter(([name]) => types.has(name)));
  const want = { ...committed, paths, components: { ...committed.components, schemas } };
  assert.equal(openAPI(routes), `${JSON.stringify(sorted(want), undefined, 2)}\n`);
  assert.ok(Object.hasOwn(paths, prefix + documentPath));
});
