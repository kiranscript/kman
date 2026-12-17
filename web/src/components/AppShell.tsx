import * as DialogPrimitive from "@radix-ui/react-dialog";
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
  Menu,
  Moon,
  Server,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Sun,
  X,
  type LucideIcon,
} from "lucide-react";
import { useEffect, useState } from "react";
import { NavLink, Outlet, useLocation, useNavigate } from "react-router-dom";
import { useAuth } from "../auth/AuthProvider.tsx";
import { useOpenIncidents } from "../hooks/useOpenIncidents.ts";
import { cn } from "../lib/cn.ts";
import { Badge } from "./ui/alert.tsx";
import { Button } from "./ui/button.tsx";

interface NavItem {
  to: string;
  label: string;
  icon: LucideIcon;
  end: boolean;
  /** Extra path prefixes that count as this item being active, e.g. incident pages under Overview. */
  alsoActive?: readonly string[];
}

const navGroups: ReadonlyArray<{ label: string; items: readonly NavItem[] }> = [
  {
    label: "Monitor",
    items: [
      { to: "/", label: "Overview", icon: LayoutDashboard, end: true, alsoActive: ["/incidents/"] },
      { to: "/feed", label: "Live Feed", icon: Activity, end: false },
      { to: "/exposure", label: "Exposure", icon: AlertTriangle, end: false },
      { to: "/audit", label: "Audit Log", icon: FileSearch, end: false },
    ],
  },
  {
    label: "Keys",
    items: [
      { to: "/keys", label: "Virtual Keys", icon: KeyRound, end: false },
      { to: "/canaries", label: "Canary Keys", icon: ShieldAlert, end: false },
      { to: "/known-sources", label: "Known Sources", icon: Globe, end: false },
    ],
  },
  {
    label: "Configure",
    items: [
      { to: "/alerts", label: "Alert Channels", icon: Bell, end: false },
      { to: "/upstreams", label: "Upstreams", icon: Server, end: false },
      { to: "/pricing", label: "Pricing", icon: Coins, end: false },
      { to: "/settings", label: "Settings", icon: Settings, end: false },
    ],
  },
];

function useOpenIncidentCount(): { count: number; more: boolean } | null {
  const open = useOpenIncidents();
  if (!open) return null;
  return { count: open.incidents.length, more: open.more };
}

function NavLinks({ onNavigate }: { onNavigate?: () => void }) {
  const { pathname } = useLocation();
  const openIncidents = useOpenIncidentCount();

  return (
    <nav aria-label="Primary navigation" className="space-y-5">
      {navGroups.map((group) => (
        <div key={group.label} className="space-y-1">
          <p className="px-2.5 text-[11px] font-semibold uppercase tracking-wider text-[var(--muted-fg)]">
            {group.label}
          </p>
          {group.items.map((item) => {
            const Icon = item.icon;
            const extraActive = item.alsoActive?.some((p) => pathname.startsWith(p)) ?? false;
            const showIncidents = item.to === "/" && openIncidents && openIncidents.count > 0;
            return (
              <NavLink
                key={item.to}
                to={item.to}
                end={item.end}
                onClick={onNavigate}
                className={({ isActive }) =>
                  cn(
                    "flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]",
                    isActive || extraActive
                      ? "bg-[var(--accent)] text-[var(--accent-fg)]"
                      : "text-[var(--muted-fg)] hover:bg-[var(--muted)] hover:text-[var(--fg)]",
                  )
                }
              >
                <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span className="flex-1">{item.label}</span>
                {showIncidents && (
                  <span
                    data-testid="nav-open-incidents"
                    className="rounded-full bg-[var(--danger-solid)] px-1.5 py-0.5 text-[11px] font-semibold leading-none text-white tabular-nums"
                    aria-label={`${openIncidents.count}${openIncidents.more ? "+" : ""} open incidents`}
                  >
                    {openIncidents.count}
                    {openIncidents.more ? "+" : ""}
                  </span>
                )}
              </NavLink>
            );
          })}
        </div>
      ))}
    </nav>
  );
}

function ThemeToggle() {
  const { theme, toggleTheme } = useAuth();
  return (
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
  );
}

function Brand() {
  return (
    <div className="flex items-center gap-2.5">
      <img src="/ui/icon.svg" alt="" className="h-6 w-6 rounded" />
      <span className="text-base font-bold tracking-tight">kman</span>
    </div>
  );
}

