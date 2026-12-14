import { KeyRound } from "lucide-react";
import { Navigate, Route, Routes, useLocation } from "react-router-dom";
import { AuthProvider, useAuth } from "./auth/AuthProvider.tsx";
import { AppShell } from "./components/AppShell.tsx";
import { AuthOverlays } from "./components/AuthOverlays.tsx";
import { Alert } from "./components/ui/alert.tsx";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "./components/ui/card.tsx";
import { AlertsPage } from "./pages/AlertsPage.tsx";
import { AuditPage } from "./pages/AuditPage.tsx";
import { CanariesPage } from "./pages/CanariesPage.tsx";
import { ExposurePage } from "./pages/ExposurePage.tsx";
import { FeedPage } from "./pages/FeedPage.tsx";
import { IncidentDetailPage } from "./pages/IncidentDetailPage.tsx";
import { KeyDetailPage } from "./pages/KeyDetailPage.tsx";
import { KeysPage } from "./pages/KeysPage.tsx";
import { KnownSourcesPage } from "./pages/KnownSourcesPage.tsx";
import { LoginPage } from "./pages/LoginPage.tsx";
import { OverviewPage } from "./pages/OverviewPage.tsx";
import { PricingPage } from "./pages/PricingPage.tsx";
import { SettingsPage } from "./pages/SettingsPage.tsx";
import { SetupWizardPage } from "./pages/SetupWizardPage.tsx";
import { UpstreamsPage } from "./pages/UpstreamsPage.tsx";

function ProtectedRoutes() {
  const { loading, needsSetup, authenticated, signedOutExplicitly } = useAuth();
  const location = useLocation();

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[var(--bg)] text-sm text-[var(--muted-fg)]">
        Loading kman dashboard…
      </div>
    );
  }

  if (needsSetup) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[var(--bg)] p-4">
        <Card className="w-full max-w-md">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <KeyRound className="h-5 w-5 text-[var(--accent)]" aria-hidden="true" />
              <span>Initial setup required</span>
            </CardTitle>
            <CardDescription>
              Open the one-time setup link printed when kman started to configure your operator
              password and first virtual key.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Alert variant="warn">
              Look for <code>dashboard setup required</code> in the kman server output and open the{" "}
              <code>/ui/setup/...</code> URL in this browser.
            </Alert>
          </CardContent>
        </Card>
      </div>
    );
  }

  if (!authenticated) {
    if (signedOutExplicitly) {
      return <Navigate to="/login" replace />;
    }
    const target = `/ui${location.pathname}${location.search}`;
    return <Navigate to={`/login?next=${encodeURIComponent(target)}`} replace />;
  }

  return <AppShell />;
}

export function App() {
  return (
    <AuthProvider>
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route path="/setup/:token" element={<SetupWizardPage />} />
        <Route element={<ProtectedRoutes />}>
          <Route index element={<OverviewPage />} />
          <Route path="incidents/:id" element={<IncidentDetailPage />} />
          <Route path="keys" element={<KeysPage />} />
          <Route path="keys/:id" element={<KeyDetailPage />} />
          <Route path="canaries" element={<CanariesPage />} />
          <Route path="known-sources" element={<KnownSourcesPage />} />
          <Route path="feed" element={<FeedPage />} />
          <Route path="audit" element={<AuditPage />} />
          <Route path="alerts" element={<AlertsPage />} />
          <Route path="upstreams" element={<UpstreamsPage />} />
          <Route path="pricing" element={<PricingPage />} />
          <Route path="exposure" element={<ExposurePage />} />
          <Route path="settings" element={<SettingsPage />} />
          <Route path="settings/:tab" element={<SettingsPage />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      </Routes>
      <AuthOverlays />
    </AuthProvider>
  );
}
