/**
 * The counter, and why a budget built on summing is a budget that lies.
 *
 * Tokenizers are not additive. BPE merges across whatever boundary you
 * hand it, so `count("hello") + count(" world")` and `count("hello world")`
 * are different numbers, and the difference is not a rounding error you
 * can pad around — it accumulates once per seam. Sum forty blocks and the
 * total is confidently wrong by forty seams' worth.
 *
 * So there is exactly one authoritative number here: the count of the
 * FULLY RENDERED context. Everything else — a block's size, what evicting
 * it would free — is derived from that by re-rendering and subtracting,
 * because that is the only way to get an answer that matches what the
 * provider will charge.
 */

export class LedgerError extends Error {
  constructor(
    message: string,
    readonly code: 'badArgs' | 'badCounter' | 'impossible' | 'duplicateBlock' | 'noSuchBlock',
  ) {
    super(message);
    this.name = 'LedgerError';
  }
}

/** Counts tokens for a complete rendered context. */
export type Counter = (text: string) => number;

/**
 * A counter that cannot silently poison the arithmetic.
 *
 * A tokenizer returning NaN makes every comparison false, so nothing is
 * ever over budget and the total comes back NaN — a local failure turning
 * into a provider rejection. Fractions and negatives are equally not
 * counts.
 */
export function guardCounter(count: Counter): Counter {
  if (typeof count !== 'function') {
    throw new LedgerError('A token counter function is required', 'badArgs');
  }
  return (text: string): number => {
    const value = count(text);
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
      throw new LedgerError(
        `The counter returned ${String(value)} for a ${text.length}-character string; a token ` +
          'count has to be a non-negative integer or the budget is arithmetic on nonsense',
        'badCounter',
      );
    }
    return value;
  };
}

/**
 * A small BPE-ish counter for tests and for demonstrating the seam.
 *
 * It merges a letter run into one token, which is enough to make
 * `count(a) + count(b) !== count(a + b)` whenever a seam falls inside a
 * word — the property every real tokenizer has and every naive budget
 * assumes away.
 */
export function wordishCounter(text: string): number {
  const matches = text.match(/[A-Za-z]+|\d+|[^\sA-Za-z\d]/g);
  return matches ? matches.length : 0;
}
