import dns from "node:dns/promises";
export * from "node:child_process";
import "../pricing/pricing.ts";

export const resolve = (host: string) => dns.lookup(host);
export { isIPv4, type Socket } from "node:net";
import { isIPv6, connect as reach } from "node:net";
import net from "node:net";
import { type Server } from "node:net";

export const open = () => (isIPv6("") ? reach(1) : net.connect(1));
export type { Server };
