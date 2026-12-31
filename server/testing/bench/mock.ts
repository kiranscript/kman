// TLS HTTP/1.1 mock upstream for the load benchmark. Several instances share one port with reusePort.
import fs from "node:fs";
import https from "node:https";

interface MockConfig {
  port: number;
  keyFile: string;
  certFile: string;
}

const config = JSON.parse(process.argv[2] ?? "{}") as MockConfig;
const pad = "x".repeat(60);

const server = https.createServer(
  {
    key: fs.readFileSync(config.keyFile),
    cert: fs.readFileSync(config.certFile),
    ALPNProtocols: ["http/1.1"],
    noDelay: true,
    keepAliveTimeout: 120_000,
  },
  (req, res) => {
    req.resume();
    req.once("end", () => {
      res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
      const began = performance.now();
      let n = 0;
      let timer: NodeJS.Timeout | undefined;
      const next = () => {
        if (n++ < 100) {
          res.write(`data: {"id":"c","t":${process.hrtime.bigint()},"choices":[{"index":0,"delta":{"content":"${pad}"}}]}\n\n`);
          timer = setTimeout(next, Math.max(0, began + 20 * n - performance.now()));
          return;
        }
        res.end('data: {"id":"c","model":"gpt-4o-mini","choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":100}}\n\ndata: [DONE]\n\n');
      };
      res.once("close", () => {
        if (timer) clearTimeout(timer);
      });
      next();
    });
  },
);
server.maxRequestsPerSocket = 0;
server.listen({ port: config.port, host: "127.0.0.1", reusePort: true, backlog: 1024 }, () => {
  process.send?.("ready");
});
