import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card.tsx";

export function ExposurePage() {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Exposure Report</CardTitle>
        <CardDescription>Key hygiene findings and remediation links (implemented in #263).</CardDescription>
      </CardHeader>
      <CardContent className="text-sm text-[var(--muted-fg)]">
        Open-address, never-expiring, and stale key findings will appear here.
      </CardContent>
    </Card>
  );
}
