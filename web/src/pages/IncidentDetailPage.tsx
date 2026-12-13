import { useParams } from "react-router-dom";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card.tsx";

export function IncidentDetailPage() {
  const { id } = useParams();
  return (
    <Card>
      <CardHeader>
        <CardTitle>Incident {id ?? ""}</CardTitle>
        <CardDescription>Guided incident response view (implemented in #258).</CardDescription>
      </CardHeader>
      <CardContent className="text-sm text-[var(--muted-fg)]">
        Incident checklist, plain-English evidence, and timeline will appear here.
      </CardContent>
    </Card>
  );
}
