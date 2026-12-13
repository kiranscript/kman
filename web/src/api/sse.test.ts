import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { subscribeUIStream, type StreamConnectionState } from "./sse.ts";

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;

  readonly url: string;
  readyState = FakeEventSource.CONNECTING;
  closed = false;
  onopen: ((ev: Event) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  private listeners = new Map<string, Array<(ev: MessageEvent) => void>>();

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, cb: (ev: MessageEvent) => void) {
    const arr = this.listeners.get(type) ?? [];
    arr.push(cb);
    this.listeners.set(type, arr);
  }

  emitOpen() {
    this.readyState = FakeEventSource.OPEN;
    this.onopen?.(new Event("open"));
  }

  emitEvent(type: string, data = "{}") {
    for (const cb of this.listeners.get(type) ?? []) {
      cb(new MessageEvent(type, { data }));
    }
  }

  close() {
    this.readyState = FakeEventSource.CLOSED;
    this.closed = true;
  }
}

describe("subscribeUIStream", () => {
  it("pauses on hidden tabs, resumes on visible, invalidates queries, and closes on session_ended", async () => {
    vi.useFakeTimers();
    FakeEventSource.instances = [];
    const origES = globalThis.EventSource;
    Object.defineProperty(globalThis, "EventSource", {
      configurable: true,
      writable: true,
      value: FakeEventSource,
    });

    let hidden = false;
    Object.defineProperty(document, "hidden", {
      configurable: true,
      get: () => hidden,
    });

    const qc = new QueryClient();
    const invalidateSpy = vi.spyOn(qc, "invalidateQueries").mockResolvedValue(undefined);
    const states: StreamConnectionState[] = [];
    const onSessionEnded = vi.fn();

    const stop = subscribeUIStream({
      enabled: true,
      queryClient: qc,
      onStatusChange: (s) => states.push(s),
      onSessionEnded,
    });

    try {
      expect(FakeEventSource.instances).toHaveLength(1);
      const first = FakeEventSource.instances[0]!;
      first.emitOpen();
      expect(states.at(-1)).toBe("live");

      first.emitEvent("invalidate");
      vi.advanceTimersByTime(100);
      expect(invalidateSpy).toHaveBeenCalledTimes(1);

      hidden = true;
      document.dispatchEvent(new Event("visibilitychange"));
      expect(first.closed).toBe(true);
      expect(states.at(-1)).toBe("paused");

      hidden = false;
      document.dispatchEvent(new Event("visibilitychange"));
      expect(FakeEventSource.instances).toHaveLength(2);
      const second = FakeEventSource.instances[1]!;
      second.emitOpen();
      vi.advanceTimersByTime(100);
      expect(invalidateSpy).toHaveBeenCalledTimes(2);

      second.emitEvent("session_ended", '{"reason":"revoked"}');
      expect(second.closed).toBe(true);
      expect(onSessionEnded).toHaveBeenCalledTimes(1);
      expect(states.at(-1)).toBe("disconnected");
    } finally {
      stop();
      vi.useRealTimers();
      Object.defineProperty(globalThis, "EventSource", {
        configurable: true,
        writable: true,
        value: origES,
      });
    }
  });
});
