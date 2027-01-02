// Added-latency benchmark runner for the finished Node server (ADR 0024 limits).
//
//   node server/testing/bench/bench.ts --gate [--rounds N] [--events N] [--limit MS] [--vs go|direct] [--dir PATH]
//   node server/testing/bench/bench.ts <fast|safe> <streams> <idle|busy> [--rounds N] [--measure-ms MS] [--events N] [--limit MS] [--vs go|direct] [--dir PATH]
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import {
  adminRequest,
  copyInstall,
  drainBackup,
  freePort,
  goBin,
  makeBenchDir,
  readCpuSeconds,
  readInstall,
  readStatusMB,
  sleep,
  startMocks,
  startServer,
  type Install,
  type Kind,
} from "./lib.ts";
import { setupInstall } from "./setup.ts";

type Mode = "fast" | "safe";
type LoadKind = "idle" | "busy";
type Baseline = "go" | "direct";

interface Summary {
  n: number;
  p50: number;
  p99: number;
  p999: number;
  max: number;
}

interface LoadPart {
  delays: Float64Array;
  first: Float64Array;
  bad: string[];
  done: number;
}

interface RunResult {
  kind: string;
  chunk: Summary;
  first: Summary;
  bad: string[];
  done: number;
  cpuS?: number;
  idleMB?: number;
  peakMB?: number;
  readyMs?: number;
  backups: number;
  reads: number;
}

interface Condition {
  mode: Mode;
  streams: number;
  how: LoadKind;
  measureMs: number;
}

interface ConditionReport {
  condition: Condition;
  direct: RunResult;
  rounds: { go?: RunResult; node: RunResult }[];
  chunkMedian: number;
  chunkWorst: number;
  firstMedian: number;
  firstWorst: number;
  directChunkP50: number;
  directChunkP99: number;
  directFirstP50: number;
  directFirstP99: number;
  passed: boolean;
}

const LOADERS = 4;
const WARM_MS = 3000;
const GATE_CONDITIONS: Condition[] = [
  { mode: "fast", streams: 128, how: "idle", measureMs: 10_000 },
  { mode: "fast", streams: 128, how: "busy", measureMs: 10_000 },
  { mode: "safe", streams: 32, how: "idle", measureMs: 20_000 },
  { mode: "safe", streams: 32, how: "busy", measureMs: 20_000 },
];

const pct = (sorted: Float64Array, p: number): number =>
  sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)] : NaN;
const summarize = (sorted: Float64Array): Summary => ({
  n: sorted.length,
  p50: pct(sorted, 0.5),
  p99: pct(sorted, 0.99),
  p999: pct(sorted, 0.999),
  max: sorted.length ? sorted[sorted.length - 1] : NaN,
});
const median = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length % 2 ? sorted[sorted.length >> 1] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
};
const fmt = (value: number): string => (Number.isFinite(value) ? value.toFixed(2).padStart(7) : "    NaN");

function parseArgs(argv: string[]) {
  let gate = false;
  let rounds = 5;
  let measureMs: number | undefined;
  let events = 400_000;
  let limit = 5;
  let vs: Baseline = "go";
  let dir: string | undefined;
  const positional: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--gate") gate = true;
    else if (arg === "--rounds") rounds = Number(argv[++i]);
    else if (arg === "--measure-ms") measureMs = Number(argv[++i]);
    else if (arg === "--events") events = Number(argv[++i]);
    else if (arg === "--limit") limit = Number(argv[++i]);
    else if (arg === "--vs") {
      const val = argv[++i];
      if (val !== "go" && val !== "direct") throw new Error(`--vs must be go or direct, got ${val}`);
      vs = val;
    } else if (arg === "--dir") dir = argv[++i];
    else positional.push(arg);
  }

  let conditions: Condition[];
  if (gate) {
    conditions = GATE_CONDITIONS.map((c) => ({ ...c, measureMs: measureMs ?? c.measureMs }));
  } else {
    const [mode, streamsRaw, how] = positional;
    if ((mode !== "fast" && mode !== "safe") || !streamsRaw || (how !== "idle" && how !== "busy")) {
      throw new Error("usage: bench.ts --gate [...] OR bench.ts <fast|safe> <streams> <idle|busy> [...]");
    }
    const streams = Number(streamsRaw);
    conditions = [{ mode, streams, how, measureMs: measureMs ?? (streams >= 128 ? 10_000 : 20_000) }];
  }
  if (vs === "go" && !goBin) throw new Error("set KMAN_GO_BIN to compare against Go (or pass --vs direct)");
  return { conditions, rounds, events, limit, vs, dir };
}

