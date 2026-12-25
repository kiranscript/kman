import assert from "node:assert/strict";
import { test } from "node:test";
import { textLogger, type Logger } from "./log.ts";

function lines(log: (logger: Logger) => void): string[] {
  const written: string[] = [];
  log(textLogger((line) => written.push(line), () => Date.UTC(2026, 0, 2, 3, 4, 5, 60)));
  return written.map((line) => line.replace(/^time=\S+ /, ""));
}

// What log/slog's text handler writes for the same calls.
test("a log line is written as Go's slog writes it", () => {
  const values = { empty: "", quote: 'a"b', eq: "a=b", nl: "a\nb", back: "a\\b", uni: "é", nbsp: "a\u00a0b", zw: "a\u200bb", bad: "\ufffd", del: "\x7f", emoji: "🔑", esc: "\x1b[1m", "sp ace": 1 };
  assert.deepEqual(
    lines((log) => {
      log.info("plain");
      log.info("two words", { a: "x", b: 1, c: true, d: new Error("it broke"), e: null, f: undefined, g: 12n });
      log.warn("", values);
      log.error("bad");
    }),
    [
      "level=INFO msg=plain\n",
      'level=INFO msg="two words" a=x b=1 c=true d="it broke" e=<nil> f=<nil> g=12\n',
      'level=WARN msg="" empty="" quote="a\\"b" eq="a=b" nl="a\\nb" back=a\\b uni=é nbsp="a\\u00a0b" zw="a\\u200bb" bad="\ufffd" del=\x7f emoji=🔑 esc="\\x1b[1m" "sp ace"=1\n',
      "level=ERROR msg=bad\n",
    ],
  );
});

test("the time is the machine's, with its offset", (t) => {
  const zone = process.env["TZ"];
  t.after(() => (zone === undefined ? delete process.env["TZ"] : (process.env["TZ"] = zone)));
  const at = (tz: string) => {
    process.env["TZ"] = tz;
    let line = "";
    textLogger((l) => (line = l), () => Date.UTC(2026, 0, 2, 3, 4, 5, 60)).info("x");
    return /^time=(\S+)/.exec(line)![1];
  };
  assert.equal(at("UTC"), "2026-01-02T03:04:05.060Z");
  assert.equal(at("Asia/Kolkata"), "2026-01-02T08:34:05.060+05:30");
  assert.equal(at("America/St_Johns"), "2026-01-01T23:34:05.060-03:30");
});

test("a log nobody reads stops nothing", () => {
  const log = textLogger(() => {
    throw new Error("write /dev/stderr: broken pipe");
  }, () => 0);
  log.info("x");
});
