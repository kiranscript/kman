import {
  Activity,
  AlertTriangle,
  Bell,
  Coins,
  FileSearch,
  Globe,
  KeyRound,
  LayoutDashboard,
  LogOut,
  Moon,
  Server,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Sun,
} from "lucide-react";
import { NavLink, Outlet, useNavigate } from "react-router-dom";
import { useAuth } from "../auth/AuthProvider.tsx";
import { cn } from "../lib/cn.ts";
import { Badge } from "./ui/alert.tsx";
import { Button } from "./ui/button.tsx";

const navItems = [
  { to: "/", label: "Overview", icon: LayoutDashboard, end: true },
  { to: "/keys", label: "Virtual Keys", icon: KeyRound, end: false },
  { to: "/canaries", label: "Canary Keys", icon: ShieldAlert, end: false },
  { to: "/known-sources", label: "Known Sources", icon: Globe, end: false },
  { to: "/feed", label: "Live Feed", icon: Activity, end: false },
  { to: "/audit", label: "Audit Log", icon: FileSearch, end: false },
  { to: "/alerts", label: "Alert Channels", icon: Bell, end: false },
  { to: "/upstreams", label: "Upstreams", icon: Server, end: false },
  { to: "/pricing", label: "Pricing", icon: Coins, end: false },
  { to: "/exposure", label: "Exposure", icon: AlertTriangle, end: false },
  { to: "/settings", label: "Settings", icon: Settings, end: false },
] as const;

export function AppShell() {
  const { demo, streamState, theme, toggleTheme, session, logout } = useAuth();
  const navigate = useNavigate();

  const isElevated = Boolean(
    session?.elevated_until && Date.parse(session.elevated_until) > Date.now(),
  );

  const streamBadgeVariant =
    streamState === "live"
      ? "success"
      : streamState === "paused" || streamState === "connecting"
        ? "warn"
        : "neutral";

  const handleLogout = async () => {
    await logout();
    navigate("/login", { replace: true });
  };

  return (
    <div className="min-h-screen flex flex-col bg-[var(--bg)] text-[var(--fg)]">
      {demo && (
        <div
          data-testid="demo-banner"
          className="border-b border-[var(--warn)]/40 bg-[var(--warn-bg)] px-4 py-2 text-xs font-medium text-[var(--fg)] flex items-center justify-center gap-2"
        >
          <AlertTriangle className="h-4 w-4 text-[var(--warn)] shrink-0" aria-hidden="true" />
          <span>
            DEMO MODE — Throwaway install with simulated traffic and incidents. Nothing leaves this
            machine.
          </span>
        </div>
      )}

      <div className="flex flex-1 min-h-0">
        <aside className="w-60 shrink-0 border-r border-[var(--border)] bg-[var(--card)] flex flex-col justify-between p-4">
          <div className="space-y-6">
            <div className="flex items-center justify-between px-2">
              <div className="flex items-center gap-2.5">
                <img src="/ui/icon.svg" alt="kman" className="h-6 w-6 rounded" />
                <span className="text-base font-bold tracking-tight">kman</span>
              </div>
              <Button
                variant="ghost"
                size="sm"
                onClick={toggleTheme}
                aria-label={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
                title={theme === "dark" ? "Light mode" : "Dark mode"}
              >
                {theme === "dark" ? (
                  <Sun className="h-4 w-4" aria-hidden="true" />
                ) : (
                  <Moon className="h-4 w-4" aria-hidden="true" />
                )}
              </Button>
            </div>

            <nav aria-label="Primary navigation" className="space-y-1">
              {navItems.map((item) => {
                const Icon = item.icon;
                return (
                  <NavLink
                    key={item.to}
                    to={item.to}
                    end={item.end}
                    className={({ isActive }) =>
                      cn(
                        "flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm font-medium transition-colors",
                        isActive
                          ? "bg-[var(--accent)] text-[var(--accent-fg)]"
                          : "text-[var(--muted-fg)] hover:bg-[var(--muted)] hover:text-[var(--fg)]",
                      )
                    }
                  >
                    <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                    <span>{item.label}</span>
                  </NavLink>
                );
              })}
            </nav>
          </div>

          <div className="space-y-3 border-t border-[var(--border)] pt-4">
            <div className="flex flex-wrap items-center gap-1.5 px-1">
              <Badge variant={streamBadgeVariant} data-testid="sse-status">
                Stream: {streamState}
              </Badge>
              {isElevated && (
                <Badge variant="accent" data-testid="step-up-badge">
                  <ShieldCheck className="h-3 w-3" aria-hidden="true" />
                  Elevated
                </Badge>
              )}
            </div>
            <Button
              variant="outline"
              size="sm"
              className="w-full justify-start"
              onClick={() => void handleLogout()}
            >
              <LogOut className="h-4 w-4" aria-hidden="true" />
              <span>Sign out</span>
            </Button>
          </div>
        </aside>

        <main className="flex-1 min-w-0 overflow-y-auto p-6">
          <div className="mx-auto max-w-6xl">
            <Outlet />
          </div>
        </main>
      </div>
    </div>
  );
}
