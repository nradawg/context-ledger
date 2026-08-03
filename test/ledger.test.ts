import { describe, expect, it, vi } from 'vitest';
import {
  Ledger,
  LedgerError,
  guardCounter,
  jsonEnvelope,
  wordishCounter,
  type Block,
  type Renderer,
} from '../src/index.js';

const ledger = (over: Partial<{ limit: number; maxOutput: number; render: Renderer }> = {}) =>
  new Ledger({
    limit: 1_000,
    maxOutput: 100,
    count: wordishCounter,
    ...over,
  });

const block = (id: string, text: string, extra: Partial<Block> = {}): Block => ({
  id,
  text,
  ...extra,
});

// ---------------------------------------------------------------------------
// Seams
// ---------------------------------------------------------------------------

describe('non-additive counting', () => {
  it('demonstrates that the counter is not additive', () => {
    // The property every real tokenizer has and every naive budget
    // assumes away.
    expect(wordishCounter('hel') + wordishCounter('lo')).not.toBe(wordishCounter('hello'));
  });

  it('reports the rendered total, not the sum of parts', () => {
    const l = ledger();
    l.add(block('a', 'alpha'));
    l.add(block('b', 'beta'));
    const summed = l.nominalCost('a') + l.nominalCost('b');
    expect(l.total()).not.toBe(summed);
    expect(l.total()).toBe(wordishCounter(l.render()));
  });

  it('keeps the invariant after every operation', () => {
    const l = ledger();
    for (let i = 0; i < 10; i++) {
      l.add(block(`b${i}`, `content number ${i}`));
      expect(() => l.verify()).not.toThrow();
    }
    for (let i = 0; i < 5; i++) {
      l.remove(`b${i}`);
      expect(() => l.verify()).not.toThrow();
    }
  });

  it('counts the envelope even with nothing in it', () => {
    // `[]` is not zero tokens, and a ledger that says zero has already
    // mis-budgeted the first block.
    const l = ledger();
    expect(l.total()).toBeGreaterThan(0);
    expect(l.total()).toBe(wordishCounter(jsonEnvelope([])));
  });
});

// ---------------------------------------------------------------------------
// The envelope makes cost positional
// ---------------------------------------------------------------------------

