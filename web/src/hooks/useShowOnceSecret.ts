import { useCallback, useEffect, useState } from "react";

export interface UseShowOnceSecretResult<T> {
  value: T | null;
  present: (next: T) => void;
  clear: () => void;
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

  useEffect(() => {
    const handlePageHide = () => {
      setValue(null);
    };
    const handlePageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        setValue(null);
      }
    };
    window.addEventListener("pagehide", handlePageHide);
    window.addEventListener("pageshow", handlePageShow);
    window.addEventListener("beforeunload", handlePageHide);
    return () => {
      window.removeEventListener("pagehide", handlePageHide);
      window.removeEventListener("pageshow", handlePageShow);
      window.removeEventListener("beforeunload", handlePageHide);
    };
  }, []);

  return { value, present, clear };
}
