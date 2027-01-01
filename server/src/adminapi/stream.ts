import type { ServerResponse } from "node:http";
import type { EventStream, StreamOptions } from "../admin/events.ts";
import { hasLeft, MessageStream } from "../token/sse.ts";

const keepAliveMs = 15_000; // so that a proxy or a client doesn't take a stream with nothing to say for dead

// Answers with what the stream tells until the client leaves or kman stops. One that can't be opened throws, before
// anything is sent.
export function serveStream(res: ServerResponse, open: (options: StreamOptions) => EventStream): void {
  if (hasLeft(res)) return;
  let [alive, messages] = [false, undefined as MessageStream | undefined];
  const events = open({ ready: () => messages?.wake(), ended: () => messages?.end(events.missed()) });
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
    next: () => {
      const text = events.messages() + (alive ? ": keepalive\n\n" : "");
      alive = false;
      return text;
    },
  });
}
