// Reads a request's body into memory, because a later stage must read the model from it before anything is forwarded.
import type http from "node:http";
import { errorText } from "../token/text.ts";
import type { Refusal } from "./errors.ts";

// The bounds on it. Without them a key's holder could keep connections and memory for as long as it liked, and the key's
// rate limit would not notice, since it counts requests that have been read.
export type Bounds = {
  maxBody: number; // bytes, more than any JSON request an upstream's own limits let through
  stallMs: number; // how long a body may go without a byte arriving
  timeoutMs: number; // how long it may take whole, however steadily it arrives
  maxBuffered: number; // bytes held across all requests
};

const MiB = 1 << 20;
export const defaultBounds: Bounds = { maxBody: 32 * MiB, stallMs: 30_000, timeoutMs: 5 * 60_000, maxBuffered: 16 * 32 * MiB };

const tooLarge: Refusal = { code: "request_too_large" };
const full: Refusal = { code: "rate_limited", retryAfterMs: 1000, message: "kman is holding as many request bodies as it can. Try again in a moment." };

export type BodyRead = Buffer | Refusal | "gone" | "too slow";

export const nothing = Buffer.alloc(0);

// The length a request states, -1 when it states none, or Infinity when the digits overflow safe integers.
export const statedLength = (length: string | undefined): number => {
  if (length === undefined || !/^\d+$/.test(length)) return -1;
  const n = Number(length);
  return Number.isSafeInteger(n) ? n : Infinity;
};

// hold counts bytes against the bound across requests, and says whether they fit.
export function readBody(req: http.IncomingMessage, stated: number, bounds: Bounds, hold: (bytes: number) => boolean): Promise<BodyRead> {
  if (stated > bounds.maxBody) return Promise.resolve(tooLarge);
  return new Promise((resolve, reject) => {
    let body: Buffer = nothing;
    let size = 0;
    const stop = () => {
      clearTimeout(stall);
      clearTimeout(total);
      req.off("data", onData).off("end", onEnd).off("aborted", onGone).off("close", onGone);
    };
    const end = (read: BodyRead) => {
      stop();
      if (!Buffer.isBuffer(read)) req.pause();
      resolve(read);
    };
    const late = () => end("too slow");
    const onEnd = () => end(body.subarray(0, size));
    const onGone = () => end("gone");
    const onData = (chunk: Buffer) => {
      try {
        add(chunk);
      } catch (err) {
        stop(); // no memory for it
        reject(new Error(`buffer a request body: ${errorText(err)}`, { cause: err }));
      }
    };
    const add = (chunk: Buffer) => {
      if (size + chunk.length > bounds.maxBody) return end(tooLarge);
      if (!hold(chunk.length)) return end(full);
      if (size === 0 && chunk.length === stated) body = chunk; // whole at once, as most are
      else {
        // One buffer, and not a list of chunks: each of those costs far more than the byte it may hold.
        // Never preallocate from an untrusted Content-Length beyond what has arrived, and never exceed maxBody.
        if (size + chunk.length > body.length) {
          const cap = stated > 0 ? Math.min(stated, bounds.maxBody) : bounds.maxBody;
          const larger = Buffer.allocUnsafeSlow(Math.min(cap, Math.max(size + chunk.length, 2 * body.length)));
          body.copy(larger, 0, 0, size);
          body = larger;
        }
        chunk.copy(body, size);
      }
      size += chunk.length;
      if (size === stated) return;
      clearTimeout(stall);
      stall = setTimeout(late, bounds.stallMs);
    };
    let stall = setTimeout(late, bounds.stallMs);
    const total = setTimeout(late, bounds.timeoutMs);
    req.on("data", onData).on("end", onEnd).on("aborted", onGone).on("close", onGone);
  });
}
