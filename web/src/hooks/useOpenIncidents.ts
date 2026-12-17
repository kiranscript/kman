import { useQuery } from "@tanstack/react-query";
import type { components } from "../api/types.ts";
import { useAuth } from "../auth/AuthProvider.tsx";

type Incident = components["schemas"]["Incident"];

/** How many open incidents the shell and key list fetch; enough for a badge and per-key flags. */
export const OPEN_INCIDENTS_PAGE = 100;

export interface OpenIncidents {
  incidents: Incident[];
  /** More open incidents exist than were fetched. */
  more: boolean;
  /** Open incidents per key id, newest first. */
  byKey: Map<string, Incident[]>;
}

/**
 * The newest open incidents, shared by the navigation badge and the key list.
 * Server-sent events invalidate every query, so this refreshes as incidents open and close.
 */
export function useOpenIncidents(): OpenIncidents | null {
  const { api, authenticated } = useAuth();
  const query = useQuery({
    queryKey: ["incidents", "open", "first-page"],
    queryFn: () =>
      api.v1.get("/admin/v1/incidents", { query: { open: true, limit: OPEN_INCIDENTS_PAGE } }),
    enabled: authenticated,
    refetchInterval: 60_000,
  });
  if (!query.data) return null;
  const byKey = new Map<string, Incident[]>();
  for (const inc of query.data.incidents) {
    const list = byKey.get(inc.key_id);
    if (list) list.push(inc);
    else byKey.set(inc.key_id, [inc]);
  }
  return { incidents: query.data.incidents, more: Boolean(query.data.more), byKey };
}
