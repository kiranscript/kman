import type { ServerResponse } from "node:http";
import type { EventStream, StreamOptions } from "../admin/events.ts";
import { liftBodyTimeout } from "../token/http.ts";
import { hasLeft, MessageStream } from "../token/sse.ts";

const keepAliveMs = 15_000; // so that a proxy or a client doesn't take a stream with nothing to say for dead
const sendWithinMs = 15_000; // a stalled reader cannot hold a stream slot forever

// Answers with what the stream tells until the client leaves or kman stops. One that can't be opened throws, before
// anything is sent.
export function serveStream(res: ServerResponse, open: (options: StreamOptions) => EventStream): void {
  if (res.closed || hasLeft(res)) return;
  liftBodyTimeout(res.req);
  let [alive, messages] = [false, undefined as MessageStream | undefined];
  const events = open({ ready: () => messages?.wake(), ended: () => messages?.end(events.missed()) });
  if (res.closed || hasLeft(res)) {
    events.close();
    return;
  }
  const timer = setInterval(() => {
    alive = true;
    messages?.wake();
  }, keepAliveMs);
  res.once("close", () => {
    clearInterval(timer);
    events.close();
  });
  messages = new MessageStream(res, {
    opening: ": kman event stream\n\n",
    sendWithinMs,
    next: () => {
      const text = events.messages() + (alive ? ": keepalive\n\n" : "");
      alive = false;
      return text;
    },
  });
}