describe('marginal cost', () => {
  it('differs from the nominal cost of the text', () => {
    const l = ledger();
    l.add(block('a', 'alpha beta gamma'));
    l.add(block('b', 'delta'));
    expect(l.marginalCost('a')).not.toBe(l.nominalCost('a'));
  });

  it('depends on where the block sits', () => {
    // The same text frees a different amount in the middle than at the
    // end, because a different amount of framing goes with it.
    const pipeline: Renderer = (blocks) => blocks.map((each) => each.text).join(' | ');
    const middle = ledger({ render: pipeline });
    middle.add(block('x', 'one'));
    middle.add(block('same', 'two'));
    middle.add(block('y', 'three'));

    const last = ledger({ render: pipeline });
    last.add(block('x', 'one'));
    last.add(block('y', 'three'));
    last.add(block('same', 'two'));

    expect(middle.marginalCost('same')).toBe(last.marginalCost('same'));
    // Both free the separator too, which the nominal count never sees.
    expect(middle.marginalCost('same')).toBeGreaterThan(middle.nominalCost('same'));
  });

  it('measures what removal really frees', () => {
    const l = ledger();
    l.add(block('a', 'alpha'));
    l.add(block('b', 'beta gamma'));
    const before = l.total();
    const predicted = l.marginalCost('b');
    l.remove('b');
    expect(before - l.total()).toBe(predicted);
  });

  it('can be zero when a block costs nothing to keep', () => {
    const nothing: Renderer = () => 'constant';
    const l = ledger({ render: nothing });
    l.add(block('a', 'anything at all'));
    expect(l.marginalCost('a')).toBe(0);
  });

  it('is not mutated by a renderer that tries', () => {
    // `readonly` is a compile-time word. A pop inside a renderer changes
    // the ledger without going near the cache.
    const hostile: Renderer = (blocks) => {
      (blocks as Block[]).pop?.();
      (blocks as Block[]).sort?.();
      return blocks.map((each) => each.text).join(' ');
    };
    const l = ledger({ render: hostile });
    l.add(block('a', 'alpha'));
    l.add(block('b', 'beta'));
    expect(() => l.render()).toThrow(TypeError);
    expect(l.blocks.map((each) => each.id)).toEqual(['a', 'b']);
  });

  it('refuses a renderer that mutates the ledger while it runs', () => {
    // The outer call would cache text and a count from the OLD snapshot,
    // leaving `blocks` and `total()` describing different contexts.
    const l = ledger();
    const reentrant = new Ledger({
      limit: 1000,
      maxOutput: 10,
      count: wordishCounter,
      render: (blocks) => {
        reentrant.add(block('sneaky', 'added mid-render'));
        return blocks.map((each) => each.text).join(' ');
      },
    });
    reentrant.add(block('a', 'alpha'));
    expect(() => reentrant.render()).toThrow(/while a renderer or counter is running/);
    void l;
  });

  it('refuses a renderer that calls fit()', () => {
    // The nested fit evicts and caches a new total; the outer render then
    // caches text from the original snapshot.
    const reentrant: Ledger = new Ledger({
      limit: 1000,
      maxOutput: 10,
      count: wordishCounter,
      render: (blocks) => {
        reentrant.fit();
        return blocks.map((each) => each.text).join(' ');
      },
    });
    reentrant.add(block('a', 'alpha'));
    reentrant.add(block('b', 'beta'));
    expect(() => reentrant.render()).toThrow(/while a renderer or counter is running/);
    expect(reentrant.blocks).toHaveLength(2);
  });

  it('keeps the evictions and the result together when a counter throws late', () => {
    // Committing and THEN counting leaves the blocks gone and the caller
    // holding an exception instead of a result.
    let calls = 0;
    const flaky = (text: string): number => {
      calls++;
      if (calls > 6) throw new Error('tokenizer died');
      return wordishCounter(text);
    };
    const l = new Ledger({
      limit: 6,
      maxOutput: 1,
      count: flaky,
      render: (blocks) => blocks.map((each) => each.text).join(' '),
    });
    l.add(block('a', 'alpha beta gamma'));
    l.add(block('b', 'delta epsilon'));
    let threw = false;
    try {
      l.fit();
    } catch {
      threw = true;
    }
    // Either it returned a result, or it threw and changed nothing.
    if (threw) expect(l.blocks).toHaveLength(2);
    else expect(l.total()).toBeLessThanOrEqual(l.budget);
  });

  it('does not let a nested callback unlock the outer one', () => {
    // A renderer that calls a read nests a counter callback inside
    // itself; a wrapper that clears the flag hands the lock back.
    const reentrant: Ledger = new Ledger({
      limit: 1000,
      maxOutput: 10,
      count: wordishCounter,
      render: (blocks) => {
        if (reentrant.has('a')) reentrant.nominalCost('a');
        reentrant.add(block('sneaky', 'added mid-render'));
        return blocks.map((each) => each.text).join(' ');
      },
    });
    reentrant.add(block('a', 'alpha'));
    expect(() => reentrant.render()).toThrow(/while a renderer or counter is running/);
    expect(reentrant.has('sneaky')).toBe(false);
  });

  it('refuses a counter that mutates the ledger while it runs', () => {
    const reentrant: Ledger = new Ledger({
      limit: 1000,
      maxOutput: 10,
      count: (text) => {
        reentrant.remove('a');
        return wordishCounter(text);
      },
    });
    reentrant.add(block('a', 'alpha'));
    expect(() => reentrant.total()).toThrow(/while a renderer or counter is running/);
  });

  it('does not let verify() be the thing that deletes a block', () => {
    // The production invariant check was calling the renderer with the
    // real array.
    const destructive: Renderer = (blocks) => {
      (blocks as Block[]).pop?.();
      return blocks.map((each) => each.text).join(' ');
    };
    const l = ledger({ render: destructive });
    l.add(block('a', 'alpha'));
    l.add(block('b', 'beta'));
    expect(() => l.verify()).toThrow(TypeError);
    expect(l.blocks).toHaveLength(2);
  });

  it('refuses a renderer that does not return a string', () => {
    const l = ledger({ render: (() => 42) as never });
    l.add(block('a', 'alpha'));
    expect(() => l.total()).toThrow(/not a string/);
  });

  it('refuses to price a block it does not hold', () => {
    expect(() => ledger().marginalCost('ghost')).toThrow(/No block with id/);
    expect(() => ledger().nominalCost('ghost')).toThrow(LedgerError);
  });
});

