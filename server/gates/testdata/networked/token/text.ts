import dns from "node:dns/promises";
export * from "node:child_process";
import "../pricing/pricing.ts";

export const resolve = (host: string) => dns.lookup(host);
