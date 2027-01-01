// A kman on a terminal, which Node can't make but Python can.
import { spawn } from "node:child_process";

export const noTerminals = process.platform === "win32" && "Windows has no pseudo-terminal that Python can make";

const script = `
import json, os, pty, signal, sys
until, env = sys.argv[1].encode(), json.loads(sys.argv[2])
pid, fd = pty.fork()
if pid == 0: os.execve(sys.argv[3], sys.argv[3:], env)
seen, stopped = b"", False
while True:
    try: got = os.read(fd, 4096)
    except OSError: break
    if not got: break
    seen += got
    if not stopped and until and until in seen:
        stopped = True
        os.kill(pid, signal.SIGTERM)
sys.stdout.buffer.write(seen)
sys.exit(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]) & 255)
`;

// Runs kman, with this environment and no other, to its end. It is asked to end once it has written until.
export function onTerminal(file: string, args: string[], env: Record<string, string>, until = ""): Promise<{ code: number | null; seen: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", ["-c", script, until, JSON.stringify(env), file, ...args], { stdio: ["ignore", "pipe", "inherit"] });
    child.on("error", reject);
    let seen = "";
    child.stdout.setEncoding("utf8").on("data", (s: string) => (seen += s));
    child.on("close", (code) => resolve({ code, seen: seen.replaceAll("\r\n", "\n") }));
  });
}
