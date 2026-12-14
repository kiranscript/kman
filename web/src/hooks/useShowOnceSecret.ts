import { useCallback, useEffect, useRef, useState } from "react";

export interface UseShowOnceSecretResult<T> {
  value: T | null;
  present: (next: T) => void;
  clear: () => void;
}

/**
 * Runs `onClear` whenever the page is hidden, unloaded, or restored from the
 * browser bfcache (`pageshow` with `event.persisted === true`).
 */
export function useTransientSecretClear(onClear: () => void): void {
  const onClearRef = useRef(onClear);
  onClearRef.current = onClear;

  useEffect(() => {
    const handleUnloadOrHide = () => {
      onClearRef.current();
    };
    const handlePageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        onClearRef.current();
      }
    };
    window.addEventListener("pagehide", handleUnloadOrHide);
    window.addEventListener("pageshow", handlePageShow);
    window.addEventListener("beforeunload", handleUnloadOrHide);
    return () => {
      window.removeEventListener("pagehide", handleUnloadOrHide);
      window.removeEventListener("pageshow", handlePageShow);
      window.removeEventListener("beforeunload", handleUnloadOrHide);
    };
  }, []);
}

/**
 * Holds a show-once secret strictly in component state (never storage or URL)
 * and clears it automatically on pagehide, beforeunload, and bfcache pageshow.
 */
export function useShowOnceSecret<T>(
  initialValue: T | null = null,
): UseShowOnceSecretResult<T> {
  const [value, setValue] = useState<T | null>(initialValue);

  const clear = useCallback(() => {
    setValue(null);
  }, []);

  const present = useCallback((next: T) => {
    setValue(next);
  }, []);

  useTransientSecretClear(clear);

  return { value, present, clear };
}
