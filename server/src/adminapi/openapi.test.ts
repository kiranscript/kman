import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { documentPath, openAPI, prefix } from "./openapi.ts";
import { routes } from "./routes.ts";
import { endpointList } from "./spec.ts";
import { apiSchemas } from "./types.ts";

type Document = { paths: Record<string, Record<string, { operationId: string }>>; components: { schemas: Record<string, unknown> } };

const committedRaw = fs.readFileSync(new URL("../../../docs/admin-api/openapi.json", import.meta.url), "utf8").replaceAll("\r\n", "\n");
const committed = JSON.parse(committedRaw) as Document;
const operations = Object.entries(committed.paths).flatMap(([path, methods]) => Object.entries(methods).map(([method, { operationId }]) => ({ id: operationId, at: `${method.toUpperCase()} ${path}` })));

test("every documented operation is served and matches the shared spec", () => {
  const served = routes.map(({ id }) => id);
  const specified = endpointList.map(({ id }) => id);
  assert.deepEqual([...served, "openapi"].sort(), operations.map(({ id }) => id).sort());
  assert.deepEqual([...specified].sort(), [...served].sort());
  const documented = new Map(operations.map(({ id, at }) => [id, at]));
  for (const { id, method, path } of routes) assert.equal(`${method} ${prefix}${path}`, documented.get(id));
  for (const { id, method, path } of endpointList) assert.equal(`${method} ${prefix}${path}`, documented.get(id));
  assert.ok(Object.hasOwn(committed.paths, prefix + documentPath));
});

test("every documented schema is exported by the shared types", () => {
  assert.deepEqual(Object.keys(apiSchemas).sort(), Object.keys(committed.components.schemas).sort());
  for (const [name, schema] of Object.entries(apiSchemas)) assert.equal(schema.name, name);
});

test("the generated document is identical to docs/admin-api/openapi.json", () => {
  assert.equal(openAPI(routes), committedRaw);
  assert.equal(openAPI(endpointList), committedRaw);
});
