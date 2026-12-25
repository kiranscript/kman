// One load process: some of the N clients, each starting a new stream when its last one ends.
import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import path from "node:path";
import { base, MOCK, PROXY } from "./lib.ts";

const o = JSON.parse(process.argv[2]) as { direct: boolean; streams: number; secrets: string[]; warmMs: number; measureMs: number; quick?: boolean };
const agentOpts = { keepAlive: true, maxFreeSockets: 1024, noDelay: true };
const agent = o.direct ? new https.Agent({ ...agentOpts, ca: fs.readFileSync(path.join(base, "ca.pem")) }) : new http.Agent(agentOpts);
const body = JSON.stringify({ model: "gpt-4o-mini", stream: !o.quick, stream_options: { include_usage: true }, max_tokens: 200, messages: [{ role: "user", content: "k".repeat(3900) }] });
const delays: number[] = [], first: number[] = [], bad: string[] = [];
let done = 0;
const now = () => Number(process.hrtime.bigint()) / 1e6;
const t0 = now(), from = t0 + o.warmMs, to = from + o.measureMs;

const one = (secret: string) => new Promise<void>((ok) => {
  const sent = now();
  let events = 0, seen = false, finished = false, tail = "";
  const req = (o.direct ? https : http).request({ host: o.direct ? "localhost" : "127.0.0.1", port: o.direct ? MOCK : PROXY, method: "POST", path: "/v1/chat/completions", agent, headers: { Authorization: "Bearer " + secret, "Content-Type": "application/json", "Content-Length": body.length, "User-Agent": "load/1.0", ...(o.quick ? { "X-Mock": "quick" } : {}) } }, (r) => {
    if (r.statusCode !== 200) bad.push("status " + r.statusCode + " " + r.headers["x-kman-error"]);
    r.on("data", (d: Buffer) => {
      const at = now();
      if (!seen) { seen = true; if (sent >= from && sent < to) first.push(at - sent); }
      const s = tail + d.toString("latin1");
      let i = 0, j: number;
      while ((j = s.indexOf("\n\n", i)) >= 0) {
        const k = s.indexOf('"t":', i);
        if (k >= 0 && k < j) { events++; const t = Number(s.slice(k + 4, s.indexOf(",", k))) / 1e6; if (t >= from && t < to) delays.push(at - t); }
        if (s.startsWith("data: [DONE]", i)) finished = true;
        i = j + 2;
      }
      tail = s.slice(i);
    });
    r.on("end", () => { if (now() >= from && now() < to) done++; if (!o.quick && r.statusCode === 200 && (events !== 100 || !finished)) bad.push(`short: ${events}`); ok(); });
    r.on("error", (e) => { bad.push("cut: " + e.message); ok(); });
  });
  req.on("error", (e) => { bad.push("request: " + e.message); ok(); });
  req.end(body);
});
await Promise.all(Array.from({ length: o.streams }, async (_, i) => {
  if (!o.quick) await new Promise((r) => setTimeout(r, (2000 * i) / o.streams)); // spread the starts over a stream's length
  while (now() < to) await one(o.secrets[i % o.secrets.length]);
}));
process.send!({ delays: Float64Array.from(delays), first: Float64Array.from(first), bad, done }, () => process.exit(0));
