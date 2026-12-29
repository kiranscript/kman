// Text as Go writes it, where the wording is part of what kman promises. It is here because every module may import
// this one.
import { getSystemErrorMessage } from "node:util";

const escapes: Record<string, string> = { "\x07": "\\a", "\b": "\\b", "\f": "\\f", "\n": "\\n", "\r": "\\r", "\t": "\\t", "\v": "\\v", '"': '\\"', "\\": "\\\\" };

// A string in double quotes, as Go's %q prints it: what a terminal would not show is escaped.
export function quote(s: string): string {
  const inner = s.replace(/["\\]|(?! )[\p{C}\p{Z}]/gu, (c) => {
    const code = c.codePointAt(0)!;
    if (c in escapes) return escapes[c];
    if (code < 0x80) return `\\x${code.toString(16).padStart(2, "0")}`;
    return code > 0xffff ? `\\U${code.toString(16).padStart(8, "0")}` : `\\u${code.toString(16).padStart(4, "0")}`;
  });
  return `"${inner}"`;
}

// Where libuv has words of its own for what the system calls something else.
const systemWords: Record<string, string> = {
  EADDRNOTAVAIL: "cannot assign requested address",
  EEXIST: "file exists",
  EHOSTUNREACH: "no route to host",
  EIO: "input/output error",
  EISDIR: "is a directory",
  ELOOP: "too many levels of symbolic links",
  ENAMETOOLONG: "file name too long",
};

// What the system says of an error of its own.
export const systemError = (code: string, errno: number) => systemWords[code] ?? getSystemErrorMessage(errno);

// What went wrong, for a message. Node's own errors about a file or a socket are put the way Go puts them, such as
// "open /etc/kman/kman.yaml: permission denied".
export function errorText(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const { code = "", errno, syscall, path } = err as NodeJS.ErrnoException;
  if (typeof errno !== "number" || !syscall) return err.message;
  const { address, port } = err as { address?: string; port?: number };
  if (syscall === "connect" && address) {
    const to = port === undefined ? `unix ${address}` : `tcp ${address.includes(":") ? `[${address}]` : address}:${port}`;
    return `dial ${to}: connect: ${systemError(code, errno)}`;
  }
  return `${syscall} ${path === undefined ? "" : `${path}: `}${systemError(code, errno)}`;
}

// The system's code of an error, such as ENOENT, or that of the error it wraps.
export function errorCode(err: unknown): string | undefined {
  for (; err instanceof Error; err = err.cause) if ("code" in err && typeof err.code === "string") return err.code;
  return undefined;
}
