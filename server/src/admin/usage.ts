// What keys used, by the day or by the hour, for charts. It comes from what is added up as spend and events are stored, so
// it reads no event.
import { hourMs } from "../store/events.ts";
import { keyById } from "../store/keys.ts";
import { spendLabels } from "../store/spend.ts";
import type { Tx } from "../store/tx.ts";
import { dailyUsage, hourlyUsage } from "../store/usage.ts";
import { errorText, quote } from "../token/text.ts";
import { timeText } from "../token/time.ts";
import { invalid, stored } from "./errors.ts";
import { amount, array, int, int64, object, string, type Infer } from "./schema.ts";
import type { Admin, Caller } from "./service.ts";
import { loadSettings } from "./settings.ts";

export const UsageQuery = object("UsageQuery", {
  granularity: string.doc("Bucket granularity: daily (default) or hourly."),
  days: int.doc("How many calendar days to return when granularity is daily, 1 to 400. Default 30."),
  hours: int.doc("How many UTC hours to return when granularity is hourly, 1 to 168. Default 24."),
  key_id: string.doc("Filter to a single virtual key id. Absent: every key in the install."),
});

export const UsagePoint = object("UsagePoint", {
  bucket: string.doc("The bucket label: YYYY-MM-DD in spend_timezone when daily, or RFC 3339 UTC hour start when hourly."),
  cost_micro: amount.doc("Cost in microdollars for this bucket."),
  estimated_micro: amount.omitempty.doc("The part of cost_micro charged as an estimate (daily granularity)."),
  requests: int64.doc("Forwarded requests and realtime sessions in this bucket."),
  blocked: int64.omitempty.doc("Requests refused by kman in this bucket (hourly granularity)."),
  errors_4xx: int64.omitempty.doc("Forwarded requests that answered 4xx (hourly granularity)."),
  errors_5xx: int64.omitempty.doc("Forwarded requests that answered 5xx (hourly granularity)."),
  tokens_in: amount.omitempty.doc("Input tokens recorded in this bucket (hourly granularity)."),
  tokens_out: amount.omitempty.doc("Output tokens recorded in this bucket (hourly granularity)."),
  unmetered_requests: int64.doc("Forwarded requests whose cost was unknown."),
});
type Point = Infer<typeof UsagePoint>;

export const UsageSeries = object("UsageSeries", {
  granularity: string.doc("Bucket granularity: daily or hourly."),
  key_id: string.omitempty.doc("The virtual key id when filtered to one key."),
  spend_timezone: string.doc("The install's spend_timezone setting (IANA name). Daily buckets follow this time zone; hourly buckets are UTC."),
  total_cost_micro: amount.doc("Total cost across the returned points, in microdollars."),
  total_requests: int64.doc("Total forwarded requests and realtime sessions across the returned points."),
  total_blocked: int64.doc("Total refused requests across the returned points (hourly granularity)."),
  points: array(UsagePoint).doc("Chronologically ordered buckets, gap-filled with zeros where no traffic occurred."),
});

const [defaultDays, maxDays] = [30, 400];
const [defaultHours, maxHours] = [24, 168];

export function readUsage(admin: Admin, caller: Caller, query: Infer<typeof UsageQuery>): Infer<typeof UsageSeries> {
  const { key_id: keyId, granularity, days, hours } = query;
  const by = granularity || "daily";
  if (by !== "daily" && by !== "hourly") throw invalid(`granularity ${quote(by)} is not one of daily or hourly`);
  if (days < 0 || days > maxDays) throw invalid(`days must be from 1 to ${maxDays}`);
  if (hours < 0 || hours > maxHours) throw invalid(`hours must be from 1 to ${maxHours}`);
  const now = admin.options.now();
  return admin.read(caller, (tx) => {
    if (keyId !== "") stored(`key ${keyId}`, () => keyById(tx, keyId));
    const { spend_timezone: timeZone } = loadSettings(tx, admin.options.settingDefaults);
    const points = by === "daily" ? daily(tx, today(timeZone, now), days || defaultDays, keyId) : hourly(tx, now, hours || defaultHours, keyId);
    return {
      granularity: by,
      key_id: keyId,
      spend_timezone: timeZone,
      total_cost_micro: points.reduce((sum, point) => sum + point.cost_micro, 0n),
      total_requests: points.reduce((sum, point) => sum + point.requests, 0),
      total_blocked: points.reduce((sum, point) => sum + point.blocked, 0),
      points,
    };
  });
}

function today(timeZone: string, now: number): string {
  try {
    return spendLabels(timeZone)(now).day;
  } catch (err) {
    throw new Error(`admin: spend_timezone ${quote(timeZone)}: ${errorText(err)}`, { cause: err });
  }
}

const nothing = { cost_micro: 0n, estimated_micro: 0n, requests: 0, blocked: 0, errors_4xx: 0, errors_5xx: 0, tokens_in: 0n, tokens_out: 0n, unmetered_requests: 0 };

function daily(tx: Tx, last: string, days: number, keyId: string): Point[] {
  const at = new Date(`${last}T00:00:00Z`); // a date of the calendar, so counting days from it needs no zone
  const buckets = Array.from({ length: days }, (_, i) => new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate() - (days - 1 - i))).toISOString().slice(0, 10));
  const used = new Map(dailyUsage(tx, buckets[0], last, keyId).map((row) => [row.day, row]));
  return buckets.map((bucket) => {
    const row = used.get(bucket);
    return row ? { ...nothing, bucket, cost_micro: row.costMicro, estimated_micro: row.estimatedMicro, requests: row.requests, unmetered_requests: row.unmetered } : { ...nothing, bucket };
  });
}

function hourly(tx: Tx, now: number, hours: number, keyId: string): Point[] {
  const last = Math.floor(now / hourMs) * hourMs;
  const buckets = Array.from({ length: hours }, (_, i) => last - (hours - 1 - i) * hourMs);
  const used = new Map(hourlyUsage(tx, buckets[0], last, keyId).map((row) => [row.hour, row]));
  return buckets.map((hour) => {
    const [row, bucket] = [used.get(hour), timeText(hour)];
    if (!row) return { ...nothing, bucket };
    const { costMicro, requests, blocked, errors4xx, errors5xx, tokensIn, tokensOut, unmetered } = row;
    return { ...nothing, bucket, cost_micro: costMicro, requests, blocked, errors_4xx: errors4xx, errors_5xx: errors5xx, tokens_in: tokensIn, tokens_out: tokensOut, unmetered_requests: unmetered };
  });
}
