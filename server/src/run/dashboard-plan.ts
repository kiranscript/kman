import { hasTLS, unixPrefix, type Config, type ListenerTLS } from "../cmd/config.ts";
import { parseOrigin, type Origin } from "../dashboard/origin.ts";

// Where the dashboard will be served.
export type DashboardPlan = {
  address: string; // empty for nowhere
  tls: ListenerTLS;
  shared: boolean; // on the admin listener
  origin?: Origin; // when the operator set one; otherwise it follows from the port
};

export const noDashboard: DashboardPlan = { address: "", tls: { cert_file: "", key_file: "" }, shared: false };

export function planDashboard(config: Config): DashboardPlan {
  if (config.dashboard.disabled) return noDashboard;
  const shared = !config.admin_listen.startsWith(unixPrefix);
  const address = shared ? config.admin_listen : config.dashboard_listen;
  const tls = shared ? config.tls.admin : config.tls.dashboard;
  if (address === "") return noDashboard;
  const origin = config.dashboard.url !== "" || hasTLS(tls) ? parseOrigin(config.dashboard.url, hasTLS(tls)) : undefined;
  return { address, tls, shared, origin };
}