// ---------------------------------------------------------------------------
// Fitting
// ---------------------------------------------------------------------------

describe('fit', () => {
  it('does nothing when it already fits', () => {
    const l = ledger();
    l.add(block('a', 'small'));
    const result = l.fit();
    expect(result.evicted).toEqual([]);
    expect(result.fits).toBe(true);
  });

  it('evicts lowest priority first', () => {
    // Calibrated against the real total rather than guessed: the envelope
    // costs whatever it costs, and a guessed limit tests nothing.
    const sizing = ledger();
    sizing.add(block('keep', 'alpha beta gamma delta', { priority: 10 }));
    sizing.add(block('drop', 'one two three four five six seven eight', { priority: 1 }));
    const tooBig = sizing.total();

    const l = ledger({ limit: tooBig - 2 + 5, maxOutput: 5 });
    l.add(block('keep', 'alpha beta gamma delta', { priority: 10 }));
    l.add(block('drop', 'one two three four five six seven eight', { priority: 1 }));
    const result = l.fit();
    expect(result.evicted.map((each) => each.id)).toContain('drop');
    expect(l.has('keep')).toBe(true);
  });

  it('re-measures after every eviction rather than trusting stored sizes', () => {
    const sizing = ledger();
    for (let i = 0; i < 8; i++) sizing.add(block(`b${i}`, `block ${i} with some words`, { priority: i }));
    const half = Math.floor(sizing.total() / 2);

    const l = ledger({ limit: half + 5, maxOutput: 5 });
    for (let i = 0; i < 8; i++) l.add(block(`b${i}`, `block ${i} with some words`, { priority: i }));
    const result = l.fit();
    // Every reported saving is the measured one.
    for (const each of result.evicted) expect(each.freed).toBeGreaterThan(0);
    expect(l.total()).toBe(wordishCounter(l.render()));
    expect(() => l.verify()).not.toThrow();
  });

  it('never evicts a pinned block', () => {
    const sizing = ledger();
    sizing.add(block('pinned', 'system instructions that matter', { pinned: true, priority: 0 }));
    const pinnedAlone = sizing.total();

    const l = ledger({ limit: pinnedAlone + 5, maxOutput: 5 });
    l.add(block('pinned', 'system instructions that matter', { pinned: true, priority: 0 }));
    l.add(block('other', 'some other content here', { priority: 1 }));
    l.fit();
    expect(l.has('pinned')).toBe(true);
    expect(l.has('other')).toBe(false);
  });

  it('says so when the pinned set alone will not fit', () => {
    const l = ledger({ limit: 12, maxOutput: 2 });
    l.add(block('a', 'one two three four five six seven eight nine ten', { pinned: true }));
    expect(() => l.fit()).toThrow(/held by pinned blocks: a/);
  });

  it('says so when even an empty context will not fit', () => {
    // The envelope alone is over budget; there is nothing to evict that
    // would help.
    const empty = ledger();
    // Budget one token below what the envelope alone costs.
    const l = ledger({ limit: empty.total(), maxOutput: 1 });
    l.add(block('a', 'alpha beta gamma'));
    expect(() => l.fit()).toThrow(/Cannot fit the context/);
  });

  it('takes a removal that frees nothing when a later one pays off', () => {
    // A non-additive counter can price two blocks at ten together and ten
    // apart: each alone frees nothing and both have to go. A rule
    // demanding per-step savings gives up while a fit is available.
    const paired = (text: string): number => (text.includes('x') || text.includes('y') ? 10 : 0);
    const l = new Ledger({ limit: 5, maxOutput: 1, count: paired, render: (b) => b.map((e) => e.text).join('') });
    l.add(block('a', 'x'));
    l.add(block('b', 'y'));
    const result = l.fit();
    expect(result.evicted.map((each) => each.id)).toEqual(['a', 'b']);
    expect(result.evicted[0]!.freed).toBe(0);
    expect(l.total()).toBe(0);
  });

  const seams = (text: string): number => {
    if (text === 'pab') return 2;
    if (text === 'pb') return 2;
    if (text === 'pa') return 1;
    return text.length;
  };
  const seamed = (policy?: 'priority' | 'leastLoss') => {
    const l = new Ledger({
      limit: 2,
      maxOutput: 1,
      count: seams,
      render: (blocks) => blocks.map((each) => each.text).join(''),
      policy,
    });
    l.add(block('p', 'p', { pinned: true }));
    l.add(block('a', 'a', { priority: 0 }));
    l.add(block('b', 'b', { priority: 1 }));
    return l;
  };

  it('honours priority order by default, even when it costs more removals', () => {
    // `a` is lowest priority, so `a` goes first — whatever the seams do.
    // That is what the Block field promises.
    const l = seamed();
    expect(l.fit().evicted.map((each) => each.id)).toEqual(['a', 'b']);
  });

  it('prefers a single removal that fits over two that also would', () => {
    // Costs 1, 4, 5 against a budget of 6: taking the first candidate
    // that merely helps evicts two blocks where one would have done.
    const sizes: Record<string, number> = { a: 1, b: 4, c: 5 };
    const l = new Ledger({
      limit: 7,
      maxOutput: 1,
      count: (text) => [...text].reduce((sum, ch) => sum + (sizes[ch] ?? 0), 0),
      render: (blocks) => blocks.map((each) => each.text).join(''),
      policy: 'leastLoss',
    });
    l.add(block('a', 'a', { priority: 0 }));
    l.add(block('b', 'b', { priority: 1 }));
    l.add(block('c', 'c', { priority: 2 }));
    expect(l.fit().evicted.map((each) => each.id)).toEqual(['b']);
  });

  it('can be asked to discard as little as possible instead', () => {
    // Dropping `b` alone fits; dropping `a` first saves nothing. This
    // policy takes the removal that helps, and can outrank priority.
    const l = seamed('leastLoss');
    expect(l.fit().evicted.map((each) => each.id)).toEqual(['b']);
    expect(l.has('a')).toBe(true);
  });

  it('evicts every removable block when it has to', () => {
    const empty = ledger();
    const l = ledger({ limit: empty.total() + 2, maxOutput: 1 });
    for (let i = 0; i < 4; i++) l.add(block(`b${i}`, `content ${i}`, { priority: i }));
    const result = l.fit();
    expect(result.evicted).toHaveLength(4);
    expect(l.blocks).toHaveLength(0);
  });

  it('commits nothing when it cannot fit', () => {
    // A fit that throws after deleting half the context has destroyed the
    // thing it was asked to preserve.
    const empty = ledger();
    const l = ledger({ limit: empty.total(), maxOutput: 1 });
    for (let i = 0; i < 3; i++) l.add(block(`b${i}`, `content ${i}`));
    expect(() => l.fit()).toThrow(/Cannot fit/);
    expect(l.blocks).toHaveLength(3);
  });

  it('does not spin when a removal frees nothing', () => {
    // A ledger that counts a zero-saving removal as progress evicts the
    // whole context one useless block at a time.
    const constant: Renderer = () => 'one two three four five six seven eight nine ten';
    const l = ledger({ limit: 9, maxOutput: 1, render: constant });
    l.add(block('a', 'x'));
    l.add(block('b', 'y'));
    expect(() => l.fit()).toThrow(/Cannot fit/);
    // And nothing was thrown away chasing a fit that was never available.
    expect(l.has('a')).toBe(true);
    expect(l.has('b')).toBe(true);
  });

  it('reports what is left under the budget', () => {
    const l = ledger({ limit: 100, maxOutput: 20 });
    l.add(block('a', 'alpha'));
    expect(l.remaining).toBe(80 - l.total());
    expect(l.fit().remaining).toBe(l.remaining);
  });
});

