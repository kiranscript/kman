/**
 * Strict-CSP replacement for react-style-singleton (used by react-remove-scroll
 * inside Radix Dialog/Select). Instead of injecting <style> elements into <head>
 * at runtime (blocked by style-src 'self'), scroll-lock styling lives in the
 * compiled stylesheet (src/index.css) via body[data-scroll-locked].
 */
export function stylesheetSingleton() {
  return {
    add(_style?: string) {},
    remove() {},
  };
}

export function styleHookSingleton() {
  return function useNoopStyle(_styles?: string, _isDynamic?: boolean) {};
}

export function styleSingleton() {
  return function NoopStyleSheet(_props: { styles?: string; dynamic?: boolean }) {
    return null;
  };
}
