import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card.tsx";

export function FeedPage() {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Live Event Feed</CardTitle>
        <CardDescription>Real-time SSE gateway stream (implemented in #261).</CardDescription>
      </CardHeader>
      <CardContent className="text-sm text-[var(--muted-fg)]">
        Live request stream with pause/resume and filters will appear here.
      </CardContent>
    </Card>
  );
}
