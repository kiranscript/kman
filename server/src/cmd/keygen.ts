import { encodeMasterKey, newMasterKey } from "../vault/keysource.ts";
import type { Sys } from "./sys.ts";

// Prints a fresh master key and stores nothing. It works offline, so in Docker the key can be made on the host and
// mounted as a secret.
export function keygen(args: string[], sys: Sys): number {
  if (args.length !== 0) {
    sys.stderr.write("usage: kman keygen\n");
    return 1;
  }
  const mk = newMasterKey();
  const text = encodeMasterKey(mk);
  try {
    sys.stdout.write(text);
  } catch (err) {
    sys.stderr.write(`kman keygen: ${(err as Error).message}\n`);
    return 1;
  } finally {
    mk.fill(0);
    text.fill(0);
  }
  return 0;
}
