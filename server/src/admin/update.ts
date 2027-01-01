// Reports what the opt-in update check has learned (SPEC §12, ADR 0008). Makes no network call.
import type { Infer } from "./schema.ts";
import { UpdateStatus } from "./schemas.ts";
import type { Admin, Caller } from "./service.ts";

export { UpdateStatus };

export function getUpdateStatus(admin: Admin, caller: Caller): Infer<typeof UpdateStatus> {
  return admin.read(caller, () => admin.options.update?.() ?? { enabled: false, current: "", latest: "", available: false, url: "", error: "" });
}
