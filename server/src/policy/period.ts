// Periods of time as Go writes a duration, and in days besides. They are in nanoseconds, as a bigint.
import { quote } from "../token/text.ts";

const microsecond = 1000n;
const millisecond = 1000n * microsecond;
const second = 1000n * millisecond;
const minute = 60n * second;
const hour = 60n * minute;
export const day = 24n * hour;

const units = new Map([["ns", 1n], ["us", microsecond], ["\u00b5s", microsecond], ["\u03bcs", microsecond], ["ms", millisecond], ["s", second], ["m", minute], ["h", hour]]);
const limit = 2n ** 63n;

// Reads a period of days (3d) or of hours, minutes and seconds (36h, 1h30m), or 0. It doesn't check the range.
export function parsePeriod(text: string): bigint {
  if (text.endsWith("d")) {
    const days = text.slice(0, -1);
    if (!/^[+-]?[0-9]+$/.test(days) || Math.abs(Number(days)) > 100_000) throw new Error(`${quote(text)} is not a number of days such as 3d`);
    return BigInt(Number(days)) * day;
  }
  const ns = duration(text);
  if (ns === undefined) throw new Error(`${quote(text)} is not a period such as 3d, 36h or 1h30m`);
  return ns;
}

function duration(text: string): bigint | undefined {
  const negative = text.startsWith("-");
  const rest = text.replace(/^[+-]/, "");
  if (rest === "0") return 0n;
  const part = /([0-9]*)(?:\.([0-9]*))?([^0-9.]+)/y;
  let total = 0n;
  while (part.lastIndex < rest.length || rest === "") {
    const [, whole, fraction = "", name] = part.exec(rest) ?? [];
    const unit = units.get(name);
    if (unit === undefined || whole + fraction === "") return undefined;
    // Eighteen digits are as many as Go counts, at the least, and more than any unit has.
    const digits = fraction.slice(0, 18);
    total += BigInt(whole) * unit + (BigInt(digits) * unit) / 10n ** BigInt(digits.length);
    if (total > limit) return undefined;
  }
  if (negative) return -total;
  return total < limit ? total : undefined;
}

// Writes a period in the shortest form parsePeriod reads: whole days as 3d, anything else as a duration without its zero
// parts (36h, 1h30m, 5m), and none as 0s.
export function formatPeriod(ns: bigint): string {
  if (ns === 0n) return "0s";
  if (ns < 0n) return `-${inHours(-ns)}`;
  return ns % day === 0n ? `${ns / day}d` : inHours(ns);
}

function inHours(ns: bigint): string {
  for (const [unit, name] of [[microsecond, "ns"], [millisecond, "\u00b5s"], [second, "ms"]] as const) {
    if (ns < unit) return decimal(ns, unit / 1000n || 1n) + name;
  }
  const [h, m, s] = [ns / hour, (ns % hour) / minute, ns % minute];
  return (h > 0n ? `${h}h` : "") + (m > 0n || (h > 0n && s > 0n) ? `${m}m` : "") + (s > 0n ? `${decimal(s, second)}s` : "");
}

function decimal(n: bigint, unit: bigint): string {
  const fraction = String(n % unit).padStart(String(unit).length - 1, "0").replace(/0+$/, "");
  return fraction === "" ? String(n / unit) : `${n / unit}.${fraction}`;
}
