// The live credentials in the clear, which only the gateway thread holds.
export class Credentials {
  readonly #secrets = new Map<string, Uint8Array>();
  #open = true;

  // Keeps secret, which is now this object's to wipe, in place of any that id had.
  put(id: string, secret: Uint8Array): void {
    this.delete(id);
    this.#secrets.set(id, secret);
  }

  // The one copy there is: use it at once and keep nothing, because rotating or deleting it wipes it.
  get(id: string): Uint8Array | undefined {
    return this.#secrets.get(id);
  }

  delete(id: string): void {
    this.#secrets.get(id)?.fill(0);
    this.#secrets.delete(id);
  }

  ids(): string[] {
    return [...this.#secrets.keys()];
  }

  get open(): boolean {
    return this.#open;
  }

  close(): void {
    this.#open = false;
    for (const id of this.ids()) this.delete(id);
  }
}
