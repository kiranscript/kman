import fs from "node:fs";
import { Worker } from "node:worker_threads";
import { getAsset, isSea } from "node:sea";
import { harden, safeMode } from "./harden.ts";
import { startGateway } from "./gateway.ts";
import { probe, selftest } from "./checks.ts";
import table from "../../internal/pricing/table.json" with { type: "json" };

// The build's own options, and safe mode. Anything else was put there by whoever started kman.
const ALLOWED = new Set(["--jitless", "--disable-sigusr1", "--disable-warning=ExperimentalWarning", "--no-experimental-require-module"]);
// The bundle also runs unpacked, under plain Node, to be profiled.
const controlSource = () => (isSea() ? getAsset("control.js", "utf8") : fs.readFileSync(__dirname + "/control.cjs", "utf8"));
const strange = !isSea() ? [] : process.execArgv.filter((a) => !ALLOWED.has(a));
if (strange.length) { console.error("kman: refusing to start with runtime options:", strange.join(" ")); process.exit(1); }

const [cmd, ...rest] = process.argv.slice(2);
const flag = (name: string, or = "") => { const i = rest.indexOf("--" + name); return i < 0 ? or : rest[i + 1]; };
const hostPort = (s: string): [string, number] => { const i = s.lastIndexOf(":"); return [s.slice(0, i), Number(s.slice(i + 1))]; };

if (cmd === "version") console.log(`kman spike (node ${process.version}, ${process.platform}/${process.arch}, ${safeMode ? "safe" : "fast"} mode)`);
else if (cmd === "selftest") selftest(controlSource(), harden());
else if (cmd === "probe") probe(rest);
else if (cmd === "serve") {
  const t0 = performance.now();
  const how = harden();
  console.log(`hardened ${how}; ${safeMode ? "safe" : "fast"} mode; pid ${process.pid}`);
  const [host, listen] = hostPort(flag("proxy", "127.0.0.1:8080")), [chost, clisten] = hostPort(flag("control", "127.0.0.1:8081"));
  const secretFile = flag("secret-file") || (process.env.CREDENTIALS_DIRECTORY ? process.env.CREDENTIALS_DIRECTORY + "/master.key" : "");
  const self = controlSource();
  const control = new Worker(self, { eval: true, workerData: { self, dataDir: flag("data-dir"), secretFile, host: chost, listen: clisten } });
  let stopping = false;
  // If either thread dies, so does kman: a supervisor starts it again.
  control.on("error", (e: any) => { console.error("the control thread failed:", e.message); process.exit(1); });
  control.on("exit", (code) => process.exit(stopping ? code : 1));
  const drain = startGateway({ port: control, prices: table as any, host, listen, warmMs: Number(flag("warm", safeMode ? "0" : "600")), onListening: (p) => console.log(`proxy on ${p}; ready in ${Math.round(performance.now() - t0)} ms, ${Math.round(performance.now())} ms from process start`) });
  // To find out where the time goes: one signal starts a profile, the next one writes it. Only unpacked, never in the build.
  const profile = isSea() ? "" : process.env.SPIKE_PROFILE;
  if (profile) {
    const session = new (require("node:inspector").Session)();
    let on = false;
    session.connect(); session.post("Profiler.enable");
    process.on("SIGUSR2", () => { if (!on) { on = true; session.post("Profiler.start"); } else session.post("Profiler.stop", (_e: unknown, r: any) => { fs.writeFileSync(profile + ".part", JSON.stringify(r.profile)); fs.renameSync(profile + ".part", profile); }); });
  }
  const stop = () => { stopping = true; drain(10_000); };
  process.on("SIGTERM", stop); process.on("SIGINT", stop);
} else { console.error("usage: kman-spike serve|version|selftest|probe"); process.exit(1); }
