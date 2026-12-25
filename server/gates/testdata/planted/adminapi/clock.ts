import { performance } from "node:perf_hooks";
export const since = (start: number) => performance.now() - start;
export const elapsed = () => process.hrtime.bigint();
