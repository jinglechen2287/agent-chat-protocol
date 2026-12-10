/**
 * In-memory registry of in-flight turns, keyed by client-supplied turn id.
 * Survives client disconnects so a refresh (or a phone waking up) can
 * reattach to the same run instead of killing it: write `replay(task)`, then
 * `subscribe` for live events. Push is synchronous, so done in one tick there
 * is no gap between replay and subscription.
 *
 * Completed tasks linger for a TTL so a reattach shortly after the turn
 * finishes still finds the buffered terminal event.
 */

import { isTerminalEvent, type ChatEventOf, type ChatStreamEvent } from "../events";

export interface TurnTask {
  readonly id: string;
  /** Every buffered event so far, in order: the replay buffer. Fragments
   * never enter it (see {@link TaskStore.push}). Read it; don't mutate it. */
  readonly events: ChatStreamEvent[];
  readonly done: boolean;
  /** Abort this to cancel the underlying run (wire it into the runner). */
  readonly abort: AbortController;
}

export interface TaskStoreOptions {
  /** How long a completed task stays reattachable. Default 5 minutes. */
  completeTtlMs?: number;
}

export interface CompleteOptions {
  /** Overrides the store-level TTL for this task. */
  ttlMs?: number;
}

type Listener = (ev: ChatStreamEvent) => void;

export interface TaskStore {
  get(id: string): TurnTask | undefined;
  /** Returns the existing task when the id is already registered. */
  create(id: string): TurnTask;
  /** Notifies current subscribers of the event and keeps it for replay. A fragment (`assistant_text_delta`, `thinking_delta`, `view_line`, `html_delta`, `block_delta`) is accumulated outside the replay buffer, per message index and, for a block, per block id: a fragment per token would make every reattach replay thousands of frames to rebuild content the completed message supersedes. Every other event is appended to `task.events`. A completed message drops its fragments. `thinking_delta` scratch also clears whenever `thinking`, prose, `view_line`, `html_delta`, `block_delta`, `tool_use`, `media`, `user_message`, or `block_start` arrives so only the current reasoning phase replays. `block`, `block_error` and `block_end` arrive when their message completes, so each drops that message's fragments and its own block's. The turn's terminal event drops every fragment still held. */
  push(task: TurnTask, ev: ChatStreamEvent): void;
  /** Everything a (re)attaching client needs, in order: `task.events`, then for each in-flight message, by index: one `assistant_text_delta` holding its text so far, its `view_line` events in arrival order, one `html_delta` holding its html so far, one `block_delta` per open block holding its body so far (in the order the blocks started), and one `thinking_delta` holding any active reasoning phase. Empty parts are left out. A client that applies these lands where a continuously connected one already is. */
  replay(task: TurnTask): ChatStreamEvent[];
  /** Returns an unsubscribe function. A stale handle (deleted or replaced)
   * hears nothing, and its unsubscribe does nothing. */
  subscribe(task: TurnTask, listener: Listener): () => void;
  /** Marks the task done and schedules its removal after the TTL. */
  complete(task: TurnTask, options?: CompleteOptions): void;
  /** Aborts the task's signal. Returns false when the id is unknown. */
  cancel(id: string): boolean;
  /** Removes the task immediately, clearing any pending TTL timer. */
  delete(id: string): void;
}

/** One in-flight message's fragments so far. */
interface MessageScratch {
  text: string;
  thinking: string;
  viewLines: ChatEventOf<"view_line">[];
  html: string;
}

/** One open registered block's body so far, and the message it is in. */
interface BlockScratch {
  index: number;
  content: string;
}

/** The store's own record of a task: the handle it gave out, and the state no
 * caller touches. */
interface Entry {
  task: { id: string; events: ChatStreamEvent[]; done: boolean; abort: AbortController };
  /** Fragments keyed by message index. */
  scratch: Map<number, MessageScratch>;
  /** Open registered blocks keyed by id, in the order they started. Each block's own last event drops it, not its message's completion: the bridge ends a message's blocks after its `assistant_text`. */
  blocks: Map<string, BlockScratch>;
  subscribers: Set<Listener>;
  timer?: ReturnType<typeof setTimeout>;
}