async function runLoad(
  inst: Install,
  certFile: string,
  targetPort: number,
  direct: boolean,
  streams: number,
  measureMs: number,
): Promise<{ chunk: Summary; first: Summary; bad: string[]; done: number }> {
  const parts = await Promise.all(
    Array.from(
      { length: LOADERS },
      (_, i) =>
        new Promise<LoadPart>((resolve, reject) => {
          const mine = Math.floor(streams / LOADERS) + (i < streams % LOADERS ? 1 : 0);
          const from = i * 64;
          const payload = JSON.stringify({
            direct,
            host: direct ? "localhost" : "127.0.0.1",
            port: targetPort,
            caFile: certFile,
            streams: mine,
            secrets: inst.keys.slice(from, from + 64).map((k) => k.secret),
            warmMs: WARM_MS,
            measureMs,
          });
          const child = spawn(process.execPath, ["--max-semi-space-size=32", path.join(import.meta.dirname, "load.ts"), payload], {
            stdio: ["ignore", "inherit", "inherit", "ipc"],
            serialization: "advanced",
          });
          child.once("message", (msg) => resolve(msg as LoadPart));
          child.once("error", reject);
          child.once("exit", (code) => {
            if (code !== 0) reject(new Error(`load worker exited with code ${String(code)}`));
          });
        }),
    ),
  );
  const join = (field: "delays" | "first"): Float64Array => {
    const total = parts.reduce((sum, p) => sum + p[field].length, 0);
    const merged = new Float64Array(total);
    let at = 0;
    for (const part of parts) {
      merged.set(part[field], at);
      at += part[field].length;
    }
    return merged.sort();
  };
  return {
    chunk: summarize(join("delays")),
    first: summarize(join("first")),
    bad: parts.flatMap((p) => p.bad),
    done: parts.reduce((sum, p) => sum + p.done, 0),
  };
}

async function runOne(benchRoot: string, inst: Install, certFile: string, kind: Kind, condition: Condition): Promise<RunResult> {
  const [proxyPort, adminPort] = [await freePort(), await freePort()];
  const dir = copyInstall(benchRoot, `bench-${kind}-${condition.streams}-${condition.how}`, proxyPort, adminPort);
  const server = await startServer(kind, dir, proxyPort, certFile);
  const pid = server.child.pid!;
  await sleep(500);
  const idleMB = readStatusMB(pid, "VmRSS");
  const agent = new http.Agent({ keepAlive: true });
  const keyId = inst.keys[0].id;
  const policy = { allowed_models: ["gpt-4o"] };
  const readPaths = [
    "/usage?granularity=daily&days=400",
    "/usage?granularity=hourly&hours=168",
    `/keys/${keyId}/clients`,
    `/keys/${keyId}/callers`,
    "/events?limit=200",
  ];
  let going = condition.how === "busy";
  let backups = 0;
  let reads = 0;
  const loopErrors: unknown[] = [];

  const loops = [
    async () => {
      while (going) {
        try {
          await drainBackup(adminPort, inst.admin, agent);
          backups++;
        } catch (err) {
          if (going) loopErrors.push(err);
          break;
        }
      }
    },
    ...[1, 2].map(() => async () => {
      while (going) {
        try {
          for (const reqPath of readPaths) {
            if (!going) break;
            await adminRequest(adminPort, inst.admin, "GET", reqPath, undefined, agent);
          }
          if (!going) break;
          await adminRequest(adminPort, inst.admin, "POST", `/keys/${keyId}/policy-preview`, { policy }, agent);
          reads++;
        } catch (err) {
          if (going) loopErrors.push(err);
          break;
        }
      }
    }),
  ].map((fn) => fn());

  const cpu0 = readCpuSeconds(pid);
  const result = await runLoad(inst, certFile, proxyPort, false, condition.streams, condition.measureMs);
  const cpu1 = readCpuSeconds(pid);
  going = false;
  await Promise.all(loops);
  agent.destroy(); // close keep-alive admin sockets so shutdown is immediate
  const peakMB = readStatusMB(pid, "VmHWM");
  await server.stop();
  if (loopErrors.length > 0) throw loopErrors[0];

  return {
    kind,
    ...result,
    cpuS: cpu0 !== undefined && cpu1 !== undefined ? cpu1 - cpu0 : undefined,
    idleMB,
    peakMB,
    readyMs: server.readyMs,
    backups,
    reads,
  };
}

