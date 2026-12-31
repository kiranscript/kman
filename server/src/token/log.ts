// kman's log, one line for each entry, in the text format of Go's log/slog: operators and tests read it that way.
import { errorText, quote } from "./text.ts";

export type Attributes = Record<string, string | number | bigint | boolean | Error | null | undefined>;
export type Logger = Record<"info" | "warn" | "error", (message: string, attributes?: Attributes) => void>;

const unsafe = /^$|[\0-\x20"=]|(?![\0-\x7f])[\p{C}\p{Z}\uFFFD]/u;
const word = (s: string) => (unsafe.test(s) ? quote(s) : s);

export type LogLevel = "info" | "warn" | "error";

const levelRanks: Record<LogLevel, number> = { info: 0, warn: 1, error: 2 };

export function textLogger(write: (line: string) => void, now: () => number, minLevel: LogLevel = "info"): Logger {
  const min = levelRanks[minLevel];
  const at = (level: LogLevel, label: string) => {
    if (levelRanks[level] < min) return () => {};
    return (message: string, attributes: Attributes = {}) => {
      let line = `time=${localTime(now())} level=${label} msg=${word(message)}`;
      for (const [key, value] of Object.entries(attributes)) line += ` ${word(key)}=${value === null || value === undefined ? "<nil>" : word(value instanceof Error ? errorText(value) : String(value))}`;
      try {
        write(`${line}\n`);
      } catch {
        // Nobody reads the log any more. That is no reason to stop serving.
      }
    };
  };
  return { info: at("info", "INFO"), warn: at("warn", "WARN"), error: at("error", "ERROR") };
}

export const noLog: Logger = { info: () => {}, warn: () => {}, error: () => {} };

// RFC 3339 with milliseconds, in the machine's time zone.
function localTime(ms: number): string {
  const offset = -new Date(ms).getTimezoneOffset();
  const local = new Date(ms + offset * 60_000).toISOString();
  if (offset === 0) return local;
  const two = (n: number) => String(Math.trunc(n)).padStart(2, "0");
  return `${local.slice(0, -1)}${offset < 0 ? "-" : "+"}${two(Math.abs(offset) / 60)}:${two(Math.abs(offset) % 60)}`;
}
