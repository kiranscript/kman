import { AlertTriangle, Ban, CheckCircle2, Clock, PauseCircle, ShieldCheck } from "lucide-react";
import { Badge } from "../ui/alert.tsx";
import {
  getEffectiveKeyStatus,
  type EffectiveKeyStatus,
  type KeyRiskItem,
} from "../../lib/policyBuilder.ts";

export function KeyStatusBadge({
  status,
  expired,
}: {
  status: string;
  expired: boolean;
}) {
  const effective: EffectiveKeyStatus = getEffectiveKeyStatus({ status, expired });
  switch (effective) {
    case "active":
      return (
        <Badge variant="success" data-testid="key-status-badge">
          <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
          Active
        </Badge>
      );
    case "disabled":
      return (
        <Badge variant="warn" data-testid="key-status-badge">
          <PauseCircle className="h-3 w-3" aria-hidden="true" />
          Disabled
        </Badge>
      );
    case "expired":
      return (
        <Badge variant="danger" data-testid="key-status-badge">
          <Clock className="h-3 w-3" aria-hidden="true" />
          Expired
        </Badge>
      );
    case "revoked":
      return (
        <Badge variant="neutral" data-testid="key-status-badge">
          <Ban className="h-3 w-3" aria-hidden="true" />
          Revoked
        </Badge>
      );
  }
}

export function KeyRiskBadges({
  risks,
  showProtected = false,
}: {
  risks: KeyRiskItem[];
  showProtected?: boolean;
}) {
  if (risks.length === 0) {
    if (!showProtected) return null;
    return (
      <Badge variant="success">
        <ShieldCheck className="h-3 w-3" aria-hidden="true" />
        Protected
      </Badge>
    );
  }
  return (
    <div className="flex flex-wrap gap-1.5">
      {risks.map((risk) => (
        <Badge
          key={`${risk.reason}-${risk.period ?? ""}`}
          variant={
            risk.reason === "near_spend_cap" && (risk.used ?? 0) >= 1
              ? "danger"
              : "warn"
          }
        >
          <AlertTriangle className="h-3 w-3" aria-hidden="true" />
          {risk.label}
        </Badge>
      ))}
    </div>
  );
}
