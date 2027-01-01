import { answer } from "../token/http.ts";
import type { Handler } from "./listeners.ts";

// Answers every request that nothing serves yet.
export const notYet =
  (what: string): Handler =>
  (req, res) =>
    answer(req, res, 404, `{"error":{"code":"not_found","message":"${what} serves nothing here yet"}}\n`, { "Content-Type": "application/json" });
