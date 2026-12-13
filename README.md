# context-ledger

A token budget that matches the bill.

```ts
import { Ledger } from 'context-ledger';

const ledger = new Ledger({ limit: 128_000, maxOutput: 4_000, count: tokenizer });
ledger.add({ id: 'system', text: systemPrompt, pinned: true });
ledger.add({ id: 'docs',   text: retrieved,    priority: 0 });
ledger.add({ id: 'history', text: transcript,  priority: 5 });

const { evicted } = ledger.fit();
ledger.verify();          // renderedTokenCount === total() && total + maxOutput <= limit
send(ledger.render());
```

## Feeding it a real transcript

`blocksFromMessages` takes the message list an agent loop already has and returns blocks the ledger can evict safely. It recognises Anthropic Messages (`tool_use` / `tool_result`), OpenAI Chat (`tool_calls` / role `tool`), OpenAI Responses items (`function_call` / `function_call_output`, with a `reasoning` item kept with the item after it) and Vercel AI SDK messages (`tool-call` / `tool-result`).

```ts
import { Ledger, blocksFromMessages, messagesFromBlocks, parseJsonl } from 'context-ledger';

const messages = parseJsonl(fs.readFileSync('run.jsonl', 'utf8'));   // or the array you already have
const { blocks, render, unmatched } = blocksFromMessages(messages);

const ledger = new Ledger({ limit: 200_000, maxOutput: 8_000, count: tokenizer, render });
for (const block of blocks) ledger.add(block);
ledger.fit();
const toSend = messagesFromBlocks(ledger.blocks);
```

A tool call and its result are only valid together, so they become **one block**: everything from the call through the last result that answers it. Evicting one message at a time leaves half an exchange behind and the provider rejects the request.

- `system` and `developer` messages are pinned (`pinSystem: false` turns that off).
- The last group is pinned (`keepLast`, default 1).
- Everything else has priority 0, so the default policy drops the oldest group first.
- `unmatched` lists call ids with no result and result ids with no call in the input. They are reported, not repaired.
- `render` produces the surviving messages as one JSON array, and that string is what your counter is handed.

Not handled: the adapter does not check role alternation, so after eviction the first kept message may be an assistant turn. It also does not count tool definitions or the system prompt when those travel outside the message list; add them as pinned blocks with a renderer of your own.

## `count(a) + count(b) !== count(a + b)`

BPE merges across whatever boundary you hand it. Summing per-block counts is wrong once per seam, and the error accumulates with the number of blocks — so a total built by addition is confidently wrong in exactly the situation where the budget matters.

```ts
wordishCounter('hel') + wordishCounter('lo') !== wordishCounter('hello')
```

So there is one authoritative number here: the count of the **fully rendered** context. Nothing else is stored.

## And the envelope moves when a block leaves

Blocks are rendered into something — JSON, a message list, separators, framing. Remove the one in the middle and its separator goes with it. Remove the **last** one and a different amount goes.

"How big is this block" therefore has no position-independent answer. A 300-token block frees 297 here and 305 there, and a ledger that stores 300 and subtracts it is wrong both times.

```ts
ledger.nominalCost('docs')    // what the text counts alone — the number that lies
ledger.marginalCost('docs')   // what removing it actually frees — measured
```

`marginalCost` re-renders without the block and subtracts. That is the only way to get an answer the provider will agree with.

Even an empty ledger costs something: `[]` is not zero tokens, and a ledger that reports zero has already mis-budgeted the first block.

## Eviction plans, then commits

`fit()` measures every candidate at every step and never trusts a stored size. Two properties fall out of the review, and both matter:

**Nothing is committed until it fits.** A fit that throws after deleting half the context has destroyed the thing it was asked to preserve. The plan is built against a local copy; the ledger changes only once the plan is known to work.

**Every fallible call happens before the commit.** Committing and *then* counting means a tokenizer that throws on the final measurement leaves the evictions applied and the caller holding an exception instead of a result.

### Two policies, and the trade is explicit

| policy | behaviour |
|---|---|
| `priority` *(default)* | lowest priority goes first, in order, whatever the seams do — the contract the `priority` field promises |
| `leastLoss` | prefers a candidate that fits the budget **on its own**, then any that reduces the count; discards less context and **can** evict a higher-priority block ahead of a lower one |

Both exist because neither is right on its own. With a non-additive counter, two blocks can cost ten together and ten apart — each frees nothing alone and both have to go, so a rule demanding per-step savings gives up while a fit is available. And in the other direction, taking a zero-saving removal while a helpful one is available discards a block for nothing.

## Callbacks cannot reach back in

The counter and the renderer are caller-supplied, so they are caller-controlled:

- **Renderers get a frozen snapshot.** `readonly` is a compile-time word; handing over the real array means a `pop()` inside a renderer changes the ledger without going near the cache.
- **Mutation is locked out while a callback runs.** A renderer calling `add()` mid-render invalidates the cache, and then the outer call stores text and a count from the *old* snapshot — so `blocks` holds two entries while `total()` describes one, and `fits()` approves a prompt that does not fit. `fit()` is locked too.
- **The lock is depth-safe.** A renderer that calls a read nests a counter callback inside itself; a wrapper that unconditionally clears the flag hands the lock straight back.
- **Blocks come back frozen.** Copying the array is not enough when the objects inside it are shared.

## The counter is guarded

A tokenizer returning `NaN` makes every comparison false, so nothing is ever over budget and the total comes back `NaN` — a local failure turning into a provider rejection. Non-integers and negatives are refused for the same reason.

`verify()` checks both halves of the invariant and is cheap enough to run in production. A ledger whose invariant is only asserted in its own tests is a ledger that drifts.

## Known limitations

**`leastLoss` is greedy, not minimal.** It prefers a single sufficient removal and then any helpful one. A guaranteed-smallest eviction set means searching subsets, which is exponential in the block count — so this keeps more context than strict priority and is not a proof of the minimum.

**Fitting is O(n²) renders.** Every step measures every remaining candidate, because measuring is the only truth. For very large ledgers, coarsen by grouping blocks before handing them over.

**No tokenizer ships with this.** `wordishCounter` exists to demonstrate the seam in tests, not to count anything real. Pass the provider's own.

**Reentrancy is refused, not queued.** A renderer that wants to change the ledger gets an error, not a retry.

## What the adversarial review caught

Five rounds, and every finding was a way for the three views — `blocks`, `render()`, `total()` — to disagree:

- The eviction loop's bound shrank as blocks left, so it stopped partway and reported impossible while removable blocks remained.
- A failed fit had already committed its evictions.
- `ledger.blocks[0].text = …` reached into the ledger and skipped cache invalidation.
- A renderer could `pop()` the real array — including inside `verify()`, making the invariant check itself destructive.
- A renderer calling `add()` mid-render left `blocks` and `total()` describing different contexts; so did a renderer calling `fit()`.
- A nested callback cleared the outer lock.
- A counter throwing on the final count left the evictions applied.
- Requiring per-step savings gave up on a fit that was available; taking them strictly in order discarded a block for nothing.

## Test

```bash
npm install
npm test   # 62 tests: seams, positional cost, eviction policy, reentrancy, transactions, message adapters
```

## License

MIT
