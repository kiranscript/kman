import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card.tsx";

export function KnownSourcesPage() {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Known Sources</CardTitle>
        <CardDescription>Approved CIDRs, countries, ASNs, and clients (implemented in #260).</CardDescription>
      </CardHeader>
      <CardContent className="text-sm text-[var(--muted-fg)]">
        Install-wide and per-key known-source rules will appear here.
      </CardContent>
    </Card>
  );
}
