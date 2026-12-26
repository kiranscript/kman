import { StoreError } from "../store/errors.ts";
import { quote } from "../token/text.ts";

export type Code =
  | "invalid" // the request can't be right
  | "not_found"
  | "conflict" // it can't be done as things are, such as a name that is taken
  | "unauthorized"
  | "rate_limited";

// What a command refuses with. The message is for whoever called, so it never holds a secret. Any other error is kman's
// own, which a transport logs and does not show.
export class AdminError extends Error {
  readonly code: Code;

  constructor(code: Code, message: string) {
    super(message);
    this.code = code;
  }
}

export const invalid = (message: string) => new AdminError("invalid", message);
export const conflict = (message: string) => new AdminError("conflict", message);

// The refusal that a problem of the store is, about what, or the error as it is.
export function fromStore(err: unknown, what: string): unknown {
  if (err instanceof StoreError && err.problem === "not_found") return new AdminError("not_found", `${what} does not exist`);
  if (err instanceof StoreError && err.problem === "conflict") return conflict(`${what} already exists`);
  return err;
}

// Asks the store, with a problem put as a refusal about what.
export function stored<T>(what: string, ask: () => T): T {
  try {
    return ask();
  } catch (err) {
    throw fromStore(err, what);
  }
}

// What find finds, or undefined when there is no such row.
export function found<T>(find: () => T): T | undefined {
  try {
    return find();
  } catch (err) {
    if (err instanceof StoreError && err.problem === "not_found") return undefined;
    throw err;
  }
}

// Runs a check of another module, whose message is one for whoever called.
export function checked<T>(check: () => T): T {
  try {
    return check();
  } catch (err) {
    throw invalid((err as Error).message);
  }
}

// The rule for the names of admin tokens, upstreams, credentials and keys. It leaves out the colon, so that no admin token
// can be named like kman itself, such as system:detect.
export function checkName(kind: string, name: string): void {
  if (/^[a-z0-9][a-z0-9._-]{0,62}$/.test(name)) return;
  throw invalid(`${kind} name ${quote(name)}: use 1 to 63 of a-z, 0-9, '.', '_' and '-', starting with a letter or digit`);
}

// Whether text holds a control character, such as a line break.
export const hasControl = (text: string) => /\p{Cc}/u.test(text);
