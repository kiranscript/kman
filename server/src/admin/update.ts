// Reports what the opt-in update check has learned (SPEC §12, ADR 0008). Makes no network call.
import { boolean, object, string, time, type Infer } from "./schema.ts";
import type { Admin, Caller } from "./service.ts";

export const UpdateStatus = object("UpdateStatus", {
  enabled: boolean.doc("Whether update_check is enabled. kman asks the GitHub releases API once a day only when it is."),
  current: string.omitempty.doc("This binary's version, such as v0.1.0, or empty for a build that is not a release."),
  latest: string.omitempty.doc("The newest release the last successful check found."),
  available: boolean.doc("Whether Latest is newer than Current."),
  url: string.omitempty.doc("The page of the latest release."),
  checked_at: time.optional.doc("When the last check ran, successful or not."),
  error: string.omitempty.doc("Why the last check failed, if it did. Latest is still what an earlier check found."),
});

export function getUpdateStatus(admin: Admin, caller: Caller): Infer<typeof UpdateStatus> {
  return admin.read(caller, () => admin.options.update?.() ?? { enabled: false, current: "", latest: "", available: false, url: "", error: "" });
}
