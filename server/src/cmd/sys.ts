// What a command may reach outside itself, passed in so that a test can stand in for any of it.
import fs from "node:fs";
import { getSystemErrorMessage } from "node:util";

export type Output = {
  // Returns once everything is written, and throws when it could not be.
  write(data: string | Uint8Array): void;
};

export type Env = Record<string, string | undefined>;

export type Sys = {
  stdout: Output;
  stderr: Output;
  env: Env;
  now: () => number; // Unix milliseconds
};

export function fileOutput(fd: number, name: string): Output {
  return {
    write(data) {
      let left = typeof data === "string" ? Buffer.from(data) : data;
      while (left.length > 0) {
        try {
          left = left.subarray(fs.writeSync(fd, left));
        } catch (err) {
          const { code, errno } = err as NodeJS.ErrnoException;
          if (code === "EAGAIN") continue; // a full pipe someone made non-blocking
          throw new Error(`write ${name}: ${errno === undefined ? code : getSystemErrorMessage(errno)}`, { cause: err });
        }
      }
    },
  };
}
