import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";

// Answers a request in one go, with no body when it is a HEAD.
export function answer(req: IncomingMessage, res: ServerResponse, status: number, body: string, headers: OutgoingHttpHeaders): void {
  res.writeHead(status, { ...headers, "Content-Length": Buffer.byteLength(body) });
  res.end(req.method === "HEAD" ? undefined : body);
}
