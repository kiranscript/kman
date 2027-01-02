// What the listeners' handlers share: reading a body, answering in one go, and cutting an answer off. It is here because
// every module may import this one.
import type http from "node:http";
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";
import http2, { type Http2ServerResponse } from "node:http2";
import type net from "node:net";

// Answers a request in one go, with no body when it is a HEAD. When an HTTP/1.x request still has an unread body, closes
// the connection after flushing so an unauthenticated peer cannot hold the socket open indefinitely.
export function answer(req: IncomingMessage, res: ServerResponse, status: number, body: string | Uint8Array, headers: OutgoingHttpHeaders): void {
  const unread = !req.complete && req.httpVersionMajor < 2 && (req.headers["transfer-encoding"] !== undefined || Number(req.headers["content-length"]) > 0);
  if (unread) {
    res.shouldKeepAlive = false;
    res.writeHead(status, { ...headers, Connection: "close", "Content-Length": Buffer.byteLength(body) });
    res.end(req.method === "HEAD" ? undefined : body, () => {
      const close = setTimeout(() => req.socket?.destroySoon(), 50);
      close.unref();
      req.socket?.once("close", () => clearTimeout(close));
    });
    return;
  }
  res.writeHead(status, { ...headers, "Content-Length": Buffer.byteLength(body) });
  res.end(req.method === "HEAD" ? undefined : body);
}

// The whole body, or undefined when it is over max bytes. Stops reading on overflow so the error answer can close the
// connection promptly. It rejects when the request ends early.
export function readBody(req: IncomingMessage, max: number): Promise<Buffer | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const done = () => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("close", onClose);
    };
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size <= max) chunks.push(chunk);
      else {
        chunks.length = 0;
        done();
        req.pause();
        resolve(undefined);
      }
    };
    const onEnd = () => {
      done();
      resolve(Buffer.concat(chunks));
    };
    const onError = (err: Error) => {
      done();
      reject(err);
    };
    const onClose = () => {
      done();
      reject(new Error("the request ended early"));
    };
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("close", onClose);
  });
}

// The response as node:http2 has it, when that is what it is.
export function http2Response(res: http.ServerResponse): Http2ServerResponse | undefined {
  return res.req.httpVersionMajor === 2 ? (res as unknown as Http2ServerResponse) : undefined;
}

// Ends a response where it stands, in a way that the app can't take for its end: the connection, or in HTTP/2 the stream.
export function cutOff(res: http.ServerResponse): void {
  const response = http2Response(res);
  if (response) response.stream.close(http2.constants.NGHTTP2_INTERNAL_ERROR);
  else if (res.socket) res.destroy();
  else res.once("socket", (socket: net.Socket) => socket.destroy()); // an earlier answer on the connection comes first
}

const bodyTimeoutLifters = new WeakMap<IncomingMessage, () => void>();

// Registers the callback that cancels the listener's body timeout for req (as Go's ResponseController.SetReadDeadline(zero)).
export function setBodyTimeoutLifter(req: IncomingMessage, lift: () => void): void {
  bodyTimeoutLifters.set(req, lift);
}

// Lifts the listener's body timeout for req, for long uploads or streams whose own size/lifecycle bounds them.
export function liftBodyTimeout(req: IncomingMessage): void {
  bodyTimeoutLifters.get(req)?.();
  bodyTimeoutLifters.delete(req);
}
