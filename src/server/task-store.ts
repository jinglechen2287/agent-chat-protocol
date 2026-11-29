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

import type { ChatEventOf, ChatStreamEvent } from "../events";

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
  /**
   * Notifies current subscribers of the event and keeps it for replay. A
   * fragment (`assistant_text_delta`, `view_line`, `html_delta`) is
   * accumulated per message index, outside the replay buffer: a fragment per
   * token would make every reattach replay thousands of frames to rebuild
   * content the completed message supersedes. Every other event is appended to
   * `task.events`.
   */
  push(task: TurnTask, ev: ChatStreamEvent): void;
  /**
   * Everything a (re)attaching client needs, in order: `task.events`, then for
   * each in-flight message, by index: one `assistant_text_delta` holding its
   * text so far, its `view_line` events in arrival order, and one `html_delta`
   * holding its html so far. Empty parts are left out. A client that applies
   * these lands where a continuously connected one already is.
   */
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
  viewLines: ChatEventOf<"view_line">[];
  html: string;
}

/** The store's own record of a task: the handle it gave out, and the state no
 * caller touches. */
interface Entry {
  task: { id: string; events: ChatStreamEvent[]; done: boolean; abort: AbortController };
  /** Fragments keyed by message index. */
  scratch: Map<number, MessageScratch>;
  subscribers: Set<Listener>;
  timer?: ReturnType<typeof setTimeout>;
}

const DEFAULT_COMPLETE_TTL_MS = 5 * 60_000;

/** The events an in-flight assistant message resolves into. Once one is
 * buffered, every fragment held so far describes content the transcript now
 * owns. */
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
    scratch = { text: "", viewLines: [], html: "" };
    entry.scratch.set(index, scratch);
  }
  return scratch;
}

/** Keeps `ev` for replay: a fragment in its message's scratch, anything else
 * in the buffer. */
function keep(entry: Entry, ev: ChatStreamEvent): void {
  switch (ev.type) {
    case "assistant_text_delta":
      scratchFor(entry, ev.index).text += ev.delta;
      return;
    case "view_line":
      scratchFor(entry, ev.index).viewLines.push(ev);
      return;
    case "html_delta":
      scratchFor(entry, ev.index).html += ev.delta;
      return;
    default:
      if (COMPLETES_MESSAGE.has(ev.type)) entry.scratch.clear();
      entry.task.events.push(ev);
  }
}

/** One message's scratch as the events that rebuild it. */
function scratchEvents(index: number, scratch: MessageScratch): ChatStreamEvent[] {
  const events: ChatStreamEvent[] = [];
  if (scratch.text) events.push({ type: "assistant_text_delta", index, delta: scratch.text });
  events.push(...scratch.viewLines);
  if (scratch.html) events.push({ type: "html_delta", index, delta: scratch.html });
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
      const pending = [...entry.scratch.entries()]
        .sort(([a], [b]) => a - b)
        .flatMap(([index, scratch]) => scratchEvents(index, scratch));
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
