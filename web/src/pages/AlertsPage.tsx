import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card.tsx";

export function AlertsPage() {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Alert Channels</CardTitle>
        <CardDescription>Slack and signed webhook notification channels (implemented in #262).</CardDescription>
      </CardHeader>
      <CardContent className="text-sm text-[var(--muted-fg)]">
        Channel management, test alerts, and delivery status will appear here.
      </CardContent>
    </Card>
  );
}