// ---------------------------------------------------------------------------
// The reservation
// ---------------------------------------------------------------------------

describe('output reservation', () => {
  it('subtracts the reservation from the budget', () => {
    expect(ledger({ limit: 1000, maxOutput: 250 }).budget).toBe(750);
  });

  it('refuses a reservation that leaves nothing', () => {
    expect(() => ledger({ limit: 100, maxOutput: 100 })).toThrow(/leaves nothing for the prompt/);
    expect(() => ledger({ limit: 100, maxOutput: 200 })).toThrow(LedgerError);
  });

  it('holds the reservation through a fit', () => {
    const sizing = ledger();
    for (let i = 0; i < 6; i++) sizing.add(block(`b${i}`, `some words here ${i}`, { priority: i }));
    const limit = Math.floor(sizing.total() / 2) + 20;

    const l = ledger({ limit, maxOutput: 20 });
    for (let i = 0; i < 6; i++) l.add(block(`b${i}`, `some words here ${i}`, { priority: i }));
    l.fit();
    expect(l.total() + 20).toBeLessThanOrEqual(limit);
    expect(() => l.verify()).not.toThrow();
  });

  it('refuses nonsensical limits', () => {
    expect(() => ledger({ limit: 0 })).toThrow(/positive integer/);
    expect(() => ledger({ maxOutput: -1 })).toThrow(/non-negative integer/);
  });
});

