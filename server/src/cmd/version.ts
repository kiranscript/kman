import { describeFlags, parseFlags } from "./flags.ts";
import type { Stamp } from "./stamp.ts";
import type { Sys } from "./sys.ts";
import { indentedJSON } from "./text.ts";
import { latestRelease, newerRelease, type Get, type Release } from "./update.ts";

const usage = "usage: kman version [--check] [--json]";
const switches = [
  { name: "check", usage: "ask GitHub whether a newer release exists" },
  { name: "json", usage: "print JSON" },
] as const;

// Prints the version, the commit and the build date. With --check it then asks GitHub for the latest release, once,
// which is the only network call the command makes.
export async function version(args: string[], sys: Pick<Sys, "stdout" | "stderr"> & { get: Get }, { version, commit, built, modified }: Stamp): Promise<number> {
  const parsed = parseFlags(switches, args);
  if (!parsed.ok) {
    sys.stderr.write(
      `${parsed.message}${usage}\n\nPrints the version, the commit and the build date. With --check it also asks the GitHub releases API for the latest release, ` +
        "once: the only time this command uses the network. kman never checks by itself unless update_check is enabled in Dashboard Settings or via PATCH /admin/v1/settings.\n" +
        describeFlags(switches),
    );
    return parsed.code;
  }
  if (parsed.rest.length !== 0) {
    sys.stderr.write(`${usage}\n`);
    return 1;
  }
  const { check, json } = parsed.flags;
  const fields = { version, commit, built };
  if (!json) sys.stdout.write(`kman ${version}\ncommit: ${commit || "unknown"}${modified ? " (modified)" : ""}\nbuilt:  ${built || "unknown"}\n`);
  if (!check) {
    if (json) sys.stdout.write(`${indentedJSON(fields)}\n`);
    return 0;
  }
  let latest: Release;
  try {
    latest = await latestRelease(sys.get, version);
  } catch (err) {
    if (json) sys.stdout.write(`${indentedJSON(fields)}\n`);
    sys.stderr.write(`kman version --check: ${(err as Error).message}\n`);
    return 1;
  }
  const newer = newerRelease(version, latest.tag);
  if (json) sys.stdout.write(`${indentedJSON({ ...fields, latest: latest.tag, url: latest.url, update_available: newer ?? false })}\n`);
  else if (newer === undefined) sys.stdout.write(`\nThis build is not a release, so it cannot be compared. The latest release is ${latest.tag}: ${latest.url}\n`);
  else if (newer) sys.stdout.write(`\nA newer kman is available: ${latest.tag} (you have ${version}). ${latest.url}\n`);
  else sys.stdout.write(`\nkman is up to date: ${latest.tag} is the latest release.\n`);
  return 0;
}
