// Incidents, which nothing in the Node build opens until detection is ported.
import type { Store } from "../src/store/store.ts";

// Opens an incident for a key, with two detections of one rule, and returns its id.
export const putIncident = (store: Pick<Store, "do">, keyId: string, at: number): number =>
  store.do((tx) =>
    tx.one<{ id: number }>(
      "open incident",
      `INSERT INTO incidents (key_id, state, severity, rules_json, detection_count, opened_at, last_fired_at, generation) VALUES (?1, 'open', 'high', '["new_country"]', 2, ?2, ?2, 1) RETURNING id`,
      keyId, at,
    ),
  ).id;
