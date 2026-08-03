/**
 * A ledger whose total is always the number the provider will charge.
 *
 * Two things make that harder than it sounds.
 *
 * SEAMS. `count(a) + count(b) !== count(a + b)`. Summing per-block counts
 * is wrong once per boundary, and the error accumulates with the number
 * of blocks — so the total is confidently wrong in exactly the situation
 * where the budget matters.
 *
 * THE ENVELOPE. Blocks do not sit in a vacuum; they are rendered into
 * JSON, or into a message list, with separators and framing around them.
 * Remove the block in the middle and the separator goes with it. Remove
 * the LAST one and a different amount goes. So "how big is this block" has
 * no answer independent of where it sits — a 300-token block frees 297 in
 * one position and 305 in another, and a ledger that stores 300 and
 * subtracts it will be wrong both times.
 *
 * The way out is to stop storing sizes. The rendered count is the total;
 * a block's cost is what re-rendering without it actually frees.
 */

import { guardCounter, LedgerError, type Counter } from './counter.js';

export interface Block {
  id: string;
  text: string;
  /** Lower goes first when something has to leave. Defaults to 0. */
  priority?: number;
  /** Never evicted. If the pinned set alone will not fit, that is an error. */
  pinned?: boolean;
}

/** Turns blocks into the exact text that will be sent. */
export type Renderer = (blocks: readonly Block[]) => string;

/**
 * The default envelope: a JSON array of `{id, text}`.
 *
 * Deliberately not just `blocks.join('\n')`. Real contexts carry framing,
 * and framing is where the position-dependence comes from — this default
 * has commas between items and none after the last, which is the smallest
 * honest version of the problem.
 */
export const jsonEnvelope: Renderer = (blocks) =>
  JSON.stringify(blocks.map((block) => ({ id: block.id, text: block.text })));

/**
 * Which block leaves first when something has to.
 *
 * `priority` is the contract the Block field describes: lowest priority
 * goes, in order, whatever the seams do.
 *
 * `leastLoss` tries to keep more context: it prefers a candidate whose
 * removal fits the budget on its own, then any candidate that reduces the
 * count at all. It is GREEDY, not minimal — a guaranteed-smallest set
 * would mean searching subsets, which is exponential in the block count —
 * and it can evict a higher-priority block ahead of a lower-priority one,
 * which is why it is not the default.
 */
export type EvictionPolicy = 'priority' | 'leastLoss';

export interface LedgerOptions {
  /** Total tokens the model will accept, prompt and completion together. */
  limit: number;
  /** Tokens held back for the model's reply. */
  maxOutput: number;
  count: Counter;
  render?: Renderer;
  /** Defaults to `priority`. */
  policy?: EvictionPolicy;
}

export interface Eviction {
  id: string;
  /** Tokens the removal actually freed, measured. */
  freed: number;
}

export interface FitResult {
  fits: boolean;
  evicted: Eviction[];
  total: number;
  /** Tokens still available under the limit after the reservation. */
  remaining: number;
}

export class Ledger {
  readonly #blocks: Block[] = [];
  readonly #count: Counter;
  readonly #render: Renderer;
  readonly #limit: number;
  readonly #maxOutput: number;
  readonly #policy: EvictionPolicy;
  #cachedText: string | undefined;
  #cachedTotal: number | undefined;
  /** True while caller-supplied code is running. See {@link #callback}. */
  #busy = false;

  constructor(options: LedgerOptions) {
    const { limit, maxOutput } = options;
    if (!Number.isSafeInteger(limit) || limit <= 0) {
      throw new LedgerError(`limit must be a positive integer, got ${limit}`, 'badArgs');
    }
    if (!Number.isSafeInteger(maxOutput) || maxOutput < 0) {
      throw new LedgerError(`maxOutput must be a non-negative integer, got ${maxOutput}`, 'badArgs');
    }
    if (maxOutput >= limit) {
      throw new LedgerError(
        `maxOutput (${maxOutput}) leaves nothing for the prompt under a limit of ${limit}`,
        'badArgs',
      );
    }
    this.#count = guardCounter(options.count);
    this.#render = options.render ?? jsonEnvelope;
    this.#limit = limit;
    this.#maxOutput = maxOutput;
    this.#policy = options.policy ?? 'priority';
  }

