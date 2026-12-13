import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../../components/ui/card.tsx";

export function GeoIPTab() {
  return (
    <Card>
      <CardHeader>
        <CardTitle>GeoIP Databases</CardTitle>
        <CardDescription>
          One-click DB-IP Lite download and hot reload (implemented in #265).
        </CardDescription>
      </CardHeader>
      <CardContent className="text-sm text-[var(--muted-fg)]">
        Country and ASN database status and updates will appear here.
      </CardContent>
    </Card>
  );
}
