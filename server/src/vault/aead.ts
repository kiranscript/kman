// AES-256-GCM, with the tag after the ciphertext, as every sealed value of kman is stored.
import { createCipheriv, createDecipheriv, randomFillSync } from "node:crypto";

const algorithm = "aes-256-gcm";
const nonceSize = 12;
const tagSize = 16;

export function seal(key: Uint8Array, plaintext: Uint8Array, bound: string): { nonce: Uint8Array; ciphertext: Uint8Array } {
  const nonce = randomFillSync(new Uint8Array(nonceSize));
  const cipher = createCipheriv(algorithm, key, nonce).setAAD(Buffer.from(bound));
  return { nonce, ciphertext: Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]) };
}

// The plaintext, in memory of its own that the caller wipes, or undefined when the ciphertext is not what was sealed
// under this key and bound to this text.
export function open(key: Uint8Array, nonce: Uint8Array, ciphertext: Uint8Array, bound: string): Uint8Array<ArrayBuffer> | undefined {
  const size = ciphertext.length - tagSize;
  if (nonce.length !== nonceSize || size < 0) return undefined;
  const decipher = createDecipheriv(algorithm, key, nonce, { authTagLength: tagSize }).setAAD(Buffer.from(bound));
  decipher.setAuthTag(ciphertext.subarray(size));
  const unproven = decipher.update(ciphertext.subarray(0, size));
  const plain = new Uint8Array(unproven);
  unproven.fill(0);
  try {
    decipher.final();
    return plain;
  } catch {
    plain.fill(0);
    return undefined;
  }
}
