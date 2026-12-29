// Times on the wire: RFC 3339, and Unix milliseconds inside kman.
const rfc3339 = /^\d{4}-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.\d+)?(?:Z|[+-](\d\d):(\d\d))$/;

// The milliseconds of a time in RFC 3339 form, or undefined when it is none.
export function parseTime(text: string): number | undefined {
  const found = rfc3339.exec(text);
  if (!found) return undefined;
  const [month, day, hour, minute, second, offsetHour = 0, offsetMinute = 0] = found.slice(1).map((part) => Number(part ?? 0));
  if (month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59 || offsetHour > 23 || offsetMinute > 59) return undefined;
  const lastDay = new Date(Date.UTC(2000, month, 0));
  lastDay.setUTCFullYear(Number(text.slice(0, 4)), month, 0);
  return day > lastDay.getUTCDate() ? undefined : Date.parse(text.replace(/(\.\d{3})\d+/, "$1"));
}

// The time in RFC 3339 form, as short as it can be said. 0 is none, which Go writes as its first instant.
export const timeText = (ms: number): string => (ms === 0 ? "0001-01-01T00:00:00Z" : new Date(ms).toISOString().replace(/\.?0*Z$/, "Z"));