const DEFAULT_COMPLETE_TTL_MS = 5 * 60_000;

/** The events an in-flight assistant message resolves into. Once one is buffered, every message fragment held so far describes content the transcript now owns. */
const COMPLETES_MESSAGE: ReadonlySet<ChatStreamEvent["type"]> = new Set([
  "assistant_text",
  "question",
  "controls",
  "plan",
  "view",
  "html",
]);

/** Iterates a snapshot so a subscriber unsubscribing mid-notification doesn't
 * cause its peers to be skipped, and a broken one can't block the rest. */
function notify(entry: Entry, ev: ChatStreamEvent): void {
  for (const listener of [...entry.subscribers]) {
    try {
      listener(ev);
    } catch {
      // A broken subscriber must not block buffer growth or other listeners.
    }
  }
}

/** The scratch for `index`, made on first use. */
function scratchFor(entry: Entry, index: number): MessageScratch {
  let scratch = entry.scratch.get(index);
  if (!scratch) {
    scratch = { text: "", thinking: "", viewLines: [], html: "" };
    entry.scratch.set(index, scratch);
  }
  return scratch;
}

/** Drops held reasoning fragments (for one message index, or across every
 * in-flight message when omitted), pruning scratch entries that become empty. */
function clearThinking(entry: Entry, onlyIndex?: number): void {
  const clearAt = (index: number, scratch: MessageScratch): void => {
    if (!scratch.thinking) return;
    scratch.thinking = "";
    if (!scratch.text && scratch.viewLines.length === 0 && !scratch.html) {
      entry.scratch.delete(index);
    }
  };
  if (onlyIndex !== undefined) {
    const scratch = entry.scratch.get(onlyIndex);
    if (scratch) clearAt(onlyIndex, scratch);
    return;
  }
  for (const [index, scratch] of entry.scratch) clearAt(index, scratch);
}

/** Keeps `ev` for replay: a fragment in its message's or its block's scratch, anything else in the buffer. */
function keep(entry: Entry, ev: ChatStreamEvent): void {
  switch (ev.type) {
    case "assistant_text_delta": {
      const scratch = scratchFor(entry, ev.index);
      scratch.text += ev.delta;
      if (ev.delta) scratch.thinking = "";
      return;
    }
    case "thinking_delta":
      scratchFor(entry, ev.index).thinking += ev.delta;
      return;
    case "view_line": {
      const scratch = scratchFor(entry, ev.index);
      scratch.viewLines.push(ev);
      scratch.thinking = "";
      return;
    }
    case "html_delta": {
      const scratch = scratchFor(entry, ev.index);
      scratch.html += ev.delta;
      scratch.thinking = "";
      return;
    }
    case "block_delta": {
      // A block the store never saw start has no message to replay under.
      const block = entry.blocks.get(ev.id);
      if (block) {
        block.content += ev.delta;
        if (ev.delta) clearThinking(entry, block.index);
      }
      return;
    }
    case "thinking":
    case "tool_use":
    case "media":
    case "user_message":
      clearThinking(entry);
      break;
    case "block_start":
      clearThinking(entry);
      entry.blocks.set(ev.id, { index: ev.index, content: "" });
      break;
    case "block":
    case "block_error":
    case "block_end": {
      // Each arrives when its message completes, so that message's fragments go with the block's own.
      const block = entry.blocks.get(ev.id);
      if (block) entry.scratch.delete(block.index);
      entry.blocks.delete(ev.id);
      break;
    }
  }
  // A completed message's content is the transcript's now. After the turn's terminal event nothing is in flight, so no fragment follows it in replay.
  if (COMPLETES_MESSAGE.has(ev.type) || isTerminalEvent(ev)) entry.scratch.clear();
  if (isTerminalEvent(ev)) entry.blocks.clear();
  entry.task.events.push(ev);
}

