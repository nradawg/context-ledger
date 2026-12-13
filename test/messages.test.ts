import { describe, expect, it } from 'vitest';
import {
  Ledger,
  LedgerError,
  blocksFromMessages,
  messageEnvelope,
  messagesFromBlocks,
  parseJsonl,
  toolIds,
  wordishCounter,
} from '../src/index.js';

const anthropic = [
  { role: 'user', content: 'What is the weather in Paris?' },
  {
    role: 'assistant',
    content: [
      { type: 'text', text: 'Let me check.' },
      { type: 'tool_use', id: 'toolu_1', name: 'weather', input: { city: 'Paris' } },
    ],
  },
  { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'Sunny, 21C' }] },
  { role: 'assistant', content: 'It is sunny and 21C in Paris.' },
  { role: 'user', content: 'And tomorrow?' },
];

const openaiChat = [
  { role: 'system', content: 'You are terse.' },
  { role: 'user', content: 'Weather in Paris and Rome?' },
  {
    role: 'assistant',
    content: null,
    tool_calls: [
      { id: 'call_a', type: 'function', function: { name: 'weather', arguments: '{"city":"Paris"}' } },
      { id: 'call_b', type: 'function', function: { name: 'weather', arguments: '{"city":"Rome"}' } },
    ],
  },
  { role: 'tool', tool_call_id: 'call_a', content: 'Sunny' },
  { role: 'tool', tool_call_id: 'call_b', content: 'Rain' },
  { role: 'assistant', content: 'Paris sunny, Rome rain.' },
  { role: 'user', content: 'Thanks.' },
];

