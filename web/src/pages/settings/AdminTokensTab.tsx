import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../../components/ui/card.tsx";

export function AdminTokensTab() {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Admin Tokens</CardTitle>
        <CardDescription>
          Programmatic bearer tokens for /admin/v1/* (implemented in #264).
        </CardDescription>
      </CardHeader>
      <CardContent className="text-sm text-[var(--muted-fg)]">
        Step-up protected admin token creation, rotation, and revocation will appear here.
      </CardContent>
    </Card>
  );
}
