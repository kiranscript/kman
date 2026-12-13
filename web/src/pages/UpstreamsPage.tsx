import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card.tsx";

export function UpstreamsPage() {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Upstreams &amp; Credentials</CardTitle>
        <CardDescription>Upstream providers, preset sync, and credentials (implemented in #262).</CardDescription>
      </CardHeader>
      <CardContent className="text-sm text-[var(--muted-fg)]">
        Full upstream and credential management will appear here.
      </CardContent>
    </Card>
  );
}
