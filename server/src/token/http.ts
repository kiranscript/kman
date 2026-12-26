// How the admin side reads a request's body and answers in one go. It is here because every module may import this one.
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";

// Answers a request in one go, with no body when it is a HEAD.
export function answer(req: IncomingMessage, res: ServerResponse, status: number, body: string, headers: OutgoingHttpHeaders): void {
  res.writeHead(status, { ...headers, "Content-Length": Buffer.byteLength(body) });
  res.end(req.method === "HEAD" ? undefined : body);
}

// The whole body, or undefined when it is over max bytes. The rest of such a one is read and dropped, so that the answer
// can arrive. It rejects when the request ends early.
export function readBody(req: IncomingMessage, max: number): Promise<Buffer | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= max) chunks.push(chunk);
      else {
        chunks.length = 0;
        resolve(undefined);
      }
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
    req.on("close", () => reject(new Error("the request ended early")));
  });
}