const responses = [
  { role: 'user', content: 'Weather in Paris?' },
  { type: 'reasoning', id: 'rs_1', summary: [] },
  { type: 'function_call', call_id: 'call_r', name: 'weather', arguments: '{"city":"Paris"}' },
  { type: 'function_call_output', call_id: 'call_r', output: 'Sunny' },
  { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Sunny.' }] },
];

const aiSdk = [
  { role: 'user', content: 'Weather in Paris?' },
  {
    role: 'assistant',
    content: [{ type: 'tool-call', toolCallId: 'tc_1', toolName: 'weather', input: { city: 'Paris' } }],
  },
  {
    role: 'tool',
    content: [{ type: 'tool-result', toolCallId: 'tc_1', toolName: 'weather', output: { type: 'text', value: 'Sunny' } }],
  },
  { role: 'assistant', content: [{ type: 'text', text: 'Sunny.' }] },
];

const ids = (messages: readonly unknown[], options = {}) =>
  blocksFromMessages(messages, options).blocks.map((block) => block.id);

describe('toolIds', () => {
  it('reads call and result ids from each provider shape', () => {
    expect(toolIds(anthropic[1])).toEqual({ calls: ['toolu_1'], results: [] });
    expect(toolIds(anthropic[2])).toEqual({ calls: [], results: ['toolu_1'] });
    expect(toolIds(openaiChat[2])).toEqual({ calls: ['call_a', 'call_b'], results: [] });
    expect(toolIds(openaiChat[3])).toEqual({ calls: [], results: ['call_a'] });
    expect(toolIds(responses[2])).toEqual({ calls: ['call_r'], results: [] });
    expect(toolIds(responses[3])).toEqual({ calls: [], results: ['call_r'] });
    expect(toolIds(aiSdk[1])).toEqual({ calls: ['tc_1'], results: [] });
    expect(toolIds(aiSdk[2])).toEqual({ calls: [], results: ['tc_1'] });
    expect(toolIds('nope')).toEqual({ calls: [], results: [] });
  });
});

describe('blocksFromMessages grouping', () => {
  it('keeps an Anthropic tool_use with its tool_result', () => {
    expect(ids(anthropic)).toEqual(['m0', 'm1-2', 'm3', 'm4']);
  });

  it('keeps OpenAI Chat parallel tool calls with every result', () => {
    expect(ids(openaiChat)).toEqual(['m0', 'm1', 'm2-4', 'm5', 'm6']);
  });

  it('keeps a Responses reasoning item, its call, and the output together', () => {
    expect(ids(responses)).toEqual(['m0', 'm1-3', 'm4']);
  });

  it('keeps Vercel AI SDK tool-call and tool-result together', () => {
    expect(ids(aiSdk)).toEqual(['m0', 'm1-2', 'm3']);
  });

  it('pulls messages between a call and a late result into the group', () => {
    const late = [
      { role: 'assistant', tool_calls: [{ id: 'x' }] },
      { role: 'user', content: 'still there?' },
      { role: 'tool', tool_call_id: 'x', content: 'done' },
      { role: 'user', content: 'ok' },
    ];
    expect(ids(late)).toEqual(['m0-2', 'm3']);
  });

  it('pins system messages and the last group by default', () => {
    const { blocks } = blocksFromMessages(openaiChat);
    expect(blocks.filter((block) => block.pinned).map((block) => block.id)).toEqual(['m0', 'm6']);
  });

  it('honours pinSystem and keepLast', () => {
    const { blocks } = blocksFromMessages(openaiChat, { pinSystem: false, keepLast: 2 });
    expect(blocks.filter((block) => block.pinned).map((block) => block.id)).toEqual(['m5', 'm6']);
    expect(blocksFromMessages(openaiChat, { keepLast: 0 }).blocks.filter((b) => b.pinned)).toHaveLength(1);
  });

  it('reports calls without results and results without calls', () => {
    const broken = [
      { role: 'assistant', tool_calls: [{ id: 'never_answered' }] },
      { role: 'tool', tool_call_id: 'never_called', content: '?' },
    ];
    expect(blocksFromMessages(broken).unmatched).toEqual(['never_answered', 'never_called']);
    expect(blocksFromMessages(anthropic).unmatched).toEqual([]);
  });

  it('refuses bad input', () => {
    expect(() => blocksFromMessages('x' as never)).toThrow(LedgerError);
    expect(() => blocksFromMessages([1])).toThrow(/Message 0/);
    expect(() => blocksFromMessages([], { keepLast: -1 })).toThrow(/keepLast/);
    expect(blocksFromMessages([]).blocks).toEqual([]);
  });
});

describe('round trip through a ledger', () => {
  it('renders exactly the original messages when nothing is evicted', () => {
    const { blocks, render } = blocksFromMessages(anthropic);
    expect(render(blocks)).toBe(JSON.stringify(anthropic));
    expect(messagesFromBlocks(blocks)).toEqual(anthropic);
  });

  it('evicts oldest first and never splits a tool exchange', () => {
    for (const transcript of [anthropic, openaiChat, responses, aiSdk]) {
      const { blocks, render } = blocksFromMessages(transcript);
      const full = wordishCounter(JSON.stringify(transcript));
      const ledger = new Ledger({ limit: full - 1, maxOutput: 5, count: wordishCounter, render });
      for (const block of blocks) ledger.add(block);
      const { evicted } = ledger.fit();
      ledger.verify();
      expect(evicted.length).toBeGreaterThan(0);
      const kept = messagesFromBlocks(ledger.blocks);
      expect(ledger.render()).toBe(JSON.stringify(kept));
      expect(blocksFromMessages(kept).unmatched).toEqual([]);
      expect(kept[kept.length - 1]).toEqual(transcript[transcript.length - 1]);
    }
  });

  it('drops the whole tool group, not half of it', () => {
    const { blocks, render } = blocksFromMessages(openaiChat);
    const ledger = new Ledger({ limit: 100, maxOutput: 5, count: wordishCounter, render });
    for (const block of blocks) ledger.add(block);
    const { evicted } = ledger.fit();
    expect(evicted.map((each) => each.id)).toEqual(['m1', 'm2-4']);
    const kept = messagesFromBlocks(ledger.blocks) as { role: string }[];
    expect(kept.map((each) => each.role)).toEqual(['system', 'assistant', 'user']);
  });

  it('messageEnvelope rejects blocks that are not message groups', () => {
    expect(() => messageEnvelope([{ id: 'a', text: 'plain text' }])).toThrow(/Block a/);
    expect(() => messagesFromBlocks([{ id: 'b', text: '{"role":"user"}' }])).toThrow(LedgerError);
  });
});

describe('parseJsonl', () => {
  it('parses one message per line and skips blank lines', () => {
    const text = anthropic.map((each) => JSON.stringify(each)).join('\n') + '\n\n';
    expect(parseJsonl(text)).toEqual(anthropic);
    expect(parseJsonl('{"a":1}\r\n{"a":2}')).toEqual([{ a: 1 }, { a: 2 }]);
  });

  it('names the bad line', () => {
    expect(() => parseJsonl('{"a":1}\n{oops')).toThrow(/Line 2/);
    expect(() => parseJsonl(5 as never)).toThrow(LedgerError);
  });
});
