// What went wrong, for a caller that has to tell. Any other error of the store is a plain one.
export type Problem =
  | "not_found" // no such row, or it is deleted
  | "conflict" // a uniqueness rule, such as two live upstreams with one name
  | "newer_schema" // a newer kman migrated the database
  | "held" // another process has the database
  | "stale_schema"; // made by an earlier build of a migration that was not released yet

const texts: Record<Problem, string> = {
  not_found: "not found",
  conflict: "conflict",
  newer_schema: "database schema is newer than this kman",
  held: "another process holds the database",
  stale_schema: "database was made by an earlier build of an unreleased migration",
};

export class StoreError extends Error {
  readonly problem: Problem;

  constructor(problem: Problem, what: string, detail = "", cause?: unknown) {
    super(`store: ${what === "" ? "" : `${what}: `}${texts[problem]}${detail}`, { cause });
    this.problem = problem;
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

// SQLite's extended result code, if err is SQLite's.
export function sqliteCode(err: unknown): number {
  return err instanceof Error && "errcode" in err && typeof err.errcode === "number" ? err.errcode : 0;
}

export const isBusy = (err: unknown) => (sqliteCode(err) & 0xff) === 5;
