// Local servers that tests put on the other side of kman.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { T } from "./suite.ts";

export const testdata = join(import.meta.dirname, "..", "..", "testdata");

/** A request as a local server got it. */
export interface Received {
  method: string;
  /** The path and query, as sent. */
  uri: string;
  /** Every value of each header, by its name in lower case. */
  headers: NodeJS.Dict<string[]>;
  body: string;
  /** When it arrived whole. */
  at: number;
}

export interface LocalServer {
  host: string;
  port: number;
  /** http://host:port */
  url: string;
}

/**
 * Serves handler on a free loopback port until the test ends. The handler gets
 * the request once its body is in. An error it throws fails the test.
 */
export async function serveHTTP(
  t: T,
  handler: (req: Received, res: http.ServerResponse) => void | Promise<void>,
): Promise<LocalServer> {
  const server = http.createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      try {
        for await (const chunk of req) chunks.push(chunk as Buffer);
      } catch {
        return; // kman gave the request up
      }
      const body = Buffer.concat(chunks).toString("utf8");
      try {
        await handler({ method: req.method!, uri: req.url!, headers: req.headersDistinct, body, at: Date.now() }, res);
      } catch (err) {
        t.fail(`a local server handling ${req.method} ${req.url}: ${String(err)}`);
        res.destroy();
      }
    })();
  });
  await new Promise<void>((resolve, reject) => server.on("error", reject).listen(0, "127.0.0.1", resolve));
  t.cleanup(() => {
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    return closed;
  });
  const { port } = server.address() as AddressInfo;
  return { host: "127.0.0.1", port, url: `http://127.0.0.1:${port}` };
}

/** A port on loopback where nothing listens. */
export async function closedPort(): Promise<number> {
  const server = http.createServer();
  await new Promise<void>((resolve, reject) => server.on("error", reject).listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

const givenPorts = new Set<number>();

/**
 * A free loopback port for a kman whose address must be known before it starts.
 * It is outside the range the system hands out by itself, and picked at random
 * because every test file is a process of its own.
 */
export async function freePort(): Promise<number> {
  for (let tried = 0; tried < 100; tried++) {
    const port = 22_000 + Math.floor(Math.random() * 8000);
    if (givenPorts.has(port)) continue;
    const server = http.createServer();
    const free = await new Promise<boolean>((resolve) => server.on("error", () => resolve(false)).listen(port, "127.0.0.1", () => resolve(true)));
    if (!free) continue;
    await new Promise((resolve) => server.close(resolve));
    givenPorts.add(port);
    return port;
  }
  throw new Error("found no free port");
}

interface Exchange {
  request: { method: string; path: string };
  response: {
    status: number;
    headers: Record<string, string[]>;
    /** Each is written on its own. */
    chunks: string[];
    /** Cut the connection after the last chunk, as an upstream that dies would. */
    abort?: boolean;
  };
}

/**
 * An upstream that replays testdata/transcripts/<name>.json and remembers what it
 * was sent. A request the transcript doesn't expect fails the test.
 */
export class MockUpstream {
  readonly host: string;
  readonly port: number;
  readonly exchanges: readonly Exchange[];
  /** Everything it has been sent, in order. */
  readonly requests: Received[];

  private constructor(at: LocalServer, exchanges: Exchange[], requests: Received[]) {
    this.host = at.host;
    this.port = at.port;
    this.exchanges = exchanges;
    this.requests = requests;
  }

  /** With no transcript, it expects nothing at all. */
  static async start(t: T, transcript?: string): Promise<MockUpstream> {
    const exchanges = transcript === undefined ? [] : readTranscript(transcript);
    const requests: Received[] = [];
    const at = await serveHTTP(t, async (req, res) => {
      const exchange = exchanges[requests.push(req) - 1];
      if (exchange?.request.method !== req.method || exchange.request.path !== req.uri.split("?")[0]) {
        t.fail(`the mock upstream did not expect ${req.method} ${req.uri}`);
        res.writeHead(418).end("not in the transcript");
        return;
      }
      const { status, headers, chunks, abort } = exchange.response;
      res.writeHead(status, headers);
      res.flushHeaders();
      for (const chunk of chunks) await new Promise<void>((sent) => res.write(chunk, () => sent()));
      if (abort) res.destroy();
      else res.end();
    });
    return new MockUpstream(at, exchanges, requests);
  }

  /** The one request it must have been sent. */
  get only(): Received {
    assert.equal(this.requests.length, 1, `the upstream got ${this.requests.length} requests, want 1: ${JSON.stringify(this.requests)}`);
    return this.requests[0]!;
  }
}

function readTranscript(name: string): Exchange[] {
  const file = join(testdata, "transcripts", `${name}.json`);
  const transcript = JSON.parse(readFileSync(file, "utf8")) as { exchanges: Exchange[] };
  // A misspelt field would quietly change what the upstream does.
  known(file, transcript, ["note", "profile", "exchanges"]);
  const { exchanges } = transcript;
  for (const { request, response, ...rest } of exchanges) {
    known(file, rest, ["usage"]); // usage is for the usage readers' own tests
    known(file, request, ["method", "path"]);
    known(file, response, ["status", "headers", "chunks", "abort"]);
  }
  return exchanges;
}

function known(file: string, object: object, fields: string[]): void {
  const extra = Object.keys(object).filter((field) => !fields.includes(field));
  assert.deepEqual(extra, [], `${file} has unknown fields`);
}

/** A path for a Unix socket: they are limited to about 100 bytes, which a test's home can exceed. */
export async function unixSocketPath(t: T): Promise<string> {
  return join(await t.tempDir(), "admin.sock");
}
