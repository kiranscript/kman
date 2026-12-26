// Where kman keeps its files.
import fs from "node:fs";
import path from "node:path";
import { errorCode } from "../token/text.ts";
import type { Env } from "./sys.ts";

export const addressFile = ".kman-serve-addr"; // in the data directory, while a kman serves it: where to reach that one

// The config and data directories of this system: ~/.config/kman and ~/.local/share/kman on Linux and macOS, or under
// $XDG_CONFIG_HOME and $XDG_DATA_HOME, and under %APPDATA% and %LOCALAPPDATA% on Windows.
export function defaultDirs(env: Env, platform: string = process.platform): { config: string; data: string } {
  if (platform === "win32") {
    const { APPDATA: roaming, LOCALAPPDATA: local } = env;
    if (!roaming || !local) throw new Error("%APPDATA% or %LOCALAPPDATA% is not set: pass --config-dir and --data-dir");
    return { config: path.win32.join(roaming, "kman"), data: path.win32.join(local, "kman") };
  }
  const { HOME: home, XDG_CONFIG_HOME: config = "", XDG_DATA_HOME: data = "" } = env;
  const under = (xdg: string, ...rest: string[]) => {
    if (xdg.startsWith("/")) return path.posix.join(xdg, "kman"); // the XDG spec says to ignore a relative one
    if (!home) throw new Error("$HOME is not set: pass --config-dir and --data-dir");
    return path.posix.join(home, ...rest, "kman");
  };
  return { config: under(config, ".config"), data: under(data, ".local", "share") };
}

// The config directory: the one asked for, else the system's, else the one systemd gives a service.
export function resolveConfigDir(asked: string, env: Env): string {
  if (asked !== "") return asked;
  try {
    return defaultDirs(env).config;
  } catch (err) {
    if (env["CONFIGURATION_DIRECTORY"]) return env["CONFIGURATION_DIRECTORY"];
    throw err;
  }
}

// Whether file is dir or lies under it, with symlinks followed in both.
export function isInside(dir: string, file: string): boolean {
  const relative = path.relative(followed(dir), followed(file));
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative); // absolute on another volume
}

// file with symlinks followed, as far as it exists.
function followed(file: string): string {
  const absolute = path.resolve(file);
  try {
    return fs.realpathSync(absolute);
  } catch (err) {
    if (errorCode(err) !== "ENOENT") throw err;
    const parent = path.dirname(absolute);
    return parent === absolute ? absolute : path.join(followed(parent), path.basename(absolute));
  }
}