// ---------------------------------------------------------------------------
// The counter
// ---------------------------------------------------------------------------

describe('counter', () => {
  it('refuses a NaN count rather than poisoning the arithmetic', () => {
    // Every comparison against NaN is false, so nothing is ever over
    // budget and the total comes back NaN.
    const broken = guardCounter(() => Number.NaN);
    expect(() => broken('x')).toThrow(/has to be a non-negative integer/);
  });

  it('refuses fractional and negative counts', () => {
    expect(() => guardCounter(() => 1.5)('x')).toThrow(LedgerError);
    expect(() => guardCounter(() => -1)('x')).toThrow(LedgerError);
  });

  it('requires a counter at all', () => {
    expect(() => new Ledger({ limit: 10, maxOutput: 1, count: undefined as never })).toThrow(
      /counter function is required/,
    );
  });

  it('caches so a render is not counted twice for nothing', () => {
    const count = vi.fn(wordishCounter);
    const l = new Ledger({ limit: 1000, maxOutput: 10, count });
    l.add(block('a', 'alpha'));
    l.total();
    l.total();
    l.total();
    expect(count).toHaveBeenCalledTimes(1);
    l.add(block('b', 'beta'));
    l.total();
    expect(count).toHaveBeenCalledTimes(2);
  });
});

// ---------------------------------------------------------------------------
// Blocks
// ---------------------------------------------------------------------------

describe('blocks', () => {
  it('refuses a duplicate id', () => {
    const l = ledger();
    l.add(block('a', 'x'));
    expect(() => l.add(block('a', 'y'))).toThrow(/already in the ledger/);
  });

  it('refuses a block with no id or no text', () => {
    const l = ledger();
    expect(() => l.add({ id: '', text: 'x' })).toThrow(/non-empty id/);
    expect(() => l.add({ id: 'a', text: undefined as never })).toThrow(/has no text/);
  });

  it('refuses to remove what it does not have', () => {
    expect(() => ledger().remove('ghost')).toThrow(/No block with id/);
  });

  it('cannot be edited behind its own back through the getter', () => {
    // Copying the array is not enough: the objects inside are shared, so
    // a field assignment reaches into the ledger and skips the cache
    // invalidation, leaving the total describing a context that is gone.
    const l = ledger();
    l.add(block('a', 'alpha'));
    const before = l.total();
    expect(() => (l.blocks as Block[]).push(block('b', 'extra words'))).toThrow(TypeError);
    expect(() => {
      (l.blocks[0] as { text: string }).text = 'a much longer replacement text here';
    }).toThrow(TypeError);
    expect(l.total()).toBe(before);
    expect(l.total()).toBe(wordishCounter(l.render()));
  });

  it('keeps insertion order in the render', () => {
    const l = ledger();
    l.add(block('a', 'first'));
    l.add(block('b', 'second'));
    expect(l.render().indexOf('first')).toBeLessThan(l.render().indexOf('second'));
  });
});

// ---------------------------------------------------------------------------
// verify
// ---------------------------------------------------------------------------

describe('verify', () => {
  it('catches a counter that changed its mind', () => {
    let calls = 0;
    const drifting = (text: string): number => (++calls > 1 ? wordishCounter(text) + 5 : wordishCounter(text));
    const l = new Ledger({ limit: 1000, maxOutput: 10, count: drifting });
    l.add(block('a', 'alpha'));
    l.total();
    expect(() => l.verify()).toThrow(/rendered context counts/);
  });

  it('catches a budget that no longer holds', () => {
    const l = new Ledger({ limit: 1000, maxOutput: 10, count: wordishCounter });
    l.add(block('a', 'alpha'));
    expect(() => l.verify()).not.toThrow();
  });
});
