import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card.tsx";

export function CanariesPage() {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Canary Keys</CardTitle>
        <CardDescription>Leak traps and planting snippets (implemented in #260).</CardDescription>
      </CardHeader>
      <CardContent className="text-sm text-[var(--muted-fg)]">
        Canary key list, creation, and reset controls will appear here.
      </CardContent>
    </Card>
  );
}
