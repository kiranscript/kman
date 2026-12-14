import { useEffect, useState } from "react";

/**
 * Tracks a per-second rate-limit retry countdown (in seconds), ticking down
 * cleanly to zero when initialized with a positive Retry-After duration.
 */
export function useRetryCountdown() {
  const [retryRemaining, setRetryRemaining] = useState(0);

  useEffect(() => {
    if (retryRemaining <= 0) return;
    const timer = window.setInterval(() => {
      setRetryRemaining((s) => (s > 1 ? s - 1 : 0));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [retryRemaining]);

  return [retryRemaining, setRetryRemaining] as const;
}
