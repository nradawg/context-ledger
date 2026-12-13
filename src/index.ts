/**
 * context-ledger — a token budget that matches the bill.
 *
 * Two facts break the obvious implementation, and they compound.
 *
 * SEAMS. `count(a) + count(b) !== count(a + b)`. BPE merges across
 * whatever boundary it is given, so a total summed from per-block counts
 * is wrong once per seam — forty blocks, forty errors, all in the same
 * direction.
 *
 * THE ENVELOPE. Blocks are rendered into something: JSON, a message list,
 * separators, framing. Remove one from the middle and its separator goes
 * too; remove the last and a different amount goes. "How big is this
 * block" has no position-independent answer, so a 300-token block frees
 * 297 here and 305 there.
 *
 * So nothing is stored. The rendered count is the total, a block's cost is
 * what re-rendering without it measurably frees, and `verify()` checks
 * both halves of the invariant:
 *
 *     renderedTokenCount === ledger.total()
 *     total + maxOutput <= limit
 */

export * from './counter.js';
export * from './ledger.js';
export * from './messages.js';
