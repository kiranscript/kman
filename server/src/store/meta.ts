import type { Tx } from "./tx.ts";

export type Meta = {
  installId: string;
  createdAt: number;
  generation: number; // the last one taken
};

export function readMeta(tx: Tx): Meta {
  return tx.one("read meta", `SELECT install_id AS installId, created_at AS createdAt, generation FROM meta WHERE id = 1`);
}
