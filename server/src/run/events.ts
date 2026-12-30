// What the control thread does with the events that the gateway thread sends: it saves and counts them, and hands them on to
// the live streams.
import type { Alerts } from "../alerts/alerts.ts";
import { Bus } from "../events/bus.ts";
import type { Event } from "../events/event.ts";
import { Metrics, type Metric } from "../events/metrics.ts";
import { Writer } from "../events/writer.ts";
import { addEvents } from "../store/events.ts";
import type { NewPlace } from "../store/places.ts";
import type { Store } from "../store/store.ts";
import type { Tx } from "../store/tx.ts";
import type { Logger } from "../token/log.ts";
import type { Batch } from "./outbox.ts";

// Is told of each batch in the transaction that stores it, so that what it writes is kept with the events or not at all: a
// place is new to its key exactly once. When it throws, the batch is tried again. It must be quick.
export type Observer = {
  observe: (tx: Tx, events: readonly Event[], fresh: readonly NewPlace[]) => void;
  committed?: () => void; // called once the transaction has committed
};

export class EventPipeline {
  readonly bus: Bus;
  readonly #writer: Writer;
  readonly #metrics = new Metrics();
  // Canary uses (#314) commit via the priority lane (alerts.urgent -> detect.Engine.raise).
  // TODO(#315): add an observer here for new locations (from fresh) and retired secrets (from rotatedAt),
  // calling engine.afterCommit() in committed().
  readonly #observers: readonly Observer[];
  #sent: Omit<Batch, "events" | "last"> = { dropped: 0, droppedPriority: 0, waiting: 0 };

  constructor(store: Store, log: Logger, alerts: Pick<Alerts, "urgent" | "refusals">, observers: readonly Observer[] = []) {
    this.#observers = observers;
    this.bus = new Bus(log);
    this.#writer = new Writer((events) => this.#save(store, events), log);
    this.bus.listen("store", (events) => this.#writer.add(events));
    this.bus.listen("metrics", (events) => this.#metrics.count(events));
    this.bus.listen("alerts", alerts.urgent);
    this.bus.listen("credential-warnings", alerts.refusals);
  }

  take({ events, last, ...sent }: Batch): void {
    this.#sent = sent;
    this.bus.emit(events);
    if (last) this.#writer.finish();
  }

  #save(store: Store, events: readonly Event[]): void {
    store.do((tx) => {
      const fresh = addEvents(tx, events);
      for (const { observe } of this.#observers) observe(tx, events, fresh);
    });
    for (const { committed } of this.#observers) committed?.();
  }

  // What was counted, as Prometheus reads it, with more metrics after it.
  metrics(more: readonly Metric[]): string {
    const counter = (name: string, help: string, value: number): Metric => ({ name, help, type: "counter", samples: () => [{ value }] });
    const { written, failures, lost } = this.#writer;
    return this.#metrics.text([
      {
        name: "kman_events_dropped_total", help: "Events dropped because a queue lane was full.", type: "counter",
        samples: () => [{ labels: { lane: "ordinary" }, value: this.#sent.dropped }, { labels: { lane: "priority" }, value: this.#sent.droppedPriority }],
      },
      { name: "kman_event_queue_depth", help: "Events waiting to be fanned out.", type: "gauge", samples: () => [{ value: this.#sent.waiting }] },
      {
        name: "kman_event_subscriber_dropped_total", help: "Events a subscriber did not take because it was behind.", type: "counter",
        samples: () => Array.from(this.bus.dropped, ([subscriber, value]) => ({ labels: { subscriber }, value })),
      },
      counter("kman_events_written_total", "Events saved to the store.", written),
      counter("kman_event_write_failures_total", "Writes to the store that failed and will be retried.", failures),
      counter("kman_events_lost_total", "Events given up because the store could not be written to.", lost),
      ...more,
    ]);
  }

  close(): void {
    this.#writer.stop();
  }

  // Drops unsaved pre-restore events after a database swap.
  clearPending(): void {
    this.#writer.clearPending();
  }
}
