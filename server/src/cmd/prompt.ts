import tty from "node:tty";
import type { Output } from "./sys.ts";

const enter = [0x0a, 0x0d];
const [interrupt, endOfInput, backspace, eraseLine] = [0x03, 0x04, [0x08, 0x7f], 0x15];

// Asks for a passphrase on the terminal, and shows nothing of what is typed. The caller wipes it.
export async function promptPassphrase(prompt: string, stderr: Output): Promise<Uint8Array> {
  if (!tty.isatty(0)) throw new Error("the passphrase key source prompts on a terminal, and stdin is not one");
  const terminal = new tty.ReadStream(0);
  terminal.setRawMode(true); // which leaves the keys that edit a line to this function
  stderr.write(prompt);
  let typed = new Uint8Array(0);
  const replace = (next: Uint8Array<ArrayBuffer>) => {
    typed.fill(0);
    typed = next;
  };
  try {
    for await (const chunk of terminal as AsyncIterable<Buffer>) {
      try {
        for (const byte of chunk) {
          if (enter.includes(byte)) return typed;
          if (byte === interrupt) throw new Error("interrupted");
          if (byte === endOfInput) {
            if (typed.length > 0) return typed;
            throw new Error("EOF");
          }
          if (byte === eraseLine) replace(new Uint8Array(0));
          else if (backspace.includes(byte)) replace(typed.slice(0, withoutLast(typed)));
          else replace(Uint8Array.from([...typed, byte]));
        }
      } finally {
        chunk.fill(0);
      }
    }
    throw new Error("EOF");
  } catch (err) {
    typed.fill(0);
    throw err;
  } finally {
    terminal.setRawMode(false);
    terminal.destroy();
    stderr.write("\n");
  }
}

// Where the last character of UTF-8 text begins.
function withoutLast(text: Uint8Array): number {
  let end = Math.max(0, text.length - 1);
  while (end > 0 && (text[end] & 0xc0) === 0x80) end--;
  return end;
}
