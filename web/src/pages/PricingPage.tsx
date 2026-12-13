import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card.tsx";

export function PricingPage() {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Pricing &amp; Overrides</CardTitle>
        <CardDescription>Built-in model prices and custom overrides (implemented in #263).</CardDescription>
      </CardHeader>
      <CardContent className="text-sm text-[var(--muted-fg)]">
        Searchable price table, unpriced-model notices, and override controls will appear here.
      </CardContent>
    </Card>
  );
}
