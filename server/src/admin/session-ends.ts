// Tells whoever follows a dashboard session, such as an open stream, that it has ended.
export class SessionEnds {
  readonly #followers = new Map<string, Set<() => void>>(); // by session id

  // Calls ended once, when the session ends. Returns what stops the watching.
  watch(id: string, ended: () => void): () => void {
    const followers = this.#followers.get(id) ?? new Set();
    this.#followers.set(id, followers.add(ended));
    return () => {
      followers.delete(ended);
      if (followers.size === 0 && this.#followers.get(id) === followers) this.#followers.delete(id);
    };
  }

  // Call it once the end has committed.
  end(ids: readonly string[]): void {
    for (const id of ids) {
      const followers = this.#followers.get(id) ?? [];
      this.#followers.delete(id);
      for (const ended of followers) ended();
    }
  }

  // Ends every watched session (as after a database restore, which invalidates pre- and post-backup sessions alike).
  endAll(): void {
    const all = [...this.#followers.values()];
    this.#followers.clear();
    for (const followers of all) for (const ended of followers) ended();
  }
}
