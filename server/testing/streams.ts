// Follows a stream of server-sent events as a browser or a script does.
import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";

export type Followed = {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: () => string; // so far
  until: (what: string) => Promise<void>;
  ended: Promise<string>; // whether it came to its end or was cut off
  leave: () => void;
  res: http.IncomingMessage;
};

export async function follow(options: http.RequestOptions): Promise<Followed> {
  const req = http.get({ host: "127.0.0.1", agent: false, ...options });
  const [res] = (await once(req, "response")) as [http.IncomingMessage];
  let text = "";
  res.setEncoding("utf8").on("data", (chunk: string) => (text += chunk));
  res.on("error", () => {});
  const ended = new Promise<string>((resolve) => res.once("close", () => resolve(res.complete ? "ended" : "cut off")));
  const until = async (what: string) => {
    while (!text.includes(what)) await Promise.race([once(res, "data"), ended.then(() => assert.ok(text.includes(what), `the stream ended without ${what}: ${text}`))]);
  };
  return { status: res.statusCode!, headers: res.headers, text: () => text, until, ended, leave: () => req.destroy(), res };
}
