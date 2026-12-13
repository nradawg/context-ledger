/**
 * Blocks from the message lists a real agent loop already has.
 *
 * A transcript cannot be trimmed one message at a time. A tool call and
 * its result are two messages (or two content parts) that the provider
 * only accepts together: drop the call and keep the result, or the other
 * way round, and the next request is rejected. So the unit of eviction is
 * a GROUP — every message from a tool call through the last result that
 * answers it — and each group becomes one block.
 *
 * Shapes recognised, by their fields rather than by a declared provider:
 *
 *   Anthropic Messages   content parts `tool_use` {id} / `tool_result` {tool_use_id}
 *   OpenAI Chat          `tool_calls[].id` / role `tool` {tool_call_id}
 *   OpenAI Responses     items `*_call` {call_id} / `*_call_output` {call_id},
 *                        and a `reasoning` item stays with the item after it
 *   Vercel AI SDK        content parts `tool-call` / `tool-result` {toolCallId}
 */

import { LedgerError } from './counter.js';
import type { Block, Renderer } from './ledger.js';

export interface MessageBlockOptions {
  /** Pin `system` and `developer` messages. Defaults to true. */
  pinSystem?: boolean;
  /** Pin this many groups at the end of the transcript. Defaults to 1. */
  keepLast?: number;
}

export interface MessageBlocks {
  /** One block per group, in transcript order; `text` is the group's messages as JSON. */
  blocks: Block[];
  /** Pass as the ledger's `render`: the surviving messages as one JSON array. */
  render: Renderer;
  /**
   * Tool call ids with no result, and result ids with no call, in the
   * input. The provider would reject these as given; nothing here repairs them.
   */
  unmatched: string[];
}

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const str = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined;

interface Ids {
  calls: string[];
  results: string[];
}

/** The tool call ids a message opens and the ones it answers. */
export function toolIds(message: unknown): Ids {
  const calls: string[] = [];
  const results: string[] = [];
  if (!isObject(message)) return { calls, results };
  const type = str(message.type) ?? '';

  // OpenAI Responses items.
  const callId = str(message.call_id);
  if (callId !== undefined) (type.endsWith('_output') ? results : calls).push(callId);

  // OpenAI Chat.
  if (Array.isArray(message.tool_calls)) {
    for (const call of message.tool_calls) {
      const id = isObject(call) ? str(call.id) : undefined;
      if (id !== undefined) calls.push(id);
    }
  }
  const toolCallId = str(message.tool_call_id);
  if (toolCallId !== undefined) results.push(toolCallId);

  // Content parts: Anthropic and the Vercel AI SDK.
  if (Array.isArray(message.content)) {
    for (const part of message.content) {
      if (!isObject(part)) continue;
      const partType = str(part.type) ?? '';
      const useId = str(part.tool_use_id);
      if (useId !== undefined) results.push(useId);
      else if (partType.endsWith('tool_use') && str(part.id) !== undefined) calls.push(part.id as string);
      const sdkId = str(part.toolCallId);
      if (sdkId !== undefined && partType === 'tool-call') calls.push(sdkId);
      if (sdkId !== undefined && partType === 'tool-result') results.push(sdkId);
    }
  }
  return { calls, results };
}

/**
 * Group a transcript so that no group can be removed and leave half a
 * tool exchange behind, and turn each group into a block.
 */
export function blocksFromMessages(
  messages: readonly unknown[],
  options: MessageBlockOptions = {},
): MessageBlocks {
  if (!Array.isArray(messages)) {
    throw new LedgerError('blocksFromMessages needs an array of messages', 'badArgs');
  }
  const keepLast = options.keepLast ?? 1;
  if (!Number.isSafeInteger(keepLast) || keepLast < 0) {
    throw new LedgerError(`keepLast must be a non-negative integer, got ${keepLast}`, 'badArgs');
  }
  const pinSystem = options.pinSystem ?? true;

  // Each group is a run of consecutive message indexes.
  const groups: number[][] = [];
  /** Which group opened each call id. */
  const owner = new Map<string, number>();
  const answered = new Set<string>();
  const orphanResults: string[] = [];

  messages.forEach((message, index) => {
    if (!isObject(message)) {
      throw new LedgerError(`Message ${index} is not an object`, 'badArgs');
    }
    const { calls, results } = toolIds(message);
    let target = groups.length;
    for (const id of results) {
      const at = owner.get(id);
      if (at === undefined) orphanResults.push(id);
      else {
        answered.add(id);
        target = Math.min(target, at);
      }
    }
    // A Responses `reasoning` item is only valid with the item after it.
    const previous = index > 0 ? messages[index - 1] : undefined;
    if (isObject(previous) && previous.type === 'reasoning') target = Math.min(target, groups.length - 1);

    if (target === groups.length) groups.push([index]);
    else {
      // Everything between the call and this result goes with them, so a
      // group is always a contiguous slice of the transcript.
      const merged = groups.splice(target).flat();
      merged.push(index);
      groups.push(merged);
      for (const [id, at] of owner) if (at > target) owner.set(id, target);
    }
    for (const id of calls) owner.set(id, groups.length - 1);
  });

  const blocks = groups.map((indexes, at): Block => {
    const first = indexes[0]!;
    const last = indexes[indexes.length - 1]!;
    const members = indexes.map((index) => messages[index] as Json);
    const system =
      pinSystem && members.some((each) => each.role === 'system' || each.role === 'developer');
    const pinned = system || at >= groups.length - keepLast;
    return {
      id: first === last ? `m${first}` : `m${first}-${last}`,
      text: JSON.stringify(members),
      ...(pinned ? { pinned: true } : {}),
    };
  });

  const unmatched = [...owner.keys()].filter((id) => !answered.has(id)).concat(orphanResults);
  return { blocks, render: messageEnvelope, unmatched };
}

/** The messages held by blocks that `blocksFromMessages` produced. */
export function messagesFromBlocks(blocks: readonly Pick<Block, 'id' | 'text'>[]): unknown[] {
  return blocks.flatMap((block) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(block.text);
    } catch {
      parsed = undefined;
    }
    if (!Array.isArray(parsed)) {
      throw new LedgerError(`Block ${block.id} does not hold a JSON array of messages`, 'badArgs');
    }
    return parsed as unknown[];
  });
}

/**
 * The surviving messages as one JSON array — the request's `messages`
 * (or `input`) field, which is what the counter is handed.
 */
export const messageEnvelope: Renderer = (blocks) => JSON.stringify(messagesFromBlocks(blocks));

/** One JSON value per non-blank line, with the line number on a bad one. */
export function parseJsonl(text: string): unknown[] {
  if (typeof text !== 'string') throw new LedgerError('parseJsonl needs a string', 'badArgs');
  const out: unknown[] = [];
  text.split(/\r?\n/).forEach((line, index) => {
    if (line.trim().length === 0) return;
    try {
      out.push(JSON.parse(line));
    } catch (error) {
      throw new LedgerError(`Line ${index + 1} is not JSON: ${(error as Error).message}`, 'badArgs');
    }
  });
  return out;
}
