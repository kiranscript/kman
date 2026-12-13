import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card.tsx";

export function KeysPage() {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Virtual Keys</CardTitle>
        <CardDescription>Virtual key inventory and creation (implemented in #259).</CardDescription>
      </CardHeader>
      <CardContent className="text-sm text-[var(--muted-fg)]">
        Searchable virtual key list and lifecycle actions will appear here.
      </CardContent>
    </Card>
  );
}
