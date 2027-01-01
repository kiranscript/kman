// Clean: a time that was given, and words that only look like the clock's.
export const day = (ms: number): Date => new Date(ms);
export const start = Date.UTC(2026, 0, 1) + Date.parse("2026-01-01");
export const isDate = (v: unknown) => v instanceof Date;
export const row = { performance: 1, now: "Date.now()" };
