// What this build says of itself. build.mjs puts the values in; run from source, kman has none.
export type Stamp = { version: string; commit: string; built: string; modified: boolean };

declare const KMAN_STAMP: Stamp;

export const stamp: Stamp = typeof KMAN_STAMP === "undefined" ? { version: "(devel)", commit: "", built: "", modified: false } : KMAN_STAMP;
