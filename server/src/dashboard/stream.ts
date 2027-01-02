// The dashboard's stream (/ui/api/stream), of server-sent events. It tells an open page that something changed, so that it
// reads again, and that its session ended, so that it asks for the password at once. A page that asks for them also gets
// the requests that kman sees, as they happen. Following it is no use of a session, or a page left open would never be
// signed out.
import type { ServerResponse } from "node:http";
import { peekSession, SessionEnded, type SignedIn } from "../admin/browser-auth.ts";
import { AdminError } from "../admin/errors.ts";
import type { EventStream } from "../admin/events.ts";
import type { Admin } from "../admin/service.ts";
import { liftBodyTimeout } from "../token/http.ts";
import type { Logger } from "../token/log.ts";
import { hasLeft, MessageStream } from "../token/sse.ts";

const perSession = 4;
const inAll = 64;
const keepAliveMs = 15_000;
const sendWithinMs = 15_000;

// How a browser is known: by its cookies, at an address.
export type Browser = { cookies: readonly string[]; clientIP: string };

export class Streams {
  readonly #open = new Map<MessageStream, string>(); // with the id of its session
  #stopped = false;

  serve(res: ServerResponse, admin: Admin, log: Logger, browser: Browser, query: URLSearchParams): void {
    const signedIn = peekSession(admin, browser.cookies, browser.clientIP);
    if (res.closed || hasLeft(res)) return;
    const { session } = signedIn;
    const ofSession = [...this.#open.values()].filter((id) => id === session.id).length;
    if (this.#stopped || ofSession >= perSession || this.#open.size >= inAll) throw new AdminError("rate_limited", "too many active streams");
    liftBodyTimeout(res.req);
    const [stream, leave] = follow(res, admin, log, browser, signedIn, eventsAsked(query));
    if (res.closed || hasLeft(res)) {
      leave();
      return;
    }
    this.#open.set(stream, session.id);
    res.once("close", () => {
      leave();
      this.#open.delete(stream);
    });
  }

  // Ends them all, and takes no more: an open one would hold up a listener that closes.
  stop(): void {
    this.#stopped = true;
    for (const stream of this.#open.keys()) stream.stop();
  }
}

type Asked = { key: string; kind: string; code: string };

// Which requests a page asks for, if any. A filter alone asks for them too.
function eventsAsked(query: URLSearchParams): Asked | undefined {
  const [key, kind, code] = [query.get("key_id") || query.get("key") || "", query.get("kind") ?? "", query.get("code") ?? ""];
  const feed = ["feed", "events"].some((name) => ["1", "true"].includes(query.get(name) ?? ""));
  return feed || key !== "" || kind !== "" || code !== "" ? { key, kind, code } : undefined;
}

// Sends what happens to a stream's page. Returns the stream, and what stops that.
function follow(res: ServerResponse, admin: Admin, log: Logger, { cookies, clientIP }: Browser, { session: { id }, caller }: SignedIn, asked: Asked | undefined): [MessageStream, () => void] {
  const events: EventStream | undefined = asked && admin.watchedStreams.open(admin, caller, asked, { ready: () => stream.wake(), ended: () => stream.end(events!.missed()) });
  let [changed, alive] = [false, false];
  // Any number of changes while a message is on its way are told as one.
  const next = () => {
    const text = (changed ? "event: invalidate\ndata: {}\n\n" : "") + (events?.messages("event: request\n") ?? "") + (alive ? ": keepalive\n\n" : "");
    [changed, alive] = [false, false];
    return text;
  };
  const stream = new MessageStream(res, { opening: ": kman stream\n\n", next, sendWithinMs });
  let reason = "revoked";
  const over = () => stream.end(`event: session_ended\ndata: {"reason":"${reason}"}\n\n`);
  const change = () => {
    changed = true;
    stream.wake();
  };
  const unwatch = [admin.options.store.watch(change), admin.sessionEnds.watch(id, over)];
  const look = () => {
    reason = "expired"; // which the look itself tells whoever watches
    try {
      if (peekSession(admin, cookies, clientIP).session.id !== id) return over();
      alive = true;
      stream.wake();
    } catch (err) {
      if (err instanceof SessionEnded) return over();
      log.error("ui api stream peek failed", { err: err as Error });
      stream.end();
    } finally {
      reason = "revoked";
    }
  };
  const timer = setInterval(look, keepAliveMs);
  return [
    stream,
    () => {
      clearInterval(timer);
      for (const stop of unwatch) stop();
      events?.close();
    },
  ];
}
