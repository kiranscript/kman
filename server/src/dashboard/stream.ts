// The dashboard's stream (/ui/api/stream), of server-sent events. It tells an open page that something changed, so that it
// reads again, and that its session ended, so that it asks for the password at once. Following it is no use of a session,
// or a page left open would never be signed out.
import type { ServerResponse } from "node:http";
import { peekSession, SessionEnded, type SignedIn } from "../admin/browser-auth.ts";
import { AdminError } from "../admin/errors.ts";
import type { Admin } from "../admin/service.ts";
import { cutOff } from "../token/http.ts";
import type { Logger } from "../token/log.ts";

const perSession = 4;
const inAll = 64;
const keepAliveMs = 15_000;
const sendWithinMs = 15_000;

// How a browser is known: by its cookies, at an address.
export type Browser = { cookies: readonly string[]; clientIP: string };

export class Streams {
  readonly #open = new Map<Stream, string>(); // with the id of its session
  #stopped = false;

  serve(res: ServerResponse, admin: Admin, log: Logger, browser: Browser): void {
    const { session } = peekSession(admin, browser.cookies, browser.clientIP);
    const ofSession = [...this.#open.values()].filter((id) => id === session.id).length;
    if (this.#stopped || ofSession >= perSession || this.#open.size >= inAll) throw new AdminError("rate_limited", "too many active streams");
    const stream = new Stream(res);
    this.#open.set(stream, session.id);
    const unwatch = follow(stream, admin, log, browser, session);
    res.once("close", () => {
      unwatch();
      stream.close();
      this.#open.delete(stream);
    });
  }

  // Ends them all, and takes no more: an open one would hold up a listener that closes.
  stop(): void {
    this.#stopped = true;
    for (const stream of this.#open.keys()) stream.stop();
  }
}

// Sends what happens to a stream's page. Returns what stops that.
function follow(stream: Stream, admin: Admin, log: Logger, { cookies, clientIP }: Browser, { id }: SignedIn["session"]): () => void {
  // #312 adds the events of requests here, for a page that asks for them with ?feed=1.
  let reason = "revoked";
  const over = () => stream.end(`event: session_ended\ndata: {"reason":"${reason}"}\n\n`);
  const unwatch = [admin.options.store.watch(() => stream.changed()), admin.sessionEnds.watch(id, over)];
  const look = () => {
    reason = "expired"; // which the look itself tells whoever watches
    try {
      if (peekSession(admin, cookies, clientIP).session.id === id) stream.send(": keepalive\n\n");
      else over();
    } catch (err) {
      if (err instanceof SessionEnded) return over();
      log.error("ui api stream peek failed", { err: err as Error });
      stream.end();
    } finally {
      reason = "revoked";
    }
  };
  const timer = setInterval(look, keepAliveMs);
  return () => {
    clearInterval(timer);
    for (const stop of unwatch) stop();
  };
}

// One response. Only one message at a time is on its way, so a browser that reads slowly costs no memory, and one that
// has stopped reading is cut off.
class Stream {
  readonly #res: ServerResponse;
  #late: NodeJS.Timeout | undefined; // while a message is on its way
  #changed = false; // since the message on its way
  #over = false;

  constructor(res: ServerResponse) {
    this.#res = res;
    res.writeHead(200, { "Content-Type": "text/event-stream", "X-Accel-Buffering": "no" });
    this.send(": kman stream\n\n");
  }

  // Tells the page to read again. Any number of changes while a message is on its way are told as one.
  changed(): void {
    if (this.#late) this.#changed = true;
    else this.send("event: invalidate\ndata: {}\n\n");
  }

  // Sends a message, unless one is on its way, which says as much as a keepalive.
  send(message: string): void {
    if (this.#late || this.#over) return;
    this.#start();
    this.#res.write(message, () => {
      this.#stop();
      if (!this.#changed) return;
      this.#changed = false;
      this.changed();
    });
  }

  // Ends the response, with a last message that need not wait for the one before it.
  end(last?: string): void {
    if (this.#over) return;
    this.#over = true;
    this.#stop();
    this.#start();
    this.#res.end(last);
  }

  // Ends the response now, whether its browser reads or not.
  stop(): void {
    if (this.#late) cutOff(this.#res);
    else this.end();
  }

  close(): void {
    this.#over = true;
    this.#stop();
  }

  #start(): void {
    this.#late = setTimeout(() => cutOff(this.#res), sendWithinMs);
  }

  #stop(): void {
    clearTimeout(this.#late);
    this.#late = undefined;
  }
}
