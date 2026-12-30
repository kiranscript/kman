// Seals and opens secrets under the data key, which the master key wraps.
import { createHmac, randomFillSync, timingSafeEqual } from "node:crypto";
import { errorText, quote } from "../token/text.ts";
import { open, seal } from "./aead.ts";
import { keySize, type KeySource } from "./keysource.ts";

// The data key as it is stored: it holds nothing secret without the master key.
export type WrappedKey = {
  id: string; // what a sealed secret names it by
  nonce: Uint8Array;
  wrapped: Uint8Array;
  fingerprint: string; // names the master key that wraps it; not secret
};

// One secret as it is stored, bound to its id.
export type Sealed = { dataKeyId: string; nonce: Uint8Array; ciphertext: Uint8Array };

// The master key is not the one that wraps the data key.
export class WrongMasterKey extends Error {}

export class Vault {
  #dataKeyId: string;
  #key: Uint8Array;
  #closed = false;

  private constructor(id: string, key: Uint8Array) {
    this.#dataKeyId = id;
    this.#key = key;
  }

  get dataKeyId(): string {
    return this.#dataKeyId;
  }

  // Makes a data key and wraps it under the master key from source. The wrapping binds id.
  static async create(source: KeySource, id: string): Promise<{ vault: Vault; wrapped: WrappedKey }> {
    return withMasterKey(source, (mk) => {
      const key = randomFillSync(new Uint8Array(keySize));
      const { nonce, ciphertext } = seal(mk, key, wrapping(id));
      return { vault: new Vault(id, key), wrapped: { id, nonce, wrapped: ciphertext, fingerprint: fingerprint(mk) } };
    });
  }

  static async unlock(source: KeySource, { id, nonce, wrapped, fingerprint: want }: WrappedKey): Promise<Vault> {
    return withMasterKey(source, (mk) => {
      const [got, wanted] = [Buffer.from(fingerprint(mk)), Buffer.from(want)];
      const key = got.length === wanted.length && timingSafeEqual(got, wanted) ? open(mk, nonce, wrapped, wrapping(id)) : undefined;
      if (!key) throw new WrongMasterKey(`unlock with the master key from ${source.name}: vault: the master key does not unwrap the data key`);
      return new Vault(id, key);
    });
  }

  seal(id: string, plaintext: Uint8Array): Sealed {
    return { dataKeyId: this.dataKeyId, ...seal(this.#open(), plaintext, id) };
  }

  // The secret in memory of its own, which the caller wipes.
  open(id: string, { dataKeyId, nonce, ciphertext }: Sealed): Uint8Array<ArrayBuffer> {
    const key = this.#open();
    if (dataKeyId !== this.dataKeyId) {
      throw new Error(`credential ${id} names data key ${quote(dataKeyId)}, this vault holds ${quote(this.dataKeyId)}: vault: sealed under another data key`);
    }
    const plain = open(key, nonce, ciphertext, id);
    if (!plain) throw new Error(`credential ${id}: vault: ciphertext does not decrypt`);
    return plain;
  }

  // Returns a separate Vault holding a copy of this data key, which may be closed independently.
  clone(): Vault {
    return new Vault(this.#dataKeyId, Uint8Array.from(this.#open()));
  }

  // Goes on with the data key of other, and closes that. What the one before sealed opens no more.
  become(other: Vault): void {
    const key = Uint8Array.from(other.#open());
    this.#open().fill(0);
    [this.#dataKeyId, this.#key] = [other.#dataKeyId, key];
    other.close();
  }

  close(): void {
    this.#closed = true;
    this.#key.fill(0);
  }

  #open(): Uint8Array {
    if (this.#closed) throw new Error("vault: closed");
    return this.#key;
  }
}

async function withMasterKey<T>(source: KeySource, use: (mk: Uint8Array) => T): Promise<T> {
  let mk: Uint8Array;
  try {
    mk = await source.masterKey();
  } catch (err) {
    throw new Error(`read the master key from ${source.name}: ${errorText(err)}`, { cause: err });
  }
  try {
    if (mk.length !== keySize) throw new Error(`the master key from ${source.name} is ${mk.length} bytes, want ${keySize}`);
    return use(mk);
  } finally {
    mk.fill(0);
  }
}

const wrapping = (id: string) => `kman data key v1 ${id}`;

// A keyed hash under the master key itself, so that equal keys match and it says nothing about them.
function fingerprint(mk: Uint8Array): string {
  return `mkf_${createHmac("sha256", mk).update("kman master key fingerprint v1").digest("hex").slice(0, 32)}`;
}
