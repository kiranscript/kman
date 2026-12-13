import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../../components/ui/card.tsx";

export function MaintenanceTab() {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Maintenance</CardTitle>
        <CardDescription>
          Backups, data pruning, online restore, and master-key rekeying (implemented in #265).
        </CardDescription>
      </CardHeader>
      <CardContent className="text-sm text-[var(--muted-fg)]">
        Step-up protected backup, prune, restore, and rekey controls will appear here.
      </CardContent>
    </Card>
  );
}
