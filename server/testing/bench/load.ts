// One load generator worker process: runs N concurrent streaming chat clients.
import fs from "node:fs";
import http from "node:http";
import https from "node:https";

interface LoadConfig {
  direct: boolean;
  host: string;
  port: number;
  caFile: string;
  streams: number;
  secrets: string[];
  warmMs: number;
  measureMs: number;
}

const config = JSON.parse(process.argv[2] ?? "{}") as LoadConfig;
const agentOptions = { keepAlive: true, maxFreeSockets: 1024, noDelay: true };
const agent = config.direct
  ? new https.Agent({ ...agentOptions, ca: fs.readFileSync(config.caFile) })
  : new http.Agent(agentOptions);
const body = JSON.stringify({
  model: "gpt-4o-mini",
  stream: true,
  stream_options: { include_usage: true },
  max_tokens: 200,
  messages: [{ role: "user", content: "k".repeat(3900) }],
});

const delays: number[] = [];
const first: number[] = [];
const bad: string[] = [];
let done = 0;

const now = (): number => Number(process.hrtime.bigint()) / 1e6;
const t0 = now();
const from = t0 + config.warmMs;
const to = from + config.measureMs;

const one = (secret: string): Promise<void> =>
  new Promise((resolve) => {
    const sent = now();
    let events = 0;
    let seen = false;
    let finished = false;
    let tail = "";
    const client = config.direct ? https : http;
    const req = client.request(
      {
        host: config.host,
        port: config.port,
        method: "POST",
        path: "/v1/chat/completions",
        agent,
        headers: {
          Authorization: `Bearer ${secret}`,
          "Content-Type": "application/json",
          "Content-Length": body.length,
          "User-Agent": "load/1.0",
        },
      },
      (res) => {
        if (res.statusCode !== 200) {
          bad.push(`status ${String(res.statusCode)} ${String(res.headers["x-kman-error"] ?? "")}`);
        }
        res.on("data", (chunk: Buffer) => {
          const at = now();
          if (!seen) {
            seen = true;
            if (sent >= from && sent < to) first.push(at - sent);
          }
          const text = tail + chunk.toString("latin1");
          let i = 0;
          let j: number;
          while ((j = text.indexOf("\n\n", i)) >= 0) {
            const k = text.indexOf('"t":', i);
            if (k >= 0 && k < j) {
              events++;
              const t = Number(text.slice(k + 4, text.indexOf(",", k))) / 1e6;
              if (t >= from && t < to) delays.push(at - t);
            }
            if (text.startsWith("data: [DONE]", i)) finished = true;
            i = j + 2;
          }
          tail = text.slice(i);
        });
        res.once("end", () => {
          const end = now();
          if (end >= from && end < to) done++;
          if (res.statusCode === 200 && (events !== 100 || !finished)) bad.push(`short: ${events}`);
          resolve();
        });
        res.once("error", (err) => {
          bad.push(`cut: ${err.message}`);
          resolve();
        });
      },
    );
    req.once("error", (err) => {
      bad.push(`request: ${err.message}`);
      resolve();
    });
    req.end(body);
  });

await Promise.all(
  Array.from({ length: config.streams }, async (_, i) => {
    await new Promise((resolve) => setTimeout(resolve, (2000 * i) / config.streams));
    while (now() < to) await one(config.secrets[i % config.secrets.length]);
  }),
);

process.send!({ delays: Float64Array.from(delays), first: Float64Array.from(first), bad, done }, () => process.exit(0));
