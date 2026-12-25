// The mock upstream. Several of these share one port. TLS, HTTP/1.1.
// X-Mock: replay:FILE:I plays a transcript; slow:MS:TAG answers late and is counted; otherwise a stream of 100 events, 20 ms apart.
import https from "node:https";
import fs from "node:fs";
import path from "node:path";
import { base, MOCK, out, root } from "./lib.ts";

const pad = "x".repeat(60);
let received = 0;
const transcripts = new Map<string, any>();
const server = https.createServer({ key: fs.readFileSync(path.join(base, "server.key")), cert: fs.readFileSync(path.join(base, "server.pem")), ALPNProtocols: ["http/1.1"], noDelay: true, keepAliveTimeout: 120_000 }, (req, res) => {
  const how = String(req.headers["x-mock"] ?? "");
  let size = 0;
  req.on("data", (d) => { size += d.length; });
  req.on("end", async () => {
    if (how.startsWith("replay:")) {
      const [, file, i] = how.split(":");
      if (!transcripts.has(file)) transcripts.set(file, JSON.parse(fs.readFileSync(path.join(root, "../e2e/testdata/transcripts", file), "utf8")));
      const r = transcripts.get(file).exchanges[Number(i)].response;
      const headers: Record<string, any> = {};
      for (const [k, v] of Object.entries(r.headers as Record<string, string[]>)) if (!/^(content-length|transfer-encoding|connection)$/i.test(k)) headers[k] = v;
      res.writeHead(r.status, headers);
      for (const c of r.chunks) { res.write(c); await new Promise((f) => setTimeout(f, 5)); }
      if (r.abort) res.socket!.destroy(); else res.end();
      return;
    }
    if (how.startsWith("slow:")) {
      fs.appendFileSync(path.join(out, "received"), how.split(":")[2] + "\n"); // counted here, whichever mock process gets it
      setTimeout(() => { res.writeHead(200, { "Content-Type": "application/json" }); res.end('{"model":"gpt-4o-mini","usage":{"prompt_tokens":10,"completion_tokens":5}}'); }, Number(how.split(":")[1]));
      return;
    }
    if (how.startsWith("costly:")) { // answers at once or a little later, and costs 601 or 602 millionths, most of the 1006 reserved
      fs.appendFileSync(path.join(out, "received"), how.slice(7) + "\n");
      setTimeout(() => { res.writeHead(200, { "Content-Type": "application/json" }); res.end('{"model":"gpt-4o-mini","usage":{"prompt_tokens":10,"completion_tokens":1000}}'); }, received++ % 40);
      return;
    }
    if (how === "quick") { const b = '{"model":"gpt-4o-mini","usage":{"prompt_tokens":10,"completion_tokens":5}}'; res.writeHead(200, { "Content-Type": "application/json", "Content-Length": b.length }); res.end(b); return; }
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
    // Each event is timed from its own stream's start. An interval counts from when it last ran, which
    // slowly brings independent streams into step, until all of them send in one burst.
    const began = performance.now();
    let n = 0, timer: NodeJS.Timeout;
    const next = () => {
      if (n++ < 100) {
        res.write(`data: {"id":"c","t":${process.hrtime.bigint()},"choices":[{"index":0,"delta":{"content":"${pad}"}}]}\n\n`);
        timer = setTimeout(next, Math.max(0, began + 20 * n - performance.now()));
        return;
      }
      res.end('data: {"id":"c","model":"gpt-4o-mini","choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":100}}\n\ndata: [DONE]\n\n');
    };
    res.on("close", () => clearTimeout(timer));
    next();
  });
});
server.maxRequestsPerSocket = 0;
server.listen({ port: MOCK, host: "127.0.0.1", reusePort: true, backlog: 1024 }, () => process.send?.("ready"));
