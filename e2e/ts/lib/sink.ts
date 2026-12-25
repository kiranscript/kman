// A local alert receiver, for a channel to post to.
import { serveHTTP, type Received } from "./servers.ts";
import type { T } from "./suite.ts";
import { eventually } from "./wait.ts";

export class Sink {
  /** What it answers. At "hang" it never does. */
  status: number | "hang";
  readonly received: Received[] = [];
  url = "";

  private constructor(status: number | "hang") {
    this.status = status;
  }

  static async start(t: T, status: number | "hang"): Promise<Sink> {
    const sink = new Sink(status);
    const at = await serveHTTP(t, (req, res) => {
      sink.received.push(req);
      if (sink.status !== "hang") res.writeHead(sink.status).end();
    });
    sink.url = at.url;
    return sink;
  }

  /** How many of the requests it got have every part in their body. */
  count(...parts: string[]): number {
    return this.received.filter(({ body }) => parts.every((part) => body.includes(part))).length;
  }

  /** Waits for a request whose body holds every part, and returns it. */
  waitFor(...parts: string[]): Promise<Received> {
    return eventually(
      () => this.received.find(({ body }) => parts.every((part) => body.includes(part))),
      () => `no alert with ${JSON.stringify(parts)} arrived; got ${this.received.length}:\n${this.received.map((r) => r.body).join("\n")}`,
      { timeout: 30_000, every: 25 },
    );
  }
}
