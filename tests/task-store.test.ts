import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatEventOf, ChatStreamEvent } from "../src/index";
import { createChatEventBridge, createTaskStore } from "../src/server/index";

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

  describe("registered blocks", () => {
    const start = (id: string, index = 0): ChatStreamEvent => ({ type: "block_start", id, name: "agent-chart", index });
    const delta = (id: string, chunk: string): ChatStreamEvent => ({ type: "block_delta", id, delta: chunk });

    it("buffers each block's start and coalesces its deltas by id", () => {
      const store = createTaskStore();
      const task = store.create("t1");
      store.push(task, start("block-1"));
      store.push(task, delta("block-1", "a\n"));
      store.push(task, start("block-2"));
      store.push(task, delta("block-2", "x\n"));
      store.push(task, delta("block-1", "b\n"));
      expect(task.events).toEqual([start("block-1"), start("block-2")]);
      expect(store.replay(task)).toEqual([
        start("block-1"),
        start("block-2"),
        delta("block-1", "a\nb\n"),
        delta("block-2", "x\n"),
      ]);
    });

    it("replays a block's deltas after the rest of its message's fragments", () => {
      const store = createTaskStore();
      const task = store.create("t1");
      store.push(task, deltaEvent(0, "Intro\n"));
      store.push(task, start("block-1"));
      store.push(task, delta("block-1", "a\n"));
      store.push(task, deltaEvent(0, "more"));
      expect(store.replay(task)).toEqual([start("block-1"), deltaEvent(0, "Intro\nmore"), delta("block-1", "a\n")]);
    });

    for (const ending of [
      { type: "block_error", id: "block-1", reason: "too_large" },
      { type: "block_end", id: "block-1", as: "text" },
    ] as const) {
      // Like block, it arrives when its message completes, so the message's prose fragments go too; another block of the message keeps its body until its own ending arrives.
      it(`drops that block's scratch and its message's fragments on ${ending.type}`, () => {
        const store = createTaskStore();
        const task = store.create("t1");
        store.push(task, deltaEvent(0, "Intro"));
        store.push(task, start("block-1"));
        store.push(task, delta("block-1", "a\n"));
        store.push(task, start("block-2"));
        store.push(task, delta("block-2", "x\n"));
        store.push(task, ending);
        expect(store.replay(task)).toEqual([start("block-1"), start("block-2"), ending, delta("block-2", "x\n")]);
      });
    }

    it("drops every fragment of the message once a completed block is buffered", () => {
      const store = createTaskStore();
      const task = store.create("t1");
      store.push(task, deltaEvent(0, "\n\n"));
      store.push(task, start("block-1"));
      store.push(task, delta("block-1", "a\n"));
      const block: ChatStreamEvent = { type: "block", id: "block-1", name: "agent-chart", content: "a" };
      store.push(task, block);
      expect(store.replay(task)).toEqual([start("block-1"), block]);
    });

    it("clears only the fragments of the message that owns an ending block", () => {
      const store = createTaskStore();
      const task = store.create("t1");
      store.push(task, start("block-1", 0));
      store.push(task, delta("block-1", "a\n"));
      store.push(task, deltaEvent(1, "next"));
      const ending: ChatStreamEvent = { type: "block_end", id: "block-1", as: "text" };
      store.push(task, ending);
      expect(store.replay(task)).toEqual([start("block-1", 0), ending, deltaEvent(1, "next")]);
    });

    it("replays nothing after the turn's terminal event, before complete runs", () => {
      const store = createTaskStore();
      const task = store.create("t1");
      store.push(task, deltaEvent(0, "half"));
      store.push(task, start("block-1"));
      store.push(task, delta("block-1", "a\n"));
      store.push(task, { type: "done", exitCode: 0 });
      expect(store.replay(task)).toEqual([start("block-1"), { type: "done", exitCode: 0 }]);
    });

    it("keeps no deltas for a block it never saw start", () => {
      const store = createTaskStore();
      const task = store.create("t1");
      const seen: ChatStreamEvent[] = [];
      store.subscribe(task, (ev) => seen.push(ev));
      store.push(task, delta("block-9", "a\n"));
      expect(seen).toEqual([delta("block-9", "a\n")]);
      expect(store.replay(task)).toEqual([]);
    });

    it("drops open blocks' deltas on completion", () => {
      const store = createTaskStore();
      const task = store.create("t1");
      store.push(task, start("block-1"));
      store.push(task, delta("block-1", "a\n"));
      store.complete(task);
      expect(store.replay(task)).toEqual([start("block-1")]);
    });
  });

  describe("thinking_delta fragments", () => {
    it("coalesces thinking_delta in scratch outside task.events", () => {
      const store = createTaskStore();
      const task = store.create("t1");
      store.push(task, { type: "thinking_delta", index: 0, delta: "step 1 " });
      store.push(task, { type: "thinking_delta", index: 0, delta: "step 2" });
      expect(task.events).toEqual([]);
      expect(store.replay(task)).toEqual([
        { type: "thinking_delta", index: 0, delta: "step 1 step 2" },
      ]);
    });

    it("clears thinking scratch when prose, view_line, html_delta, tool_use, media, block_start, assistant_text, or done arrive", () => {
      const cases: Array<{ name: string; next: ChatStreamEvent; expected: ChatStreamEvent[] }> = [
        {
          name: "assistant_text_delta",
          next: { type: "assistant_text_delta", index: 0, delta: "Hello" },
          expected: [{ type: "assistant_text_delta", index: 0, delta: "Hello" }],
        },
        {
          name: "view_line",
          next: { type: "view_line", index: 0, component: { id: "t1", type: "Text", value: "hi" } },
          expected: [{ type: "view_line", index: 0, component: { id: "t1", type: "Text", value: "hi" } }],
        },
        {
          name: "html_delta",
          next: { type: "html_delta", index: 0, delta: "<p>hi</p>\n" },
          expected: [{ type: "html_delta", index: 0, delta: "<p>hi</p>\n" }],
        },
        {
          name: "tool_use",
          next: { type: "tool_use", name: "Read" },
          expected: [{ type: "tool_use", name: "Read" }],
        },
        {
          name: "media",
          next: { type: "media", attachments: [{ id: "m1", name: "a.png", mimeType: "image/png", size: 10 }] },
          expected: [{ type: "media", attachments: [{ id: "m1", name: "a.png", mimeType: "image/png", size: 10 }] }],
        },
        {
          name: "block_start",
          next: { type: "block_start", id: "block-1", name: "agent-chart", index: 0 },
          expected: [{ type: "block_start", id: "block-1", name: "agent-chart", index: 0 }],
        },
        {
          name: "user_message",
          next: { type: "user_message", text: "steer", steerId: "s1", turnId: "t1", mode: "edit", ts: 1 },
          expected: [{ type: "user_message", text: "steer", steerId: "s1", turnId: "t1", mode: "edit", ts: 1 }],
        },
        {
          name: "assistant_text",
          next: { type: "assistant_text", text: "Done." },
          expected: [{ type: "assistant_text", text: "Done." }],
        },
        {
          name: "done",
          next: { type: "done", exitCode: 0 },
          expected: [{ type: "done", exitCode: 0 }],
        },
      ];
      for (const { next, expected } of cases) {
        const store = createTaskStore();
        const task = store.create("t1");
        store.push(task, { type: "thinking_delta", index: 0, delta: "pondering" });
        store.push(task, next);
        expect(store.replay(task)).toEqual(expected);
      }
    });

    it("replays assistant_text_delta before thinking_delta when thinking follows prose at the same index", () => {
      const store = createTaskStore();
      const task = store.create("t1");
      store.push(task, { type: "assistant_text_delta", index: 0, delta: "Part 1. " });
      store.push(task, { type: "thinking_delta", index: 0, delta: "checking more" });
      expect(store.replay(task)).toEqual([
        { type: "assistant_text_delta", index: 0, delta: "Part 1. " },
        { type: "thinking_delta", index: 0, delta: "checking more" },
      ]);
    });

    it("clears thinking on block_delta and replays thinking_delta after block_delta when reasoning resumes", () => {
      const store = createTaskStore();
      const task = store.create("t1");
      const blockStart: ChatStreamEvent = { type: "block_start", id: "block-1", name: "agent-chart", index: 0 };
      const blockDelta: ChatStreamEvent = { type: "block_delta", id: "block-1", delta: "line 1\n" };
      store.push(task, blockStart);
      store.push(task, { type: "thinking_delta", index: 0, delta: "early" });
      store.push(task, blockDelta);
      expect(store.replay(task)).toEqual([blockStart, blockDelta]);

      store.push(task, { type: "thinking_delta", index: 0, delta: "after block delta" });
      expect(store.replay(task)).toEqual([
        blockStart,
        blockDelta,
        { type: "thinking_delta", index: 0, delta: "after block delta" },
      ]);
    });

    it("buffers completed thinking in task.events, clears thinking scratch, and keeps prose scratch intact", () => {
      const store = createTaskStore();
      const task = store.create("t1");
      store.push(task, { type: "assistant_text_delta", index: 0, delta: "Part 1. " });
      store.push(task, { type: "thinking_delta", index: 0, delta: "checking" });
      store.push(task, { type: "thinking", text: "checking" });
      expect(task.events).toEqual([{ type: "thinking", text: "checking" }]);
      expect(store.replay(task)).toEqual([
        { type: "thinking", text: "checking" },
        { type: "assistant_text_delta", index: 0, delta: "Part 1. " },
      ]);
    });
  });

  it("leaves no prose to replay after a message of only an over-cap block", () => {
    const store = createTaskStore();
    const task = store.create("t1");
    const bridge = createChatEventBridge((ev) => store.push(task, ev), {
      blocks: [{ name: "agent-chart", maxBytes: 8 }],
    });
    const message = `\n\n\`\`\`agent-chart\n${"x".repeat(20)}\n\`\`\`\n\n`;
    for (let at = 0; at < message.length; at += 4) bridge.callbacks.onAssistantTextDelta(message.slice(at, at + 4));
    expect(store.replay(task).some((ev) => ev.type === "assistant_text_delta")).toBe(true);
    bridge.callbacks.onAssistantText(message);
    expect(store.replay(task).map((ev) => ev.type)).toEqual(["block_start", "block_error"]);
  });

  describe("a reattaching client rebuilds what a connected one has", () => {
    /** What a client holds after applying `events`: the transcript so far, each message's prose and page scratch, and each open block. */
    function clientState(events: readonly ChatStreamEvent[]) {
      const transcript: unknown[] = [];
      const text = new Map<number, string>();
      const html = new Map<number, string>();
      const names = new Map<string, string>();
      const open = new Map<string, { name: string; index: number; content: string }>();
      for (const ev of events) {
        switch (ev.type) {
          case "assistant_text_delta":
            text.set(ev.index, (text.get(ev.index) ?? "") + ev.delta);
            break;
          case "html_delta":
            html.set(ev.index, (html.get(ev.index) ?? "") + ev.delta);
            break;
          case "block_start":
            names.set(ev.id, ev.name);
            open.set(ev.id, { name: ev.name, index: ev.index, content: "" });
            break;
          case "block_delta": {
            const block = open.get(ev.id);
            if (block) block.content += ev.delta;
            break;
          }
          case "block_error":
          case "block_end":
            // Both arrive when their message completes, as block does.
            text.clear();
            html.clear();
            open.delete(ev.id);
            if (ev.type === "block_error") transcript.push({ error: ev.reason, name: names.get(ev.id) });
            break;
          default:
            // The turn is over: every fragment and open block goes.
            if (ev.type === "done" || ev.type === "error" || ev.type === "aborted") {
              text.clear();
              html.clear();
              open.clear();
            }
            if (["assistant_text", "plan", "view", "html", "question", "controls", "block"].includes(ev.type)) {
              text.clear();
              html.clear();
              if (ev.type === "block") open.delete(ev.id);
            }
            transcript.push(ev);
        }
      }
      return { transcript, text, html, open };
    }

    const MESSAGES = [
      "Intro\n```agent-chart\na,1\nb,2\n```\nBetween.\n```agent-chart\nc,3\n```\nAfter.",
      `Too big:\n\`\`\`agent-chart\n${"x\n".repeat(60)}\`\`\`\nThen a note:\n\`\`\`agent-note\nkept\n\`\`\``,
      "Page:\n```agent-html\n<p>a</p>\n<p>b</p>\n```",
      "Left open:\n```agent-note\none\ntwo",
    ];

    it("at every point in a turn's stream", () => {
      const store = createTaskStore();
      const task = store.create("t1");
      const live: ChatStreamEvent[] = [];
      store.subscribe(task, (ev) => live.push(ev));
      const bridge = createChatEventBridge((ev) => store.push(task, ev), {
        blocks: [
          { name: "agent-chart", maxBytes: 64 },
          { name: "agent-note", maxBytes: 1_000 },
        ],
      });
      let checks = 0;
      for (const message of MESSAGES) {
        for (let at = 0; at < message.length; at += 3) {
          bridge.callbacks.onAssistantTextDelta(message.slice(at, at + 3));
          expect(clientState(store.replay(task)), `${JSON.stringify(message)} at ${at}`).toEqual(clientState(live));
          checks += 1;
        }
        bridge.callbacks.onAssistantText(message);
        expect(clientState(store.replay(task))).toEqual(clientState(live));
        bridge.callbacks.onToolUse({ name: "Read", input: { file_path: "a.ts" } });
        expect(clientState(store.replay(task))).toEqual(clientState(live));
      }
      bridge.finish({ exitCode: 0 });
      store.complete(task);
      expect(clientState(store.replay(task))).toEqual(clientState(live));
      expect(checks).toBeGreaterThan(50);
      // The turn did open blocks, cut one off and leave one as text.
      expect(live.some((ev) => ev.type === "block_error")).toBe(true);
      expect(live.some((ev) => ev.type === "block_end")).toBe(true);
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
