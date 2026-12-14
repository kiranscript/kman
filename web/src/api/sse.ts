import type { QueryClient } from "@tanstack/react-query";

export type StreamConnectionState = "connecting" | "live" | "paused" | "disconnected";

export interface StreamSubscriptionOptions {
  enabled: boolean;
  queryClient: QueryClient;
  onSessionEnded: () => void;
  onStatusChange?: (state: StreamConnectionState) => void;
}

export function subscribeUIStream(opts: StreamSubscriptionOptions): () => void {
  if (!opts.enabled || typeof EventSource === "undefined") {
    opts.onStatusChange?.("disconnected");
    return () => {};
  }

  let es: EventSource | null = null;
  let closedByClient = false;
  let invalidateTimer: number | null = null;

  const scheduleInvalidate = () => {
    if (invalidateTimer !== null) return;
    invalidateTimer = window.setTimeout(() => {
      invalidateTimer = null;
      void opts.queryClient.invalidateQueries();
    }, 80);
  };

  const closeStream = () => {
    if (es) {
      es.close();
      es = null;
    }
  };

  const connect = () => {
    if (closedByClient || document.hidden || es !== null) return;
    opts.onStatusChange?.("connecting");
    const source = new EventSource("/ui/api/stream");
    es = source;

    source.onopen = () => {
      if (es === source) {
        opts.onStatusChange?.("live");
      }
    };

    source.addEventListener("invalidate", () => {
      scheduleInvalidate();
    });

    source.addEventListener("session_ended", () => {
      closedByClient = true;
      closeStream();
      opts.onStatusChange?.("disconnected");
      opts.onSessionEnded();
    });

    source.onerror = () => {
      if (closedByClient) return;
      if (source.readyState === EventSource.CLOSED) {
        opts.onStatusChange?.("disconnected");
      } else {
        opts.onStatusChange?.("connecting");
      }
    };
  };

  const handleVisibility = () => {
    if (closedByClient) return;
    if (document.hidden) {
      closeStream();
      opts.onStatusChange?.("paused");
    } else {
      connect();
      scheduleInvalidate();
    }
  };

  document.addEventListener("visibilitychange", handleVisibility);
  if (document.hidden) {
    opts.onStatusChange?.("paused");
  } else {
    connect();
  }

  return () => {
    closedByClient = true;
    document.removeEventListener("visibilitychange", handleVisibility);
    if (invalidateTimer !== null) {
      window.clearTimeout(invalidateTimer);
      invalidateTimer = null;
    }
    closeStream();
    opts.onStatusChange?.("disconnected");
  };
}
