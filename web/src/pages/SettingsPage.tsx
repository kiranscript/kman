import { useNavigate, useParams } from "react-router-dom";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../components/ui/tabs.tsx";
import { AdminTokensTab } from "./settings/AdminTokensTab.tsx";
import { GeneralSettingsTab } from "./settings/GeneralSettingsTab.tsx";
import { GeoIPTab } from "./settings/GeoIPTab.tsx";
import { MaintenanceTab } from "./settings/MaintenanceTab.tsx";
import { SecuritySessionsTab } from "./settings/SecuritySessionsTab.tsx";

const validTabs = new Set(["general", "tokens", "security", "geoip", "maintenance"]);

export function SettingsPage() {
  const { tab = "general" } = useParams();
  const navigate = useNavigate();
  const activeTab = validTabs.has(tab) ? tab : "general";

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">Settings</h1>
        <p className="text-sm text-[var(--muted-fg)]">
          Manage install settings, API tokens, operator password, active sessions, GeoIP, and backups.
        </p>
      </div>

      <Tabs
        value={activeTab}
        onValueChange={(next) => {
          navigate(next === "general" ? "/settings" : `/settings/${next}`);
        }}
      >
        <TabsList>
          <TabsTrigger value="general">General</TabsTrigger>
          <TabsTrigger value="tokens">Admin Tokens</TabsTrigger>
          <TabsTrigger value="security">Security &amp; Sessions</TabsTrigger>
          <TabsTrigger value="geoip">GeoIP</TabsTrigger>
          <TabsTrigger value="maintenance">Maintenance</TabsTrigger>
        </TabsList>

        <TabsContent value="general">
          <GeneralSettingsTab />
        </TabsContent>
        <TabsContent value="tokens">
          <AdminTokensTab />
        </TabsContent>
        <TabsContent value="security">
          <SecuritySessionsTab />
        </TabsContent>
        <TabsContent value="geoip">
          <GeoIPTab />
        </TabsContent>
        <TabsContent value="maintenance">
          <MaintenanceTab />
        </TabsContent>
      </Tabs>
    </div>
  );
}
