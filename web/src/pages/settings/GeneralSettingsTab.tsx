import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../../components/ui/card.tsx";

export function GeneralSettingsTab() {
  return (
    <Card>
      <CardHeader>
        <CardTitle>General &amp; Runtime Settings</CardTitle>
        <CardDescription>
          Install and runtime settings editor (implemented in #264).
        </CardDescription>
      </CardHeader>
      <CardContent className="text-sm text-[var(--muted-fg)]">
        Expose client addresses, learning period, retention, update checks, and trusted proxies will appear here.
      </CardContent>
    </Card>
  );
}
