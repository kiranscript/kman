// One thread of a load (load.ts).
import http from "node:http";
import type { AddressInfo } from "node:net";
import { parentPort, workerData } from "node:worker_threads";
import type { LoadThread } from "./load.ts";

const role = workerData as LoadThread;

if (role.role === "upstream") {
  const server = http.createServer((req, res) => {
    req.resume().on("end", () => res.writeHead(200, { "Content-Type": "application/json" }).end(`{"ok":true}`));
  });
  server.listen(0, "127.0.0.1", () => parentPort!.postMessage((server.address() as AddressInfo).port));
} else {
  const { addr, secret, clients, first } = role;
  const [host, port] = addr.split(":");
  const answered = new Int32Array(role.answered);
  const agent = new http.Agent({ keepAlive: true, maxSockets: clients });
  const headers = { "Authorization": `Bearer ${secret}`, "Content-Type": "application/json" };
  const ask = (client: number): void => {
    // Not from inside the event, so that failing requests can't hold the thread.
    const again = () => setImmediate(ask, client);
    let ended = false; // or answered, which ends by itself
    const req = http.request({ host, port, path: "/v1/chat/completions", method: "POST", headers, agent }, (res) => {
      ended = true;
      res.resume().on("close", () => {
        if (res.statusCode === 200 && res.complete) Atomics.add(answered, client, 1);
        again();
      });
    });
    req.on("error", () => {
      if (!ended) again();
      ended = true;
    });
    req.end(`{"model":"m"}`);
  };
  for (let client = first; client < first + clients; client++) ask(client);
}
