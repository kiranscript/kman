import { object, oneOf, string, type Fields, type JSONSchema, type ObjectSchema, type Schema } from "../admin/schema.ts";
import type { Route } from "./route.ts";

export const prefix = "/admin/v1";
export const documentPath = "/openapi.json";

// The body of every error.
export const ErrorResponse = object("ErrorResponse", {
  error: object("Error", { code: oneOf("invalid", "not_found", "conflict", "unauthorized", "internal"), message: string }),
});

const streamed =
  "A stream of server-sent events that lasts until the client leaves. Each message's data is one Event as JSON; an event: dropped message says how many events this client has missed, " +
  'as {"missed": n}; lines that start with a colon are keep-alives.';

// The API's OpenAPI 3.1 document, made from its routes and the types of what they take and answer.
export function openAPI(routes: readonly Route[]): string {
  const components: JSONSchema = {};
  const paths: { [path: string]: JSONSchema } = {};
  const add = (path: string, method: string, operation: JSONSchema) => ((paths[prefix + path] ??= {})[method.toLowerCase()] = operation);
  const json = (description: string, schema: JSONSchema) => ({ description, content: { "application/json": { schema } } });
  const refer = (type: Schema<unknown>) => type.codec.describe(components);
  const success = (route: Route) =>
    "download" in route ? { 200: { description: "OK", content: { "application/octet-stream": { schema: { type: "string", format: "binary" } } } } }
    : "open" in route ? { 200: { description: streamed, content: { "text/event-stream": { schema: { type: "string" }, "x-message-schema": refer(route.message) } } } }
    : { [route.status ?? 200]: json(route.status === 201 ? "Created" : "OK", refer(route.response)) };
  for (const route of routes) {
    const { method, path, id, summary, params, query, body } = route;
    const parameters = [...parametersOf("path", params, components), ...parametersOf("query", query, components)];
    add(path, method, {
      operationId: id,
      summary,
      parameters: parameters.length > 0 ? parameters : undefined,
      requestBody: body && { required: true, content: { "application/json": { schema: refer(body) } } },
      responses: { ...success(route), default: json("An error", refer(ErrorResponse)) },
    });
  }
  add(documentPath, "GET", {
    operationId: "openapi",
    summary: "This document. It needs no admin token.",
    security: [],
    responses: { 200: json("OK", { type: "object" }) },
  });
  const document = {
    openapi: "3.1.0",
    info: {
      title: "kman admin API",
      version: "v1",
      // As in the document that is committed, which the Go build makes until it is gone.
      description:
        "The one way to change a running kman (ADR 0004). Every change is one store transaction, audited with its actor: the name of the admin token the request was made with. " +
        "Generated from the Go types in internal/admin; do not edit by hand.",
    },
    security: [{ adminToken: [] }],
    paths,
    components: {
      schemas: components,
      securitySchemes: { adminToken: { type: "http", scheme: "bearer", description: "An admin token (kma_...). A dashboard session cookie is never accepted here." } },
    },
  };
  return `${JSON.stringify(sorted(document), undefined, 2)}\n`;
}

const parametersOf = (place: "path" | "query", type: ObjectSchema<Fields> | undefined, components: JSONSchema): JSONSchema[] =>
  Object.entries(type?.fields ?? {}).map(([name, field]) => ({
    name,
    in: place,
    required: place === "path",
    schema: field.codec.describe(components),
    description: field.description || undefined,
  }));

// The same value with every object's members by name.
export function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([name, member]) => [name, sorted(member)]),
  );
}