  /**
   * Run caller-supplied code with mutation locked out.
   *
   * A renderer that calls `add()` mid-render invalidates the cache, and
   * then the outer call stores the text and the count it computed from the
   * OLD snapshot — so `blocks` holds two entries while `total()` describes
   * one, and `fits()` approves a prompt that does not fit. Refusing the
   * reentrant call is the only version of this that stays true.
   */
  #callback<T>(run: () => T): T {
    // The PREVIOUS value is restored, not `false`. A renderer that calls
    // a read like `nominalCost` nests a counter callback inside itself,
    // and a wrapper that unconditionally clears the flag hands the lock
    // back to the renderer — which can then mutate the ledger while its
    // own result is still being cached.
    const outer = this.#busy;
    this.#busy = true;
    try {
      return run();
    } finally {
      this.#busy = outer;
    }
  }

  #assertIdle(what: string): void {
    if (this.#busy) {
      throw new LedgerError(
        `Cannot ${what} while a renderer or counter is running: the result would be cached ` +
          'against a context that changed underneath it',
        'badArgs',
      );
    }
  }

  /** Tokens the prompt may occupy: the limit, less the output reservation. */
  get budget(): number {
    return this.#limit - this.#maxOutput;
  }

  /**
   * The blocks, frozen.
   *
   * Copying the array is not enough: the objects inside it are shared, so
   * `ledger.blocks[0].text = …` reaches straight into the ledger's state
   * and skips the cache invalidation. The total then keeps reporting a
   * number for a context that no longer exists.
   */
  get blocks(): readonly Readonly<Block>[] {
    return Object.freeze([...this.#blocks]);
  }

  add(block: Block): void {
    this.#assertIdle('add a block');
    if (typeof block?.id !== 'string' || block.id.length === 0) {
      throw new LedgerError('A block needs a non-empty id', 'badArgs');
    }
    if (typeof block.text !== 'string') {
      throw new LedgerError(`Block ${block.id} has no text`, 'badArgs');
    }
    if (this.#blocks.some((each) => each.id === block.id)) {
      throw new LedgerError(
        `A block with id ${JSON.stringify(block.id)} is already in the ledger`,
        'duplicateBlock',
      );
    }
    this.#blocks.push(Object.freeze({ ...block }));
    this.#invalidate();
  }

  remove(id: string): Block {
    this.#assertIdle('remove a block');
    const at = this.#blocks.findIndex((each) => each.id === id);
    if (at === -1) throw new LedgerError(`No block with id ${JSON.stringify(id)}`, 'noSuchBlock');
    const [removed] = this.#blocks.splice(at, 1);
    this.#invalidate();
    return removed!;
  }

  has(id: string): boolean {
    return this.#blocks.some((each) => each.id === id);
  }

  /** The exact text that would be sent. */
  render(): string {
    if (this.#cachedText === undefined) this.#cachedText = this.#renderSafely(this.#blocks);
    return this.#cachedText;
  }

  /**
   * Every renderer call, through a frozen snapshot.
   *
   * `readonly` is a compile-time word. Handing the real array to a
   * caller-supplied function means a `pop()` or a `sort()` inside it
   * changes the ledger without going near the cache — the reproduction
   * turned a two-block ledger into a one-block one during a render, and
   * every number after it described a context that no longer existed.
   */
  #renderSafely(blocks: readonly Block[]): string {
    const text = this.#callback(() => this.#render(Object.freeze([...blocks])));
    if (typeof text !== 'string') {
      throw new LedgerError(`The renderer returned ${typeof text}, not a string`, 'badArgs');
    }
    return text;
  }

  #countSafely(text: string): number {
    return this.#callback(() => this.#count(text));
  }

  /**
   * The one authoritative number.
   *
   * Counted from the rendered whole, never summed from parts.
   */
  total(): number {
    if (this.#cachedTotal === undefined) this.#cachedTotal = this.#countSafely(this.render());
    return this.#cachedTotal;
  }

  fits(): boolean {
    return this.total() <= this.budget;
  }

  get remaining(): number {
    return this.budget - this.total();
  }

  /**
   * What this block's TEXT counts on its own.
   *
   * The number everyone reaches for, and the one that is wrong. It ignores
   * the seams either side of the block and the framing around it, so it
   * matches neither what the block costs here nor what removing it frees.
   * Exposed so the difference can be seen rather than assumed away.
   */
  nominalCost(id: string): number {
    const block = this.#blocks.find((each) => each.id === id);
    if (!block) throw new LedgerError(`No block with id ${JSON.stringify(id)}`, 'noSuchBlock');
    return this.#countSafely(block.text);
  }

  /**
   * What removing this block would actually free, measured.
   *
   * Re-renders without it and subtracts. This is position-dependent by
   * nature: the same block frees a different amount depending on which
   * separators go with it and which seams close up behind it.
   */
  marginalCost(id: string): number {
    if (!this.has(id)) throw new LedgerError(`No block with id ${JSON.stringify(id)}`, 'noSuchBlock');
    const without = this.#blocks.filter((each) => each.id !== id);
    return this.total() - this.#countSafely(this.#renderSafely(without));
  }

  /**
   * Evict until the context fits, lowest priority first.
   *
   * Every step re-renders and re-counts. Deciding what to drop from stored
   * sizes gets the wrong answer twice: it picks the wrong block, and it
   * stops when the arithmetic says it fits rather than when it does.
   */
  fit(): FitResult {
    // A renderer that calls `fit()` mid-render evicts a block and caches
    // the new total, and then the outer render caches text from the
    // original snapshot — leaving `render()`, `total()`, and `blocks`
    // describing three different contexts.
    this.#assertIdle('fit the context');
    if (this.fits()) {
      return { fits: true, evicted: [], total: this.total(), remaining: this.remaining };
    }

    // Lowest priority first, then insertion order. Every candidate is
    // considered: a bound that shrinks as blocks leave stops partway
    // through and reports impossible while removable blocks remain.
    const order = this.#blocks
      .map((block, index) => ({ block, index }))
      .filter(({ block }) => block.pinned !== true)
      .sort((a, b) => (a.block.priority ?? 0) - (b.block.priority ?? 0) || a.index - b.index)
      .map(({ block }) => block);

    let plan = [...this.#blocks];
    let total = this.total();
    let finalText = this.render();
    const evicted: Eviction[] = [];
    const remaining = [...order];

    while (total > this.budget && remaining.length > 0) {
      const measured = remaining.map((candidate) => {
        const next = plan.filter((each) => each.id !== candidate.id);
        const text = this.#renderSafely(next);
        return { candidate, text, after: this.#countSafely(text) };
      });

      // A candidate that actually helps, in priority order — and only if
      // none does, the lowest-priority one anyway.
      //
      // Both halves matter. Taking a zero-saving removal while a helpful
      // one is available throws away context for nothing: with the right
      // seams, dropping `b` alone fits and dropping `a` first saves zero,
      // so a strictly-in-order loop discards both. And refusing
      // zero-saving removals altogether gives up when two blocks cost ten
      // together and ten apart, where both have to go.
      // Strict priority by default, because that is what the Block field
      // promises. `leastLoss` looks first for a candidate that fits the
      // budget ON ITS OWN — taking the first one that merely helps evicts
      // two blocks where one would have done.
      const chosen =
        this.#policy === 'leastLoss'
          ? (measured.find((each) => each.after <= this.budget) ??
             measured.find((each) => each.after < total) ??
             measured[0]!)
          : measured[0]!;
      evicted.push({ id: chosen.candidate.id, freed: total - chosen.after });
      plan = plan.filter((each) => each.id !== chosen.candidate.id);
      total = chosen.after;
      finalText = chosen.text;
      remaining.splice(
        remaining.findIndex((each) => each.id === chosen.candidate.id),
        1,
      );
    }

    if (total > this.budget) {
      // Nothing is committed. A fit that throws after deleting half the
      // context has destroyed the thing it was asked to preserve.
      const pinned = this.#blocks.filter((block) => block.pinned === true).map((block) => block.id);
      throw new LedgerError(
        `Cannot fit the context in ${this.budget} tokens (limit ${this.#limit} less ${this.#maxOutput} ` +
          `reserved for output); ${total} remain with everything removable gone` +
          (pinned.length > 0 ? `, held by pinned blocks: ${pinned.join(', ')}` : '') +
          '. Raise the limit, lower the reservation, or unpin something.',
        'impossible',
      );
    }

    // Every fallible call is already done. Committing and THEN counting
    // means a counter that throws on the final measurement leaves the
    // evictions applied and the caller holding an exception instead of a
    // result — the blocks are gone and nothing says which.
    this.#blocks.length = 0;
    this.#blocks.push(...plan);
    this.#cachedText = finalText;
    this.#cachedTotal = total;
    return { fits: true, evicted, total, remaining: this.budget - total };
  }

  /**
   * The claim this module makes, checked.
   *
   * Cheap enough to run in production. A ledger whose invariant is only
   * asserted in its own tests is a ledger that drifts.
   */
  verify(): void {
    const rendered = this.#countSafely(this.#renderSafely(this.#blocks));
    if (rendered !== this.total()) {
      throw new LedgerError(
        `The ledger says ${this.total()} and the rendered context counts ${rendered}`,
        'badCounter',
      );
    }
    if (this.total() + this.#maxOutput > this.#limit) {
      throw new LedgerError(
        `${this.total()} prompt tokens plus ${this.#maxOutput} reserved for output exceed the ` +
          `${this.#limit} limit`,
        'impossible',
      );
    }
  }

  #invalidate(): void {
    this.#cachedText = undefined;
    this.#cachedTotal = undefined;
  }
}
