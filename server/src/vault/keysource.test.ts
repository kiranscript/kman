import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeMasterKey } from "./keysource.ts";

test("a master key's text form is one line of standard base64", () => {
  // RFC 4648 section 10, and the two characters that differ from the URL alphabet.
  for (const [plain, text] of [["", "\n"], ["f", "Zg==\n"], ["fo", "Zm8=\n"], ["foo", "Zm9v\n"], ["foob", "Zm9vYg==\n"], ["foobar", "Zm9vYmFy\n"]]) {
    assert.equal(Buffer.from(encodeMasterKey(Buffer.from(plain))).toString(), text);
  }
  assert.equal(Buffer.from(encodeMasterKey(Uint8Array.of(0xfb, 0xff, 0xbf))).toString(), "+/+/\n");
  const key = Uint8Array.from({ length: 32 }, (_, i) => i * 8 + 3);
  assert.equal(Buffer.from(encodeMasterKey(key)).toString(), Buffer.from(key).toString("base64") + "\n");
});