function formatLine(r: RunResult, busy: boolean): string {
  const stats =
    r.cpuS === undefined
      ? ""
      : ` | cpu ${r.cpuS.toFixed(1)} s, mem idle ${(r.idleMB ?? 0).toFixed(0)}, peak ${(r.peakMB ?? 0).toFixed(0)} MB, up ${(r.readyMs ?? 0).toFixed(0)} ms`;
  const work = busy ? `, ${r.backups} backups, ${r.reads} reads` : "";
  const bad = r.bad.length > 0 ? ` VOID: ${r.bad.length} bad, ${[...new Set(r.bad)].slice(0, 3).join("; ")}` : "";
  return `  ${r.kind.padEnd(6)} chunk p50 ${fmt(r.chunk.p50)} p99 ${fmt(r.chunk.p99)} p99.9 ${fmt(r.chunk.p999)} max ${fmt(r.chunk.max)} (${r.chunk.n}) | first p50 ${fmt(r.first.p50)} p99 ${fmt(r.first.p99)} (${r.first.n})${stats}${work}${bad}`;
}

async function runCondition(
  benchRoot: string,
  inst: Install,
  certFile: string,
  condition: Condition,
  rounds: number,
  limit: number,
  vs: Baseline,
  directCache: Map<string, RunResult>,
): Promise<ConditionReport> {
  const { mode, streams, how, measureMs } = condition;
  console.log(`\n# ${mode} mode, ${streams} streams, ${how}, ${measureMs / 1000} s/run, vs ${vs}, ${new Date().toISOString()}`);
  const directKey = `${streams}:${measureMs}`;
  let direct = directCache.get(directKey);
  if (!direct) {
    direct = {
      kind: "direct",
      ...(await runLoad(inst, certFile, inst.mockPort, true, streams, measureMs)),
      backups: 0,
      reads: 0,
    };
    directCache.set(directKey, direct);
  }
  console.log(formatLine(direct, false));

  const roundResults: { go?: RunResult; node: RunResult }[] = [];
  for (let i = 0; i < rounds; i++) {
    const order: Kind[] = vs === "go" ? (i % 2 ? [mode, "go"] : ["go", mode]) : [mode];
    console.log(`round ${i + 1} (${order.join(" then ")})`);
    let goRes: RunResult | undefined;
    let nodeRes: RunResult | undefined;
    for (const kind of order) {
      const res = await runOne(benchRoot, inst, certFile, kind, condition);
      console.log(formatLine(res, how === "busy"));
      if (kind === "go") goRes = res;
      else nodeRes = res;
    }
    roundResults.push({ go: goRes, node: nodeRes! });
  }

  const allBad = [direct, ...roundResults.flatMap((r) => (r.go ? [r.go, r.node] : [r.node]))].some((r) => r.bad.length > 0);
  const chunkDiffs = roundResults.map((r) => r.node.chunk.p99 - (r.go ? r.go.chunk.p99 : direct.chunk.p99));
  const firstDiffs = roundResults.map((r) => r.node.first.p99 - (r.go ? r.go.first.p99 : direct.first.p99));
  const chunkMedian = median(chunkDiffs);
  const chunkWorst = Math.max(...chunkDiffs);
  const firstMedian = median(firstDiffs);
  const firstWorst = Math.max(...firstDiffs);
  const directChunkP50 = median(roundResults.map((r) => r.node.chunk.p50 - direct.chunk.p50));
  const directChunkP99 = median(roundResults.map((r) => r.node.chunk.p99 - direct.chunk.p99));
  const directFirstP50 = median(roundResults.map((r) => r.node.first.p50 - direct.first.p50));
  const directFirstP99 = median(roundResults.map((r) => r.node.first.p99 - direct.first.p99));

  const label = vs === "go" ? `${mode} - go` : `${mode} - direct`;
  console.log(`chunk p99, ${label}: median ${fmt(chunkMedian)} ms, worst ${fmt(chunkWorst)} ms  [${chunkDiffs.map((x) => x.toFixed(2)).join(", ")}]`);
  console.log(`first p99, ${label}: median ${fmt(firstMedian)} ms, worst ${fmt(firstWorst)} ms  [${firstDiffs.map((x) => x.toFixed(2)).join(", ")}]`);
  console.log(`vs direct (median of rounds): chunk p50 ${directChunkP50.toFixed(2)} ms, p99 ${directChunkP99.toFixed(2)} ms | first p50 ${directFirstP50.toFixed(2)} ms, p99 ${directFirstP99.toFixed(2)} ms`);

  const passed = !allBad && chunkMedian <= limit && firstMedian <= limit;
  if (allBad) console.log("VOID: incomplete or non-200 responses occurred");
  else if (!passed) console.log(`FAIL: median exceeded ${limit} ms limit`);
  else console.log(`PASS: within ${limit} ms limit`);

  return {
    condition,
    direct,
    rounds: roundResults,
    chunkMedian,
    chunkWorst,
    firstMedian,
    firstWorst,
    directChunkP50,
    directChunkP99,
    directFirstP50,
    directFirstP99,
    passed,
  };
}

