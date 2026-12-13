import { useParams } from "react-router-dom";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card.tsx";

export function KeyDetailPage() {
  const { id } = useParams();
  return (
    <Card>
      <CardHeader>
        <CardTitle>Key {id ?? ""}</CardTitle>
        <CardDescription>Key detail and policy editor (implemented in #259).</CardDescription>
      </CardHeader>
      <CardContent className="text-sm text-[var(--muted-fg)]">
        Spend gauges, places, callers, policy preview, and rotation history will appear here.
      </CardContent>
    </Card>
  );
}
