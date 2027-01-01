// Counts events for Prometheus. No metric carries content, a client address or anything an app chooses, such as a model or
// a path: the labels are key ids, upstream ids, status classes and kman's own error codes, which are few.
import type { Event } from "./event.ts";

export type Sample = { labels?: Record<string, string>; value: number };

// A metric that is read when it is scraped.
export type Metric = { name: string; help: string; type: "counter" | "gauge"; samples: () => Iterable<Sample> };

// Totals under the same labels.
class Totals {
  readonly #names: string[];
  readonly #rows = new Map<string, { labels: Record<string, string>; value: number }>();

  constructor(...names: string[]) {
    this.#names = names;
  }

  add(amount: number, ...values: string[]): void {
    const id = values.join(" "); // no value holds a space
    let row = this.#rows.get(id);
    if (!row) this.#rows.set(id, (row = { labels: Object.fromEntries(this.#names.map((name, i) => [name, values[i]])), value: 0 }));
    row.value += amount;
  }

  samples(scale = 1): Sample[] {
    return Array.from(this.#rows.values(), ({ labels, value }) => ({ labels, value: value / scale }));
  }
}

export class Metrics {
  readonly #requests = new Totals("key_id", "upstream_id", "status_class");
  readonly #blocked = new Totals("key_id", "code");
  readonly #tokens = new Totals("key_id", "type");
  readonly #micro = new Totals("key_id");
  readonly #unpriced = new Totals("key_id");

  count(events: readonly Event[]): void {
    for (const e of events) {
      if (e.kind === "blocked") {
        this.#blocked.add(1, e.keyId, e.blockedCode);
        continue;
      }
      this.#requests.add(1, e.keyId, e.upstreamId, statusClass(e.status));
      const tokens = { input: e.tokensIn, output: e.tokensOut, cached: e.tokensCached, cache_write: e.tokensCacheWrite, audio_input: e.tokensAudioIn, audio_output: e.tokensAudioOut };
      for (const [type, n] of Object.entries(tokens)) if (n > 0) this.#tokens.add(n, e.keyId, type);
      if (e.costMicro === undefined) this.#unpriced.add(1, e.keyId);
      else this.#micro.add(Number(e.costMicro), e.keyId);
    }
  }

  // The metrics in Prometheus's text format, with more after them.
  text(more: readonly Metric[]): string {
    const counted: Metric[] = [
      { name: "kman_requests_total", help: "Requests forwarded to an upstream, by key, upstream and the status the app was sent.", type: "counter", samples: () => this.#requests.samples() },
      { name: "kman_blocked_requests_total", help: "Requests kman refused, by key and error code.", type: "counter", samples: () => this.#blocked.samples() },
      { name: "kman_tokens_total", help: "Tokens reported by upstreams, by key and kind.", type: "counter", samples: () => this.#tokens.samples() },
      { name: "kman_cost_usd_total", help: "Cost of forwarded requests in US dollars, by key. Estimates are included.", type: "counter", samples: () => this.#micro.samples(1e6) },
      { name: "kman_unpriced_requests_total", help: "Forwarded requests whose cost is unknown, by key.", type: "counter", samples: () => this.#unpriced.samples() },
    ];
    return [...counted, ...more].map(written).join("");
  }
}

const statusClass = (status: number) => (status < 100 || status > 599 ? "none" : `${Math.trunc(status / 100)}xx`);

function written({ name, help, type, samples }: Metric): string {
  const lines = Array.from(samples(), ({ labels = {}, value }) => [labelText(labels), number(value)]).sort(([a], [b]) => (a < b ? -1 : 1));
  return [`# HELP ${name} ${help}\n# TYPE ${name} ${type}\n`, ...lines.map(([labels, value]) => `${name}${labels} ${value}\n`)].join("");
}

function labelText(labels: Record<string, string>): string {
  const names = Object.keys(labels).sort();
  if (names.length === 0) return "";
  const escape = (value: string) => value.replace(/[\\"]/g, "\\$&").replaceAll("\n", "\\n");
  return `{${names.map((name) => `${name}="${escape(labels[name])}"`).join(",")}}`;
}

// A number as Go's strconv writes it with the format g: with an exponent, of two digits at least, from 1e+06 on and below
// 0.0001.
function number(value: number): string {
  if (value === 0) return "0";
  const [digits, exponent] = value.toExponential().split("e");
  const power = Number(exponent);
  if (power >= -4 && power < 6) return String(value);
  return `${digits}e${power < 0 ? "-" : "+"}${String(Math.abs(power)).padStart(2, "0")}`;
}