const args = parseArgs(process.argv.slice(2));
const { root, temporary } = makeBenchDir(args.dir);
let mocks: { stop: () => void } | undefined;

try {
  const baseDir = path.join(root, "base");
  const inst = fs.existsSync(path.join(baseDir, "install.json"))
    ? readInstall(root)
    : await setupInstall(root, { events: args.events });
  const certFile = path.join(baseDir, "cert.pem");
  const keyFile = path.join(baseDir, "key.pem");

  mocks = await startMocks(3, inst.mockPort, keyFile, certFile);
  const directCache = new Map<string, RunResult>();
  const reports: ConditionReport[] = [];
  for (const condition of args.conditions) {
    reports.push(await runCondition(root, inst, certFile, condition, args.rounds, args.limit, args.vs, directCache));
  }

  const resultsFile = path.join(root, "results.json");
  fs.writeFileSync(resultsFile, `${JSON.stringify({ vs: args.vs, limit: args.limit, rounds: args.rounds, reports }, null, 2)}\n`);

  const summaryPath = process.env["GITHUB_STEP_SUMMARY"];
  if (summaryPath) {
    const lines = [
      `## Node server load benchmark (vs ${args.vs}, limit ${args.limit} ms, ${args.rounds} rounds)`,
      "",
      "| Mode | Streams | Condition | Chunk p99 diff (worst) | First-byte p99 diff (worst) | vs direct chunk p50 / p99 | Result |",
      "|---|---:|---|---:|---:|---:|---|",
      ...reports.map(
        (r) =>
          `| ${r.condition.mode} | ${r.condition.streams} | ${r.condition.how} | ${r.chunkMedian.toFixed(2)} ms (${r.chunkWorst.toFixed(2)}) | ${r.firstMedian.toFixed(2)} ms (${r.firstWorst.toFixed(2)}) | ${r.directChunkP50.toFixed(2)} / ${r.directChunkP99.toFixed(2)} ms | ${r.passed ? "pass" : "FAIL"} |`,
      ),
      "",
    ];
    fs.appendFileSync(summaryPath, lines.join("\n"));
  }

  if (reports.some((r) => !r.passed)) process.exitCode = 1;
} finally {
  mocks?.stop();
  if (temporary) fs.rmSync(root, { recursive: true, force: true });
}
