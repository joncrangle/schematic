/**
 * A large pattern built only for a text that has the wording it needs. Building one takes
 * milliseconds, and a notice can match few of them, so each `needs` is a small pattern that
 * matches every text the large one does.
 */
export class GatedPattern {
  readonly #needs: readonly RegExp[];
  readonly #source: string;
  readonly #flags: string;
  #built: RegExp | undefined;

  constructor(needs: RegExp | readonly RegExp[], source: string, flags: string) {
    this.#needs = [needs].flat();
    this.#source = source;
    this.#flags = flags;
  }

  /** The pattern, undefined for a text it can't match. */
  #for(text: string): RegExp | undefined {
    if (!this.#needs.every((needed) => needed.test(text))) return undefined;
    return (this.#built ??= new RegExp(this.#source, this.#flags));
  }

  exec(text: string): RegExpExecArray | null {
    return this.#for(text)?.exec(text) ?? null;
  }

  test(text: string): boolean {
    return this.#for(text)?.test(text) ?? false;
  }

  matchAll(text: string): readonly RegExpExecArray[] {
    const pattern = this.#for(text);
    return pattern ? [...text.matchAll(pattern)] : [];
  }

  /** Lets a string's own `replace` take one. */
  [Symbol.replace](text: string, replacement: string | ((...match: any[]) => string)): string {
    return this.#for(text)?.[Symbol.replace](text, replacement as string) ?? text;
  }
}
