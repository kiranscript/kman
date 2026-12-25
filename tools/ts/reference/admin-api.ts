// The admin API reference, docs/admin-api/README.md: a readable rendering of the OpenAPI document beside it.

// As much of a schema as the page shows.
export type Schema = {
  $ref?: string;
  allOf?: Schema[];
  type?: string;
  items?: Schema;
  enum?: unknown[];
  description?: string;
  properties?: Record<string, Schema>;
  required?: string[];
};

type Content = Record<string, { schema?: Schema; "x-message-schema"?: Schema }>;

export type Operation = {
  operationId: string;
  summary: string;
  security?: unknown[];
  parameters?: { name: string; in: string; required?: boolean; description?: string; schema: Schema }[];
  requestBody?: { content: Content };
  responses: Record<string, { content?: Content }>;
};

export type OpenAPI = {
  info: { title: string; description: string };
  paths: Record<string, Record<string, Operation>>;
  components: { schemas: Record<string, Schema> };
};

const inOrder = <T>(of: Record<string, T>): [string, T][] => Object.entries(of).sort(([a], [b]) => (a < b ? -1 : 1));

const yesNo = (yes: boolean): string => (yes ? "yes" : "no");

// A description that fits one table cell.
const cell = (text = ""): string => text.replaceAll("|", "\\|").replaceAll("\n", " ");

// A schema as a short type: a link for a named one.
function typeOf(schema: Schema | undefined): string {
  if (!schema) return "";
  if (schema.$ref !== undefined) {
    const name = schema.$ref.slice(schema.$ref.lastIndexOf("/") + 1);
    return `[${name}](#${name.toLowerCase()})`;
  }
  if (schema.allOf?.length === 1) return typeOf(schema.allOf[0]);
  if (schema.type === "array") return `list of ${typeOf(schema.items)}`;
  if (schema.enum?.length && schema.type === "string") return `one of ${schema.enum.map((value) => `\`${String(value)}\``).join(", ")}`;
  return schema.type ?? "";
}

function operationSection(path: string, method: string, op: Operation): string {
  let out = `\n### \`${method.toUpperCase()} ${path}\`\n\n${op.summary.replace(/\.$/, "")}. Operation id \`${op.operationId}\`.\n`;
  if (op.security?.length === 0) out += "\nNeeds no admin token.\n";
  if (op.parameters) {
    out += "\n| Parameter | In | Type | Required | Description |\n|---|---|---|---|---|\n";
    for (const p of op.parameters) out += `| \`${p.name}\` | ${p.in} | ${typeOf(p.schema)} | ${yesNo(p.required === true)} | ${cell(p.description)} |\n`;
  }
  if (op.requestBody) out += `\nRequest body: ${typeOf(op.requestBody.content["application/json"].schema)}.\n`;
  for (const [status, { content }] of inOrder(op.responses)) {
    if (status !== "default") out += `\nResponse ${status}${content ? `: ${bodyOf(content)}` : ""}.\n`;
  }
  return out;
}

function bodyOf(content: Content): string {
  const events = content["text/event-stream"];
  if (events) return `a stream of server-sent events (text/event-stream), each message's data one ${typeOf(events["x-message-schema"])}`;
  if (content["application/octet-stream"]) return "a file (application/octet-stream)";
  return typeOf(content["application/json"].schema);
}

function schemaSection(name: string, schema: Schema): string {
  const fields = inOrder(schema.properties ?? {});
  const heading = `\n### \`${name}\`\n\n`;
  if (fields.length === 0) return `${heading}${typeOf(schema)}\n`;
  const rows = fields.map(([field, of]) => `| \`${field}\` | ${typeOf(of)} | ${yesNo(schema.required?.includes(field) ?? false)} | ${cell(of.description)} |\n`);
  return `${heading}| Field | Type | Required | Description |\n|---|---|---|---|\n${rows.join("")}`;
}

export function adminAPIReference(doc: OpenAPI): string {
  const operations = inOrder(doc.paths).flatMap(([path, methods]) => inOrder(methods).map(([method, op]) => ({ path, method, op })));
  return `# ${doc.info.title}

Generated from the Go types by \`go test ./internal/adminapi -run AdminAPIReferenceIsCurrent -update\`; do not edit by hand. CI fails when it is stale. The same document in OpenAPI 3.1 form is [openapi.json](openapi.json), and a running kman serves it at \`/admin/v1/openapi.json\`, with no token.

${doc.info.description}

## Using it

- Every request, except the OpenAPI document, carries \`Authorization: Bearer kma_…\`, an admin token created in the dashboard (**Settings → Admin tokens**) or via \`POST /admin/v1/admin-tokens\`. A cookie is never accepted.
- Request and response bodies are JSON. A request body with a field the API does not know is refused.
- An error is \`{"error": {"code": …, "message": …}}\` with one of the codes in [Error](#error), and the HTTP status that goes with it (400 \`invalid\`, 401 \`unauthorized\`, 404 \`not_found\`, 409 \`conflict\`, 500 \`internal\`).
- Every response carries \`Cache-Control: no-store\`.
- The listener is \`127.0.0.1:8081\` by default, or a \`0600\` Unix socket.

## Operations

| Operation | Summary |
|---|---|
${operations.map(({ path, method, op }) => `| \`${method.toUpperCase()} ${path}\` | ${op.summary} |\n`).join("")}${operations.map(({ path, method, op }) => operationSection(path, method, op)).join("")}
## Schemas
${inOrder(doc.components.schemas).map(([name, schema]) => schemaSection(name, schema)).join("")}`;
}
