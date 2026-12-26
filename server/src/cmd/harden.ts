import { errorText } from "../token/text.ts";
import { harden } from "../vault/harden.ts";

// Hardens the process, or says what lets an operator do without.
export function hardened(): void {
  try {
    harden();
  } catch (err) {
    throw new Error(`harden the process before reading the master key (--allow-debug skips this): ${errorText(err)}`, { cause: err });
  }
}
