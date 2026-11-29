import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatEventOf, ChatStreamEvent } from "../src/index";
import { createTaskStore } from "../src/server/index";

const textEvent = (text: string): ChatStreamEvent => ({
  type: "assistant_text",
  text,
});

const deltaEvent = (index: number, delta: string): ChatEventOf<"assistant_text_delta"> => ({
  type: "assistant_text_delta",
  index,
  delta,
});

describe("createTaskStore", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("creates a task once and returns the same instance after", () => {
    const store = createTaskStore();
    const task = store.create("t1");
    expect(store.create("t1")).toBe(task);
    expect(store.get("t1")).toBe(task);
    expect(store.get("nope")).toBeUndefined();
  });

  it("buffers pushed events and notifies subscribers", () => {
    const store = createTaskStore();
    const task = store.create("t1");
    const seen: ChatStreamEvent[] = [];
    const unsub = store.subscribe(task, (ev) => seen.push(ev));
    store.push(task, textEvent("a"));
    unsub();
    store.push(task, textEvent("b"));
    expect(seen).toEqual([textEvent("a")]);
    expect(task.events).toEqual([textEvent("a"), textEvent("b")]);
  });

  it("a throwing subscriber does not block others or the buffer", () => {
    const store = createTaskStore();
    const task = store.create("t1");
    const seen: ChatStreamEvent[] = [];
    store.subscribe(task, () => {
      throw new Error("broken");
    });
    store.subscribe(task, (ev) => seen.push(ev));
    store.push(task, textEvent("a"));
    expect(seen).toEqual([textEvent("a")]);
    expect(task.events).toHaveLength(1);
  });

  it("complete marks done and drops the task after the TTL", () => {
    const store = createTaskStore({ completeTtlMs: 1000 });
    const task = store.create("t1");
    store.complete(task);
    expect(task.done).toBe(true);
    expect(store.get("t1")).toBe(task);
    vi.advanceTimersByTime(999);
    expect(store.get("t1")).toBe(task);
    vi.advanceTimersByTime(1);
    expect(store.get("t1")).toBeUndefined();
  });

  it("cancel aborts the task signal and reports whether it existed", () => {
    const store = createTaskStore();
    const task = store.create("t1");
    expect(task.abort.signal.aborted).toBe(false);
    expect(store.cancel("t1")).toBe(true);
    expect(task.abort.signal.aborted).toBe(true);
    expect(store.cancel("nope")).toBe(false);
  });

  it("delete removes the task and clears any pending cleanup timer", () => {
    const store = createTaskStore({ completeTtlMs: 1000 });
    const task = store.create("t1");
    store.complete(task);
    store.delete("t1");
    expect(store.get("t1")).toBeUndefined();
    // A recreated task under the same id must not be reaped by the old timer.
    const replacement = store.create("t1");
    vi.advanceTimersByTime(2000);
    expect(store.get("t1")).toBe(replacement);
  });

  it("ignores complete through a stale handle after delete and recreate", () => {
    const store = createTaskStore({ completeTtlMs: 1000 });
    const stale = store.create("t1");
    store.delete("t1");
    const replacement = store.create("t1");
    // Completing the old run's handle must not mark it done or schedule a
    // TTL timer that would reap the live replacement task under the same id.
    store.complete(stale);
    expect(stale.done).toBe(false);
    vi.advanceTimersByTime(2000);
    expect(store.get("t1")).toBe(replacement);
    store.push(replacement, textEvent("current"));
    expect(replacement.events).toEqual([textEvent("current")]);
  });

  it("ignores pushes after completion", () => {
    const store = createTaskStore();
    const task = store.create("t1");
    store.push(task, textEvent("a"));
    store.complete(task);
    store.push(task, textEvent("late"));
    expect(task.events).toEqual([textEvent("a")]);
  });

  describe("streamed fragments", () => {
    const line = (index: number, id: string): ChatEventOf<"view_line"> => ({
      type: "view_line",
      index,
      component: { id, type: "Divider" },
    });
    const html = (index: number, chunk: string): ChatEventOf<"html_delta"> => ({
      type: "html_delta",
      index,
      delta: chunk,
    });

    it("notifies subscribers of every fragment kind without entering the replay buffer", () => {
      const store = createTaskStore();
      const task = store.create("t1");
      const seen: ChatStreamEvent[] = [];
      store.subscribe(task, (ev) => seen.push(ev));
      store.push(task, deltaEvent(0, "Hel"));
      store.push(task, line(0, "root"));
      store.push(task, html(0, "<p>a</p>\n"));
      expect(seen).toEqual([deltaEvent(0, "Hel"), line(0, "root"), html(0, "<p>a</p>\n")]);
      expect(task.events).toEqual([]);
    });

    it("buffers every other event", () => {
      const store = createTaskStore();
      const task = store.create("t1");
      store.push(task, { type: "stderr", chunk: "x" });
      store.push(task, textEvent("a"));
      expect(task.events).toHaveLength(2);
    });

    it("replays the buffer, then each message's text, view lines and html", () => {
      const store = createTaskStore();
      const task = store.create("t1");
      store.push(task, { type: "stderr", chunk: "x" });
      store.push(task, deltaEvent(0, "a"));
      store.push(task, html(0, "x\n"));
      store.push(task, line(0, "root"));
      store.push(task, deltaEvent(0, "b"));
      store.push(task, line(0, "s1"));
      store.push(task, html(0, "y\n"));
      expect(store.replay(task)).toEqual([
        { type: "stderr", chunk: "x" },
        deltaEvent(0, "ab"),
        line(0, "root"),
        line(0, "s1"),
        html(0, "x\ny\n"),
      ]);
    });

    it("replays each message's view lines and html under its own index", () => {
      const store = createTaskStore();
      const task = store.create("t1");
      store.push(task, line(1, "b"));
      store.push(task, html(1, "two\n"));
      store.push(task, line(0, "a"));
      store.push(task, html(0, "one\n"));
      expect(store.replay(task)).toEqual([line(0, "a"), html(0, "one\n"), line(1, "b"), html(1, "two\n")]);
    });

    it("replays messages in index order, skipping empty parts", () => {
      const store = createTaskStore();
      const task = store.create("t1");
      store.push(task, deltaEvent(1, "second"));
      store.push(task, deltaEvent(0, "first"));
      expect(store.replay(task)).toEqual([deltaEvent(0, "first"), deltaEvent(1, "second")]);
    });

    // The completed message is in the replay buffer, so replaying its
    // fragments too would render the content twice.
    it("drops the fragments once a completed message is buffered", () => {
      const store = createTaskStore();
      const task = store.create("t1");
      store.push(task, deltaEvent(0, "Hello"));
      store.push(task, line(0, "root"));
      store.push(task, html(0, "<p>a</p>\n"));
      store.push(task, textEvent("Hello"));
      expect(store.replay(task)).toEqual([textEvent("Hello")]);
      store.push(task, deltaEvent(1, "next"));
      expect(store.replay(task)).toEqual([textEvent("Hello"), deltaEvent(1, "next")]);
    });

    // A plan-only message streams its raw <proposed_plan> text as fragments;
    // the buffered plan event owns that content, so the fragments must go.
    it("drops the fragments once a plan, view or html is buffered", () => {
      const plan: ChatStreamEvent = { type: "plan", planMarkdown: "# T\nBody.", title: "T" };
      const view: ChatStreamEvent = { type: "view", spec: { components: [{ id: "root", type: "Divider" }] } };
      const page: ChatStreamEvent = { type: "html", content: "<p>a</p>" };
      for (const completed of [plan, view, page]) {
        const store = createTaskStore();
        const task = store.create("t1");
        store.push(task, deltaEvent(0, "<proposed_plan>\n# T"));
        store.push(task, completed);
        expect(store.replay(task)).toEqual([completed]);
      }
    });

    it("drops the fragments on completion", () => {
      const store = createTaskStore();
      const task = store.create("t1");
      store.push(task, deltaEvent(0, "half"));
      store.push(task, { type: "done", exitCode: 0 });
      store.complete(task);
      expect(store.replay(task)).toEqual([{ type: "done", exitCode: 0 }]);
    });

    it("ignores fragments after completion or through a stale handle", () => {
      const store = createTaskStore();
      const stale = store.create("t1");
      store.delete("t1");
      const replacement = store.create("t1");
      store.push(stale, deltaEvent(0, "from old run"));
      expect(store.replay(stale)).toEqual([]);
      expect(store.replay(replacement)).toEqual([]);
      store.complete(replacement);
      store.push(replacement, deltaEvent(0, "late"));
      expect(store.replay(replacement)).toEqual([]);
    });
  });

  it("gives a stale handle an unsubscribe that does nothing", () => {
    const store = createTaskStore();
    const stale = store.create("t1");
    store.delete("t1");
    const replacement = store.create("t1");
    const stray: ChatStreamEvent[] = [];
    const unsub = store.subscribe(stale, (ev) => stray.push(ev));
    expect(() => unsub()).not.toThrow();
    store.push(replacement, textEvent("current"));
    expect(stray).toEqual([]);
  });

  it("does not let the completion timer keep the process alive", () => {
    const unref = vi.fn();
    const realSetTimeout = globalThis.setTimeout;
    const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) => {
      const handle = realSetTimeout(fn, ms);
      return Object.assign(handle, { unref });
    }) as unknown as typeof setTimeout);
    try {
      const store = createTaskStore({ completeTtlMs: 1000 });
      const task = store.create("t1");
      store.complete(task);
      expect(unref).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(1000);
      expect(store.get("t1")).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });

  it("ignores pushes through a stale handle after delete and recreate", () => {
    const store = createTaskStore();
    const stale = store.create("t1");
    store.delete("t1");
    const replacement = store.create("t1");
    store.push(stale, textEvent("from old run"));
    expect(stale.events).toEqual([]);
    expect(replacement.events).toEqual([]);
    store.push(replacement, textEvent("current"));
    expect(replacement.events).toEqual([textEvent("current")]);
  });
});
