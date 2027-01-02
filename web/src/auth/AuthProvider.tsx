import { useQueryClient } from "@tanstack/react-query";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createApiClient, type ApiClient, type AuthChallengeHandler } from "../api/client.ts";
import { subscribeUIStream, type StreamConnectionState } from "../api/sse.ts";
import type {
  AuthStatusResponse,
  BrowserSession,
  CreatedBrowserSession,
} from "../api/types.ts";

export type ThemeMode = "light" | "dark";

interface PendingChallenge {
  resolve: (ok: boolean) => void;
  promise: Promise<boolean>;
}

interface AuthContextValue {
  api: ApiClient;
  loading: boolean;
  needsSetup: boolean;
  authenticated: boolean;
  signedOutExplicitly: boolean;
  demo: boolean;
  session: BrowserSession | null;
  streamState: StreamConnectionState;
  theme: ThemeMode;
  toggleTheme: () => void;
  reauthOpen: boolean;
  stepUpOpen: boolean;
  resolveReauthWithLogin: (password: string, remember: boolean) => Promise<void>;
  cancelReauth: () => void;
  resolveStepUpWithPassword: (password: string) => Promise<void>;
  cancelStepUp: () => void;
  refreshStatus: () => Promise<AuthStatusResponse>;
  applyAuthenticatedSession: (session: BrowserSession) => void;
  loginDemo: () => Promise<void>;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

const THEME_STORAGE_KEY = "kman_ui_theme";

function readInitialTheme(): ThemeMode {
  try {
    const saved = window.localStorage?.getItem(THEME_STORAGE_KEY);
    if (saved === "dark" || saved === "light") {
      return saved;
    }
  } catch {
    // Ignore restricted storage environments.
  }
  try {
    if (window.matchMedia?.("(prefers-color-scheme: dark)").matches) {
      return "dark";
    }
  } catch {
    // Ignore environments without matchMedia.
  }
  return "light";
}

export function AuthProvider({
  children,
  fetchFn,
  disableSSE = false,
}: {
  children: ReactNode;
  fetchFn?: typeof fetch;
  disableSSE?: boolean;
}) {
  const queryClient = useQueryClient();
  const [loading, setLoading] = useState(true);
  const [needsSetup, setNeedsSetup] = useState(false);
  const [authenticated, setAuthenticated] = useState(false);
  const [signedOutExplicitly, setSignedOutExplicitly] = useState(false);
  const [demo, setDemo] = useState(false);
  const [session, setSession] = useState<BrowserSession | null>(null);
  const [streamState, setStreamState] = useState<StreamConnectionState>("disconnected");
  const [theme, setTheme] = useState<ThemeMode>(readInitialTheme);
  const [reauthOpen, setReauthOpen] = useState(false);
  const [stepUpOpen, setStepUpOpen] = useState(false);

  const reauthPendingRef = useRef<PendingChallenge | null>(null);
  const stepUpPendingRef = useRef<PendingChallenge | null>(null);
  const loggingOutRef = useRef(false);
  const authenticatedRef = useRef(false);
  const sseCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark");
  }, [theme]);

  // Until the operator picks a theme, follow the system setting as it changes.
  useEffect(() => {
    let saved: string | null = null;
    try {
      saved = window.localStorage?.getItem(THEME_STORAGE_KEY) ?? null;
    } catch {
      // Ignore restricted storage environments.
    }
    if (saved === "dark" || saved === "light") return;
    const media = window.matchMedia?.("(prefers-color-scheme: dark)");
    if (!media) return;
    const onChange = (e: MediaQueryListEvent) => setTheme(e.matches ? "dark" : "light");
    media.addEventListener?.("change", onChange);
    return () => media.removeEventListener?.("change", onChange);
  }, []);

  const toggleTheme = useCallback(() => {
    setTheme((prev) => {
      const next = prev === "dark" ? "light" : "dark";
      try {
        // Only an explicit choice is remembered.
        window.localStorage?.setItem(THEME_STORAGE_KEY, next);
      } catch {
        // Non-secret preference only.
      }
      return next;
    });
  }, []);

  const requireReauth = useCallback(() => {
    if (loggingOutRef.current || !authenticatedRef.current) {
      return Promise.resolve(false);
    }
    if (reauthPendingRef.current) {
      return reauthPendingRef.current.promise;
    }
    let resolveFn!: (ok: boolean) => void;
    const promise = new Promise<boolean>((resolve) => {
      resolveFn = resolve;
    });
    reauthPendingRef.current = { resolve: resolveFn, promise };
    setStepUpOpen(false);
    setReauthOpen(true);
    return promise;
  }, []);

  const requireStepUp = useCallback(() => {
    if (loggingOutRef.current || !authenticatedRef.current) {
      return Promise.resolve(false);
    }
    if (stepUpPendingRef.current) {
      return stepUpPendingRef.current.promise;
    }
    let resolveFn!: (ok: boolean) => void;
    const promise = new Promise<boolean>((resolve) => {
      resolveFn = resolve;
    });
    stepUpPendingRef.current = { resolve: resolveFn, promise };
    setStepUpOpen(true);
    return promise;
  }, []);

  const challengeHandler = useMemo<AuthChallengeHandler>(
    () => ({ requireReauth, requireStepUp }),
    [requireReauth, requireStepUp],
  );

  const api = useMemo(
    () => createApiClient({ fetchFn, challenge: challengeHandler }),
    [fetchFn, challengeHandler],
  );

  const refreshStatus = useCallback(async () => {
    const status = await api.fetchJson<AuthStatusResponse>("/ui/api/auth/status");
    authenticatedRef.current = status.authenticated;
    setNeedsSetup(status.needs_setup);
    setAuthenticated(status.authenticated);
    setDemo(Boolean(status.demo));
    setSession(status.session ?? null);
    return status;
  }, [api]);

  const applyAuthenticatedSession = useCallback((nextSession: BrowserSession) => {
    authenticatedRef.current = true;
    setNeedsSetup(false);
    setAuthenticated(true);
    setSignedOutExplicitly(false);
    setSession(nextSession);
  }, []);

  const loginDemo = useCallback(async () => {
    const created = await api.fetchJson<CreatedBrowserSession>("/ui/api/auth/demo", {
      method: "POST",
    });
    applyAuthenticatedSession(created.session);
  }, [api, applyAuthenticatedSession]);

  useEffect(() => {
    let active = true;
    void refreshStatus()
      .then(async (status) => {
        if (!active || !status.demo || status.needs_setup || status.authenticated) {
          return;
        }
        try {
          const created = await api.fetchJson<CreatedBrowserSession>("/ui/api/auth/demo", {
            method: "POST",
          });
          if (!active) return;
          applyAuthenticatedSession(created.session);
        } catch {
          // Leave sign-in screen available if demo session creation fails.
        }
      })
      .catch(() => {
        // Leave default state if status request fails.
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [api, applyAuthenticatedSession, refreshStatus]);

  useEffect(() => {
    if (disableSSE || !authenticated) {
      sseCleanupRef.current = null;
      setStreamState("disconnected");
      return;
    }
    const stop = subscribeUIStream({
      enabled: true,
      queryClient,
      onStatusChange: setStreamState,
      onSessionEnded: () => {
        if (loggingOutRef.current || !authenticatedRef.current) return;
        setSession(null);
        void requireReauth();
      },
    });
    sseCleanupRef.current = stop;
    return () => {
      if (sseCleanupRef.current === stop) {
        sseCleanupRef.current = null;
      }
      stop();
    };
  }, [authenticated, disableSSE, queryClient, requireReauth]);

  const resolveReauthWithLogin = useCallback(
    async (password: string, remember: boolean) => {
      const created = await api.fetchJson<CreatedBrowserSession>("/ui/api/auth/login", {
        method: "POST",
        body: JSON.stringify({ password, remember }),
      });
      authenticatedRef.current = true;
      setNeedsSetup(false);
      setAuthenticated(true);
      setSignedOutExplicitly(false);
      setSession(created.session);
      setReauthOpen(false);
      const pending = reauthPendingRef.current;
      reauthPendingRef.current = null;
      pending?.resolve(true);
      void queryClient.invalidateQueries();
    },
    [api, queryClient],
  );

  const cancelReauth = useCallback(() => {
    authenticatedRef.current = false;
    setReauthOpen(false);
    setAuthenticated(false);
    setSession(null);
    const pending = reauthPendingRef.current;
    reauthPendingRef.current = null;
    pending?.resolve(false);
  }, []);

  const resolveStepUpWithPassword = useCallback(
    async (password: string) => {
      const res = await api.fetchJson<{ session: BrowserSession }>("/ui/api/auth/step-up", {
        method: "POST",
        body: JSON.stringify({ password }),
      });
      setSession(res.session);
      setStepUpOpen(false);
      const pending = stepUpPendingRef.current;
      stepUpPendingRef.current = null;
      pending?.resolve(true);
    },
    [api],
  );

  const cancelStepUp = useCallback(() => {
    setStepUpOpen(false);
    const pending = stepUpPendingRef.current;
    stepUpPendingRef.current = null;
    pending?.resolve(false);
  }, []);

  const logout = useCallback(async () => {
    loggingOutRef.current = true;
    authenticatedRef.current = false;
    sseCleanupRef.current?.();
    sseCleanupRef.current = null;
    void queryClient.cancelQueries();
    try {
      await api.fetchJson("/ui/api/auth/logout", { method: "POST" });
    } finally {
      setSignedOutExplicitly(true);
      setAuthenticated(false);
      setSession(null);
      setReauthOpen(false);
      setStepUpOpen(false);
      reauthPendingRef.current?.resolve(false);
      reauthPendingRef.current = null;
      stepUpPendingRef.current?.resolve(false);
      stepUpPendingRef.current = null;
      queryClient.clear();
      loggingOutRef.current = false;
    }
  }, [api, queryClient]);

  const value = useMemo<AuthContextValue>(
    () => ({
      api,
      loading,
      needsSetup,
      authenticated,
      signedOutExplicitly,
      demo,
      session,
      streamState,
      theme,
      toggleTheme,
      reauthOpen,
      stepUpOpen,
      resolveReauthWithLogin,
      cancelReauth,
      resolveStepUpWithPassword,
      cancelStepUp,
      refreshStatus,
      applyAuthenticatedSession,
      loginDemo,
      logout,
    }),
    [
      api,
      loading,
      needsSetup,
      authenticated,
      signedOutExplicitly,
      demo,
      session,
      streamState,
      theme,
      toggleTheme,
      reauthOpen,
      stepUpOpen,
      resolveReauthWithLogin,
      cancelReauth,
      resolveStepUpWithPassword,
      cancelStepUp,
      refreshStatus,
      applyAuthenticatedSession,
      loginDemo,
      logout,
    ],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useOptionalAuth(): AuthContextValue | null {
  return useContext(AuthContext);
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error("useAuth must be used inside AuthProvider");
  }
  return ctx;
}