function SessionFooter({ onSignOut }: { onSignOut: () => void }) {
  const { streamState, session } = useAuth();
  const isElevated = Boolean(
    session?.elevated_until && Date.parse(session.elevated_until) > Date.now(),
  );
  const streamBadgeVariant =
    streamState === "live"
      ? "success"
      : streamState === "paused" || streamState === "connecting"
        ? "warn"
        : "neutral";

  return (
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
      <Button variant="outline" size="sm" className="w-full justify-start" onClick={onSignOut}>
        <LogOut className="h-4 w-4" aria-hidden="true" />
        <span>Sign out</span>
      </Button>
    </div>
  );
}

export function AppShell() {
  const { demo, logout } = useAuth();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const [menuOpen, setMenuOpen] = useState(false);
  const openIncidents = useOpenIncidentCount();

  // Close the phone menu whenever the route changes (including back/forward).
  useEffect(() => {
    setMenuOpen(false);
  }, [pathname]);

  const handleLogout = async () => {
    await logout();
    navigate("/login", { replace: true });
  };

  return (
    <div className="min-h-screen flex flex-col bg-[var(--bg)] text-[var(--fg)]">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-[60] focus:rounded-md focus:bg-[var(--accent)] focus:px-3 focus:py-2 focus:text-sm focus:font-medium focus:text-[var(--accent-fg)]"
      >
        Skip to content
      </a>

      <div className="flex flex-1">
        {/* Desktop sidebar: stays in view while the page scrolls */}
        <aside className="hidden lg:flex sticky top-0 h-screen w-60 shrink-0 flex-col justify-between overflow-y-auto border-r border-[var(--border)] bg-[var(--card)] p-4">
          <div className="space-y-6">
            <div className="flex items-center justify-between px-2">
              <Brand />
              <ThemeToggle />
            </div>
            <NavLinks />
          </div>
          <div className="pt-6">
            <SessionFooter onSignOut={() => void handleLogout()} />
          </div>
        </aside>

        <div className="flex min-w-0 flex-1 flex-col">
        {/* Phone and tablet top bar */}
        <header data-app-topbar className="sticky top-0 z-40 flex items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--card)] px-4 py-2.5 lg:hidden">
          <DialogPrimitive.Root open={menuOpen} onOpenChange={setMenuOpen}>
            <DialogPrimitive.Trigger asChild>
              <Button variant="ghost" size="sm" aria-label={
                  openIncidents && openIncidents.count > 0
                    ? `Open menu (${openIncidents.count}${openIncidents.more ? "+" : ""} open incidents)`
                    : "Open menu"
                } data-testid="mobile-menu-button">
                <span className="relative inline-flex">
                  <Menu className="h-5 w-5" aria-hidden="true" />
                  {openIncidents && openIncidents.count > 0 && (
                    <span
                      data-testid="mobile-menu-incident-dot"
                      className="absolute -right-1.5 -top-1.5 min-w-4 rounded-full bg-[var(--danger-solid)] px-1 text-center text-[10px] font-semibold leading-4 text-white tabular-nums"
                    >
                      {openIncidents.count}
                      {openIncidents.more ? "+" : ""}
                    </span>
                  )}
                </span>
              </Button>
            </DialogPrimitive.Trigger>
            <DialogPrimitive.Portal>
              <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-xs lg:hidden" />
              <DialogPrimitive.Content
                data-testid="mobile-menu"
                className="fixed inset-y-0 left-0 z-50 flex w-72 max-w-[85vw] flex-col justify-between overflow-y-auto border-r border-[var(--border)] bg-[var(--card)] p-4 shadow-xl focus:outline-none lg:hidden"
              >
                <div className="space-y-6">
                  <div className="flex items-center justify-between px-2">
                    <DialogPrimitive.Title asChild>
                      <div>
                        <Brand />
                      </div>
                    </DialogPrimitive.Title>
                    <DialogPrimitive.Description className="sr-only">
                      Dashboard navigation
                    </DialogPrimitive.Description>
                    <div className="flex items-center gap-1">
                      <ThemeToggle />
                      <DialogPrimitive.Close asChild>
                        <Button variant="ghost" size="sm" aria-label="Close menu">
                          <X className="h-4 w-4" aria-hidden="true" />
                        </Button>
                      </DialogPrimitive.Close>
                    </div>
                  </div>
                  <NavLinks onNavigate={() => setMenuOpen(false)} />
                </div>
                <div className="pt-6">
                  <SessionFooter onSignOut={() => void handleLogout()} />
                </div>
              </DialogPrimitive.Content>
            </DialogPrimitive.Portal>
          </DialogPrimitive.Root>
          <Brand />
          <ThemeToggle />
        </header>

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

          <main id="main-content" tabIndex={-1} className="flex-1 min-w-0 p-4 sm:p-6 focus:outline-none">
            <div className="mx-auto max-w-6xl">
              <Outlet />
            </div>
          </main>
        </div>
      </div>
    </div>
  );
}