/** One message's non-thinking scratch as the events that rebuild it. */
function scratchEvents(index: number, scratch: MessageScratch | undefined): ChatStreamEvent[] {
  if (!scratch) return [];
  const events: ChatStreamEvent[] = [];
  if (scratch.text) events.push({ type: "assistant_text_delta", index, delta: scratch.text });
  events.push(...scratch.viewLines);
  if (scratch.html) events.push({ type: "html_delta", index, delta: scratch.html });
  return events;
}

/** The active reasoning scratch for `index`, emitted after text/view/html/block
 * deltas so a reasoning phase that began after them replays in live order. */
function thinkingEvents(index: number, scratch: MessageScratch | undefined): ChatStreamEvent[] {
  return scratch?.thinking ? [{ type: "thinking_delta", index, delta: scratch.thinking }] : [];
}

/** The open blocks of message `index` as the deltas that rebuild them. */
function blockEvents(blocks: ReadonlyMap<string, BlockScratch>, index: number): ChatStreamEvent[] {
  const events: ChatStreamEvent[] = [];
  for (const [id, block] of blocks) {
    if (block.index === index && block.content) events.push({ type: "block_delta", id, delta: block.content });
  }
  return events;
}

export function createTaskStore(options: TaskStoreOptions = {}): TaskStore {
  const defaultTtl = options.completeTtlMs ?? DEFAULT_COMPLETE_TTL_MS;
  const entries = new Map<string, Entry>();

  /** The entry behind `task`, or undefined for a stale handle (its id deleted
   * or given to a new task): a replaced id must not receive the old run's
   * events. */
  const entryOf = (task: TurnTask): Entry | undefined => {
    const entry = entries.get(task.id);
    return entry?.task === task ? entry : undefined;
  };

  /** The entry when `task` can still take events. Late callbacks arriving
   * after completion are ignored: a terminal event must be the last thing in
   * the buffer. */
  const liveEntry = (task: TurnTask): Entry | undefined => {
    const entry = entryOf(task);
    return entry && !entry.task.done ? entry : undefined;
  };

  return {
    get(id) {
      return entries.get(id)?.task;
    },

    create(id) {
      const existing = entries.get(id);
      if (existing) return existing.task;
      const entry: Entry = {
        task: { id, events: [], done: false, abort: new AbortController() },
        scratch: new Map(),
        blocks: new Map(),
        subscribers: new Set(),
      };
      entries.set(id, entry);
      return entry.task;
    },

    push(task, ev) {
      const entry = liveEntry(task);
      if (!entry) return;
      keep(entry, ev);
      notify(entry, ev);
    },

    replay(task) {
      const entry = entryOf(task);
      if (!entry) return [...task.events];
      const indexes = new Set(entry.scratch.keys());
      for (const block of entry.blocks.values()) indexes.add(block.index);
      const pending = [...indexes]
        .sort((a, b) => a - b)
        .flatMap((index) => [
          ...scratchEvents(index, entry.scratch.get(index)),
          ...blockEvents(entry.blocks, index),
          ...thinkingEvents(index, entry.scratch.get(index)),
        ]);
      return [...entry.task.events, ...pending];
    },

    subscribe(task, listener) {
      const entry = entryOf(task);
      if (!entry) return () => {};
      entry.subscribers.add(listener);
      return () => {
        entry.subscribers.delete(listener);
      };
    },

    complete(task, completeOptions = {}) {
      // A stale handle must not schedule a TTL timer: it would reap a live
      // replacement task under the same id.
      const entry = liveEntry(task);
      if (!entry) return;
      entry.task.done = true;
      // The buffered terminal event and the persisted transcript are now
      // authoritative; nothing should replay half-written content over them.
      entry.scratch.clear();
      entry.blocks.clear();
      const timer = setTimeout(() => {
        entries.delete(task.id);
      }, completeOptions.ttlMs ?? defaultTtl);
      // Node and Bun: a finished turn must not keep the process alive.
      (timer as { unref?: () => void }).unref?.();
      entry.timer = timer;
    },

    cancel(id) {
      const entry = entries.get(id);
      if (!entry) return false;
      entry.task.abort.abort();
      return true;
    },

    delete(id) {
      const entry = entries.get(id);
      if (!entry) return;
      if (entry.timer) clearTimeout(entry.timer);
      entries.delete(id);
    },
  };
}
