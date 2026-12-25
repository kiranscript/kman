import fs from "node:fs";
import type { Socket } from "node:net";
import got from "got";
import data from "./table.json" with { type: "json" };
import { resolve } from "../token/text.ts";
import "../../elsewhere.ts";

export const update = (socket: Socket) => fetch(resolve(String(socket)) + data + fs + got);
export const later = async (name: string) => [await import("node:https"), await import(name), process.getBuiltinModule("node:tls")];
export const harmless = { fetch: "a name" };
