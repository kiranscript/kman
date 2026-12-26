// An answer that is a stream of server-sent events. It is here because every module may import this one.
import type { ServerResponse } from "node:http";
import { cutOff, http2Response } from "./http.ts";

const endWithinMs = 1000;

export type Messages = {
  opening: string;
  next: () => string; // all there is to say now, or nothing. It is not asked while its last words are on their way
  sendWithinMs?: number; // how long a client may take to read them before it is cut off
};

// Only what next said last is on its way, so a client that reads slowly costs no memory.
export class MessageStream {
  readonly #res: ServerResponse;
  readonly #messages: Messages;
  #sending = false;
  #late: NodeJS.Timeout | undefined;
  #over = false;

  constructor(res: ServerResponse, messages: Messages) {
    [this.#res, this.#messages] = [res, messages];
    res.once("close", () => {
      this.#over = true;
      clearTimeout(this.#late);
    });
    res.writeHead(200, { "Content-Type": "text/event-stream", "X-Accel-Buffering": "no", "Cache-Control": "no-store" }); // a proxy must not hold them back
    this.#send(messages.opening);
  }

  // Says what there is to say, now or once what is on its way has arrived.
  wake(): void {
    if (this.#sending || this.#over) return;
    const text = this.#messages.next();
    if (text !== "") this.#send(text);
  }

  // Ends the stream, with last words that need not wait for those before them. One whose client doesn't read them is cut off.
  end(last = ""): void {
    if (this.#over) return;
    this.#over = true;
    clearTimeout(this.#late);
    this.#late = setTimeout(() => cutOff(this.#res), this.#messages.sendWithinMs ?? endWithinMs);
    this.#res.end(last);
  }

  // Ends the stream now, whether its client reads or not.
  stop(): void {
    if (this.#sending) cutOff(this.#res);
    else this.end();
  }

  #send(text: string): void {
    const { sendWithinMs } = this.#messages;
    this.#sending = true;
    if (sendWithinMs) this.#late = setTimeout(() => cutOff(this.#res), sendWithinMs);
    this.#res.write(text, () => {
      this.#sending = false;
      if (this.#over) return;
      clearTimeout(this.#late);
      this.wake();
    });
  }
}

// Whether the client left before its answer began.
export const hasLeft = (res: ServerResponse): boolean => http2Response(res)?.stream.destroyed ?? res.destroyed;
