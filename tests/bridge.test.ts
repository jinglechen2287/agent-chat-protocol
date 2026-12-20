import { describe, expect, it } from "vitest";
import {
  PROTOCOL_VERSION,
  encodeChatEvent,
  mapSseToChatEvent,
  parseSseBuffer,
  type ChatStreamEvent,
} from "../src/index";
import { createChatEventBridge } from "../src/server/index";

const session = (sessionId: string): ChatStreamEvent => ({
  type: "session_started",
  sessionId,
  protocolVersion: PROTOCOL_VERSION,
});

const collect = (): { events: ChatStreamEvent[]; emit: (ev: ChatStreamEvent) => void } => {
  const events: ChatStreamEvent[] = [];
  return { events, emit: (ev) => events.push(ev) };
};

describe("createChatEventBridge", () => {
  it("announces a preset session id immediately, with the protocol version", () => {
    const { events, emit } = collect();
    createChatEventBridge(emit, { presetSessionId: "pre-1" });
    expect(events).toEqual([session("pre-1")]);
    expect(PROTOCOL_VERSION).toBe(23);
  });

  it("emits a form question that survives encoding and decoding unchanged", () => {
    const { events, emit } = collect();
    const bridge = createChatEventBridge(emit);
    bridge.callbacks.onAssistantText?.(
      '```agent-question\n{"questions": [{"question": "Where?", "options": ["A", "B"]}, {"question": "Which?", "options": ["C", "D"], "multi": true}]}\n```',
    );
    const question = events.find((ev) => ev.type === "question")!;
    expect(question).toBeDefined();
    const frames = parseSseBuffer(encodeChatEvent(question)).events;
    expect(mapSseToChatEvent(frames[0]!)).toEqual(question);
  });

  it("suppresses the runner reporting the same session id", () => {
    const { events, emit } = collect();
    const bridge = createChatEventBridge(emit, { presetSessionId: "pre-1" });
    bridge.callbacks.onSessionId?.("pre-1");
    expect(events).toHaveLength(1);
  });

  it("re-announces when the runner reports a different id", () => {
    const { events, emit } = collect();
    const bridge = createChatEventBridge(emit, { presetSessionId: "pre-1" });
    bridge.callbacks.onSessionId?.("actual-2");
    expect(events).toEqual([session("pre-1"), session("actual-2")]);
  });

  it("announces the runner-reported id when no preset exists, once", () => {
    const { events, emit } = collect();
    const bridge = createChatEventBridge(emit);
    bridge.callbacks.onSessionId?.("s1");
    bridge.callbacks.onSessionId?.("s1");
    expect(events).toEqual([session("s1")]);
  });

  it("does not re-announce a known session id on a resumed turn", () => {
    const { events, emit } = collect();
    const bridge = createChatEventBridge(emit, { knownSessionId: "s1" });
    bridge.callbacks.onSessionId?.("s1");
    expect(events).toEqual([]);
  });

  it("announces a changed session id even on a resumed turn", () => {
    const { events, emit } = collect();
    const bridge = createChatEventBridge(emit, { knownSessionId: "s1" });
    bridge.callbacks.onSessionId?.("s2");
    expect(events).toEqual([session("s2")]);
  });

  it("emits plain assistant text as assistant_text", () => {
    const { events, emit } = collect();
    const bridge = createChatEventBridge(emit);
    bridge.callbacks.onAssistantText?.("Just prose.");
    expect(events).toEqual([{ type: "assistant_text", text: "Just prose." }]);
  });

  describe("assistant text deltas", () => {
    const deltas = (events: ChatStreamEvent[]): string[] =>
      events.flatMap((ev) => (ev.type === "assistant_text_delta" ? [ev.delta] : []));

    const stream = (bridge: ReturnType<typeof createChatEventBridge>, chunks: string[]): void => {
      for (const chunk of chunks) bridge.callbacks.onAssistantTextDelta?.(chunk);
    };

    it("emits each fragment of prose as it arrives", () => {
      const { events, emit } = collect();
      const bridge = createChatEventBridge(emit);
      stream(bridge, ["Hello", " there"]);
      expect(events).toEqual([
        { type: "assistant_text_delta", index: 0, delta: "Hello" },
        { type: "assistant_text_delta", index: 0, delta: " there" },
      ]);
    });

    it("advances the index for each completed message", () => {
      const { events, emit } = collect();
      const bridge = createChatEventBridge(emit);
      stream(bridge, ["one"]);
      bridge.callbacks.onAssistantText?.("one");
      stream(bridge, ["two"]);
      bridge.callbacks.onAssistantText?.("two");
      expect(events).toEqual([
        { type: "assistant_text_delta", index: 0, delta: "one" },
        { type: "assistant_text", text: "one" },
        { type: "assistant_text_delta", index: 1, delta: "two" },
        { type: "assistant_text", text: "two" },
      ]);
    });

    /** A clock that moves only when told. */
    const clock = (at = 1_000) => ({ now: () => at, tick: (ms: number) => { at += ms; } });

    it("opens a step at its first text, times it, and closes it into thinking before phase changes and finish", () => {
      const { events, emit } = collect();
      const { now, tick } = clock();
      const bridge = createChatEventBridge(emit, { now });
      bridge.callbacks.onThinkingDelta("step 1");
      bridge.callbacks.onThinkingDelta("");
      tick(500);
      bridge.callbacks.onAssistantText("one");
      bridge.callbacks.onThinkingDelta("step ");
      bridge.callbacks.onThinkingDelta("2");
      tick(1_500);
      bridge.callbacks.onToolUse({ callId: "c1", name: "Read", summary: "a.ts", input: {} });
      bridge.callbacks.onThinkingDelta("wrap up");
      bridge.callbacks.onAssistantTextDelta("Hello");
      bridge.callbacks.onAssistantText("Hello");
      tick(1);
      bridge.callbacks.onThinkingDelta("trailing");
      bridge.finish({ exitCode: 0 });
      bridge.callbacks.onThinkingStart();
      bridge.callbacks.onThinkingDelta("late");
      bridge.callbacks.onThinkingEnd();
      expect(events).toEqual([
        { type: "thinking_started", index: 0, startedAt: 1_000 },
        { type: "thinking_delta", index: 0, delta: "step 1" },
        { type: "thinking", text: "step 1", startedAt: 1_000, durationMs: 500 },
        { type: "assistant_text", text: "one" },
        { type: "thinking_started", index: 1, startedAt: 1_500 },
        { type: "thinking_delta", index: 1, delta: "step " },
        { type: "thinking_delta", index: 1, delta: "2" },
        { type: "thinking", text: "step 2", startedAt: 1_500, durationMs: 1_500 },
        { type: "tool_use", name: "Read", summary: "a.ts", details: [{ label: "File", value: "a.ts" }] },
        { type: "thinking_started", index: 1, startedAt: 3_000 },
        { type: "thinking_delta", index: 1, delta: "wrap up" },
        { type: "thinking", text: "wrap up", startedAt: 3_000, durationMs: 0 },
        { type: "assistant_text_delta", index: 1, delta: "Hello" },
        { type: "assistant_text", text: "Hello" },
        { type: "thinking_started", index: 2, startedAt: 3_001 },
        { type: "thinking_delta", index: 2, delta: "trailing" },
        { type: "thinking", text: "trailing", startedAt: 3_001, durationMs: 0 },
        { type: "done", exitCode: 0 },
      ]);
    });

    it("reports a step whose agent shares no text, and ends it when the agent says so, not at the next output", () => {
      const { events, emit } = collect();
      const { now, tick } = clock();
      const bridge = createChatEventBridge(emit, { now });
      bridge.callbacks.onThinkingStart();
      bridge.callbacks.onThinkingStart();
      tick(4_000);
      bridge.callbacks.onThinkingEnd();
      bridge.callbacks.onThinkingEnd();
      tick(90_000);
      bridge.callbacks.onToolUse({ callId: "c1", name: "Write", input: {} });
      expect(events).toEqual([
        { type: "thinking_started", index: 0, startedAt: 1_000 },
        { type: "thinking", text: "", startedAt: 1_000, durationMs: 4_000 },
        { type: "tool_use", name: "Write" },
      ]);
    });

    it("gives every step of a turn its own start, though the clock stands still or runs back", () => {
      const { events, emit } = collect();
      const { now, tick } = clock();
      const bridge = createChatEventBridge(emit, { now });
      for (const ms of [0, 0, -500]) {
        tick(ms);
        bridge.callbacks.onThinkingStart();
        bridge.callbacks.onThinkingEnd();
      }
      expect(events.flatMap((e) => (e.type === "thinking" ? [[e.startedAt, e.durationMs]] : []))).toEqual([[1_000, 0], [1_001, 0], [1_002, 0]]);
    });

    it("ends a step at the reply's first piece, though that piece is a card held back until it is whole", () => {
      const { events, emit } = collect();
      const { now, tick } = clock();
      const bridge = createChatEventBridge(emit, { now });
      bridge.callbacks.onThinkingDelta("Ask");
      tick(2_000);
      bridge.callbacks.onAssistantTextDelta("```agent-question\n");
      expect(events.at(-1)).toEqual({ type: "thinking", text: "Ask", startedAt: 1_000, durationMs: 2_000 });
    });

    it("times a step by the clock's own reading, though its start was moved past the last one's", () => {
      const { events, emit } = collect();
      const { now, tick } = clock();
      const bridge = createChatEventBridge(emit, { now });
      bridge.callbacks.onThinkingStart();
      bridge.callbacks.onThinkingEnd();
      tick(-500);
      bridge.callbacks.onThinkingStart();
      tick(400);
      bridge.callbacks.onThinkingEnd();
      expect(events.at(-1)).toEqual({ type: "thinking", text: "", startedAt: 1_001, durationMs: 400 });
    });

    it("survives encoding and decoding", () => {
      const { events, emit } = collect();
      const bridge = createChatEventBridge(emit);
      bridge.callbacks.onThinkingStart();
      bridge.callbacks.onThinkingEnd();
      expect(events.map((event) => mapSseToChatEvent(parseSseBuffer(encodeChatEvent(event)).events[0]!))).toEqual(events);
    });

    it("flushes thinking on onToolUse even when TaskCreate emission waits for onToolResult", () => {
      const { events, emit } = collect();
      const bridge = createChatEventBridge(emit);
      bridge.callbacks.onThinkingDelta("before");
      bridge.callbacks.onToolUse({ callId: "tc-1", name: "TaskCreate", input: { subject: "Ship" } });
      bridge.callbacks.onThinkingDelta("after");
      bridge.callbacks.onToolResult({ callId: "tc-1", content: "Task #1 created" });
      bridge.finish({ exitCode: 0 });
      expect(events.filter((e) => e.type === "thinking" || e.type === "tool_use")).toMatchObject([
        { type: "thinking", text: "before" },
        { type: "tool_use", name: "TaskCreate" },
        { type: "thinking", text: "after" },
      ]);
    });

    // The completed message lifts the block into a question/controls event, so
    // streaming its raw JSON would flash markup that then disappears.
    it("stops emitting once an agent block fence opens", () => {
      const { events, emit } = collect();
      const bridge = createChatEventBridge(emit);
      stream(bridge, ["Pick ", "one:\n", "``", "`agent-", "question\n", '{"question": "A?"}', "\n```"]);
      expect(deltas(events)).toEqual(["Pick ", "one:\n"]);
    });

    it("keeps streaming through an ordinary fenced code block", () => {
      const { events, emit } = collect();
      const bridge = createChatEventBridge(emit);
      stream(bridge, ["Run:\n", "```sh\n", "bun test\n", "```\n", "Done."]);
      expect(deltas(events).join("")).toBe("Run:\n```sh\nbun test\n```\nDone.");
    });

    it("withholds a partial fence until its info string is known", () => {
      const { events, emit } = collect();
      const bridge = createChatEventBridge(emit);
      stream(bridge, ["text\n", "``"]);
      expect(deltas(events).join("")).toBe("text\n");
      stream(bridge, ["`js\n"]);
      expect(deltas(events).join("")).toBe("text\n```js\n");
    });

    it("resumes streaming on the message after a suppressed one", () => {
      const { events, emit } = collect();
      const bridge = createChatEventBridge(emit);
      stream(bridge, ["```agent-question\n", '{"question": "A?"}\n', "```"]);
      bridge.callbacks.onAssistantText?.('```agent-question\n{"question": "A?", "options": ["a", "b"]}\n```');
      stream(bridge, ["next message"]);
      expect(deltas(events)).toEqual(["next message"]);
    });

    it("ignores deltas that arrive after a terminal event", () => {
      const { events, emit } = collect();
      const bridge = createChatEventBridge(emit);
      bridge.finish({ exitCode: 0 });
      stream(bridge, ["late"]);
      expect(deltas(events)).toEqual([]);
    });
  });

  describe("view blocks", () => {
    const viewBlock = [
      "```agent-view",
      '{"id":"root","type":"Stack","children":["t"]}',
      '{"id":"t","type":"Text","value":"All good."}',
      "```",
    ].join("\n");

    it("lifts a view block into text + view events, keeping surrounding prose", () => {
      const { events, emit } = collect();
      const bridge = createChatEventBridge(emit);
      bridge.callbacks.onAssistantText?.(`Here is the summary.\n\n${viewBlock}`);
      expect(events.map((ev) => ev.type)).toEqual(["assistant_text", "view"]);
      expect(events[0]).toMatchObject({ text: "Here is the summary." });
      expect(events[1]).toMatchObject({
        spec: { components: [{ id: "root" }, { id: "t", value: "All good." }] },
      });
    });

    it("emits a view alongside a question block", () => {
      const { events, emit } = collect();
      const bridge = createChatEventBridge(emit);
      bridge.callbacks.onAssistantText?.(
        `${viewBlock}\n\n\`\`\`agent-question\n{"question": "More?", "options": ["Yes", "No"]}\n\`\`\``,
      );
      expect(events.map((ev) => ev.type)).toEqual(["view", "question"]);
    });

    it("leaves an invalid view block in the prose", () => {
      const { events, emit } = collect();
      const bridge = createChatEventBridge(emit);
      bridge.callbacks.onAssistantText?.("```agent-view\n{\"id\":\"t\",\"type\":\"Text\",\"value\":\"no root\"}\n```");
      expect(events.map((ev) => ev.type)).toEqual(["assistant_text"]);
    });

    it("withholds view fence deltas while streaming", () => {
      const { events, emit } = collect();
      const bridge = createChatEventBridge(emit);
      for (const chunk of ["Report:\n", "```agent-", "view\n", '{"id":"root"...', "\n```"]) {
        bridge.callbacks.onAssistantTextDelta?.(chunk);
      }
      const streamed = events
        .flatMap((ev) => (ev.type === "assistant_text_delta" ? [ev.delta] : []))
        .join("");
      expect(streamed).toBe("Report:\n");
    });

    it("emits each completed view line as a view_line event, split across chunks", () => {
      const { events, emit } = collect();
      const bridge = createChatEventBridge(emit);
      for (const chunk of [
        "Report:\n```agent-view\n",
        '{"id":"root","type":"Stack",',
        '"children":["s1"]}\n{"id":"s1","type":"Stat",',
        '"label":"Uptime","value":"99.9%"}\n',
        "```",
      ]) {
        bridge.callbacks.onAssistantTextDelta?.(chunk);
      }
      const lines = events.filter((ev) => ev.type === "view_line");
      expect(lines).toEqual([
        {
          type: "view_line",
          index: 0,
          component: { id: "root", type: "Stack", children: ["s1"] },
        },
        {
          type: "view_line",
          index: 0,
          component: { id: "s1", type: "Stat", label: "Uptime", value: "99.9%" },
        },
      ]);
    });

    it("skips malformed and unknown view lines without dropping the stream", () => {
      const { events, emit } = collect();
      const bridge = createChatEventBridge(emit);
      for (const chunk of [
        "```agent-view\n",
        "{not json\n",
        '{"id":"x","type":"Hologram"}\n',
        '{"id":"root","type":"Divider"}\n',
      ]) {
        bridge.callbacks.onAssistantTextDelta?.(chunk);
      }
      const lines = events.filter((ev) => ev.type === "view_line");
      expect(lines).toEqual([
        { type: "view_line", index: 0, component: { id: "root", type: "Divider" } },
      ]);
    });

    it("does not emit view_line events for question or controls blocks", () => {
      const blocks = [
        ["```agent-question\n", '{"question": "A?"}\n', "```"],
        [
          "```agent-controls\n",
          '{"controls": [{"id": "size", "type": "slider", "label": "Size", "min": 0, "max": 10, "value": 5}]}\n',
          "```",
        ],
      ];
      for (const chunks of blocks) {
        const { events, emit } = collect();
        const bridge = createChatEventBridge(emit);
        for (const chunk of chunks) bridge.callbacks.onAssistantTextDelta?.(chunk);
        expect(events.filter((ev) => ev.type === "view_line")).toEqual([]);
      }
    });

    it("carries the message index on view lines from later messages", () => {
      const { events, emit } = collect();
      const bridge = createChatEventBridge(emit);
      bridge.callbacks.onAssistantText?.("first message");
      bridge.callbacks.onAssistantTextDelta?.('```agent-view\n{"id":"root","type":"Divider"}\n');
      const lines = events.filter((ev) => ev.type === "view_line");
      expect(lines).toEqual([
        { type: "view_line", index: 1, component: { id: "root", type: "Divider" } },
      ]);
    });
  });

  it("lifts a question block into text + question events", () => {
    const { events, emit } = collect();
    const bridge = createChatEventBridge(emit);
    bridge.callbacks.onAssistantText?.(
      'Two options here.\n\n```agent-question\n{"question": "Which?", "options": ["A", "B"]}\n```',
    );
    expect(events).toEqual([
      { type: "assistant_text", text: "Two options here." },
      { type: "question", question: "Which?", options: ["A", "B"] },
    ]);
  });

  it("lifts a proposed_plan block into text + plan events", () => {
    const { events, emit } = collect();
    const bridge = createChatEventBridge(emit);
    bridge.callbacks.onAssistantText?.(
      "Plan is ready.\n\n<proposed_plan>\n# Add subtract\n\nBody.\n</proposed_plan>",
    );
    expect(events).toEqual([
      { type: "assistant_text", text: "Plan is ready." },
      { type: "plan", planMarkdown: "# Add subtract\n\nBody.", title: "Add subtract" },
    ]);
  });

  it("emits only the plan event when the message is nothing but the block", () => {
    const { events, emit } = collect();
    const bridge = createChatEventBridge(emit);
    bridge.callbacks.onAssistantText?.("<proposed_plan>\n# T\nBody.\n</proposed_plan>");
    expect(events).toEqual([
      { type: "plan", planMarkdown: "# T\nBody.", title: "T" },
    ]);
  });

  it("does not mis-lift a question fence inside a plan body", () => {
    const { events, emit } = collect();
    const bridge = createChatEventBridge(emit);
    bridge.callbacks.onAssistantText?.(
      "<proposed_plan>\n# T\n\n```agent-question\n" +
        '{"question": "Q?", "options": ["A", "B"]}\n```\n</proposed_plan>',
    );
    expect(events.map((ev) => ev.type)).toEqual(["plan"]);
    expect(events[0]).toMatchObject({ type: "plan", title: "T" });
  });

  it("suppresses surrounding prose when a controls block is valid", () => {
    const { events, emit } = collect();
    const bridge = createChatEventBridge(emit);
    const spec = JSON.stringify({
      controls: [
        { id: "r", type: "slider", label: "Radius", min: 0, max: 32, value: 8 },
      ],
    });
    bridge.callbacks.onAssistantText?.(
      "Here is a panel.\n\n```agent-controls\n" + spec + "\n```",
    );
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe("controls");
  });

  it("leaves a controls block in the prose when the app validator rejects it", () => {
    const { events, emit } = collect();
    const bridge = createChatEventBridge(emit, {
      controlsValidator: () => null,
    });
    const raw =
      "Here is a panel.\n\n```agent-controls\n" +
      JSON.stringify({
        controls: [
          { id: "r", type: "slider", label: "Radius", min: 0, max: 32, value: 8 },
        ],
      }) +
      "\n```";
    bridge.callbacks.onAssistantText?.(raw);
    expect(events).toEqual([{ type: "assistant_text", text: raw }]);
  });

  it("emits tool_use with projected details", () => {
    const { events, emit } = collect();
    const bridge = createChatEventBridge(emit);
    bridge.callbacks.onToolUse?.({
      name: "Bash",
      summary: "bun test",
      input: { command: "bun test" },
    });
    expect(events).toEqual([
      {
        type: "tool_use",
        name: "Bash",
        summary: "bun test",
        details: [{ label: "Command", value: "bun test" }],
      },
    ]);
  });

  it("omits empty details from tool_use", () => {
    const { events, emit } = collect();
    const bridge = createChatEventBridge(emit);
    bridge.callbacks.onToolUse?.({ name: "Mystery" });
    expect(events).toEqual([{ type: "tool_use", name: "Mystery" }]);
  });

  it("emits normalized Codex plan items and their projected details", () => {
    const { events, emit } = collect();
    const bridge = createChatEventBridge(emit);
    bridge.callbacks.onToolUse?.({
      callId: "todo-1",
      name: "TodoWrite",
      summary: "1/3 steps completed",
      planItems: [
        { text: "Inspect repository", status: "completed" },
        { text: "Implement support", status: "in_progress" },
        { text: "Verify tests", status: "pending" },
      ],
    });
    expect(events).toEqual([
      {
        type: "tool_use",
        name: "TodoWrite",
        summary: "1/3 steps completed",
        plan: [
          { text: "Inspect repository", status: "completed" },
          { text: "Implement support", status: "in_progress" },
          { text: "Verify tests", status: "pending" },
        ],
        details: [
          { label: "Completed", value: "Inspect repository" },
          { label: "In progress", value: "Implement support" },
          { label: "Pending", value: "Verify tests" },
        ],
      },
    ]);
  });

  it("waits for a TaskCreate result and emits its assigned id", () => {
    const { events, emit } = collect();
    const bridge = createChatEventBridge(emit);
    bridge.callbacks.onToolUse?.({
      callId: "create-1",
      name: "TaskCreate",
      summary: "Ship task indicators",
      input: {
        subject: "Ship task indicators",
        description: "Show useful task details.",
        activeForm: "Shipping task indicators",
      },
    });
    expect(events).toEqual([]);

    bridge.callbacks.onToolResult?.({
      callId: "create-1",
      content: "Task #7 created successfully: Ship task indicators",
      isError: false,
    });

    expect(events).toEqual([
      {
        type: "tool_use",
        name: "TaskCreate",
        summary: "Ship task indicators",
        task: { id: "7", subject: "Ship task indicators" },
        details: [
          { label: "Task", value: "Ship task indicators" },
          { label: "Task ID", value: "7" },
          { label: "Description", value: "Show useful task details." },
          { label: "Active form", value: "Shipping task indicators" },
        ],
      },
    ]);
  });

  it("includes the known task subject on later TaskUpdate events", () => {
    const { events, emit } = collect();
    const bridge = createChatEventBridge(emit);
    bridge.callbacks.onToolUse?.({
      callId: "create-1",
      name: "TaskCreate",
      summary: "Ship task indicators",
      input: { subject: "Ship task indicators" },
    });
    bridge.callbacks.onToolResult?.({
      callId: "create-1",
      content: "Task #7 created successfully: Ship task indicators",
    });
    bridge.callbacks.onToolUse?.({
      callId: "update-1",
      name: "TaskUpdate",
      summary: "Task #7 · in progress",
      input: { taskId: "7", status: "in_progress" },
    });

    expect(events.at(-1)).toEqual({
      type: "tool_use",
      name: "TaskUpdate",
      summary: "Task #7 · in progress",
      task: { id: "7", subject: "Ship task indicators", status: "in_progress" },
      details: [
        { label: "Task", value: "Ship task indicators" },
        { label: "Task ID", value: "7" },
        { label: "Status", value: "In progress" },
      ],
    });
  });

  it("lets a TaskUpdate rename supersede the cached TaskCreate subject", () => {
    const { events, emit } = collect();
    const bridge = createChatEventBridge(emit);
    bridge.callbacks.onToolUse?.({
      callId: "create-1",
      name: "TaskCreate",
      summary: "Old name",
      input: { subject: "Old name" },
    });
    bridge.callbacks.onToolResult?.({
      callId: "create-1",
      content: "Task #7 created successfully: Old name",
    });
    bridge.callbacks.onToolUse?.({
      callId: "update-1",
      name: "TaskUpdate",
      summary: "Task #7 · renamed",
      input: { taskId: "7", subject: "New name" },
    });

    expect(events.at(-1)).toMatchObject({
      type: "tool_use",
      name: "TaskUpdate",
      task: { id: "7", subject: "New name" },
    });

    // The rename refreshes the cache: a later subject-less update shows it.
    bridge.callbacks.onToolUse?.({
      callId: "update-2",
      name: "TaskUpdate",
      summary: "Task #7 · completed",
      input: { taskId: "7", status: "completed" },
    });
    expect(events.at(-1)).toMatchObject({
      type: "tool_use",
      name: "TaskUpdate",
      task: { id: "7", subject: "New name", status: "completed" },
    });
  });

  it("flushes TaskCreate without an id before the terminal event when no result arrives", () => {
    const { events, emit } = collect();
    const bridge = createChatEventBridge(emit);
    bridge.callbacks.onToolUse?.({
      callId: "create-1",
      name: "TaskCreate",
      summary: "Ship task indicators",
      input: { subject: "Ship task indicators" },
    });
    bridge.finish({ exitCode: 0 });
    expect(events).toEqual([
      {
        type: "tool_use",
        name: "TaskCreate",
        summary: "Ship task indicators",
        task: { subject: "Ship task indicators" },
        details: [{ label: "Task", value: "Ship task indicators" }],
      },
      { type: "done", exitCode: 0 },
    ]);
  });

  it("forwards a usage snapshot as context_usage, dropping absent fields", () => {
    const { events, emit } = collect();
    const bridge = createChatEventBridge(emit);
    bridge.callbacks.onUsage?.({
      contextTokens: 21591,
      inputTokens: 2,
      cachedInputTokens: 15099,
      outputTokens: 6,
      model: "claude-opus-4-8[1m]",
      contextWindow: 1_000_000,
    });
    bridge.callbacks.onUsage?.({
      contextTokens: 4004,
      inputTokens: 4004,
      cachedInputTokens: 0,
      outputTokens: 10,
    });
    expect(events).toEqual([
      {
        type: "context_usage",
        contextTokens: 21591,
        contextWindow: 1_000_000,
        model: "claude-opus-4-8[1m]",
      },
      { type: "context_usage", contextTokens: 4004 },
    ]);
  });

  it("forwards stderr chunks", () => {
    const { events, emit } = collect();
    const bridge = createChatEventBridge(emit);
    bridge.callbacks.onStderr?.("warning: x\n");
    expect(events).toEqual([{ type: "stderr", chunk: "warning: x\n" }]);
  });

  it("forwards background-agent lifecycle snapshots as mutable events", () => {
    const { events, emit } = collect();
    const bridge = createChatEventBridge(emit);
    bridge.callbacks.onBackgroundAgentUpdate?.({
      id: "agent-thread",
      provider: "codex",
      parentToolCallId: "collab-1",
      description: "Inspect authentication",
      agentType: "explorer",
      status: "running",
      summary: "Checking middleware",
      progress: {
        totalTokens: 1200,
        toolUses: 4,
        durationMs: 900,
        lastToolName: "Grep",
      },
      startedAt: 1_000,
      updatedAt: 2_000,
    });
    expect(events).toEqual([{
      type: "background_agent_updated",
      agent: {
        id: "agent-thread",
        provider: "codex",
        parentToolCallId: "collab-1",
        description: "Inspect authentication",
        agentType: "explorer",
        status: "running",
        summary: "Checking middleware",
        progress: {
          totalTokens: 1200,
          toolUses: 4,
          durationMs: 900,
          lastToolName: "Grep",
        },
        startedAt: 1_000,
        updatedAt: 2_000,
      },
    }]);
  });

  it("preserves a background-agent provider ID supplied by the host across SSE", () => {
    const { events, emit } = collect();
    const bridge = createChatEventBridge(emit);
    const agent = {
      id: "agent-1",
      provider: "acme/model-api",
      status: "running",
      startedAt: 1_000,
      updatedAt: 2_000,
    } as const;

    bridge.callbacks.onBackgroundAgentUpdate(agent);

    const [frame] = parseSseBuffer(events.map(encodeChatEvent).join("")).events;
    expect(frame && mapSseToChatEvent(frame)).toEqual({ type: "background_agent_updated", agent });
  });

  it("finish emits done with the exit code", () => {
    const { events, emit } = collect();
    const bridge = createChatEventBridge(emit);
    bridge.finish({ exitCode: 0 });
    expect(events).toEqual([{ type: "done", exitCode: 0 }]);
  });

  it("fail maps AbortError to a user abort", () => {
    const { events, emit } = collect();
    const bridge = createChatEventBridge(emit);
    const err = new Error("aborted");
    err.name = "AbortError";
    bridge.fail(err);
    expect(events).toEqual([{ type: "aborted", reason: "user" }]);
  });

  it("fail maps TimeoutError to a timeout abort", () => {
    const { events, emit } = collect();
    const bridge = createChatEventBridge(emit);
    const err = new Error("timed out");
    err.name = "TimeoutError";
    bridge.fail(err);
    expect(events).toEqual([{ type: "aborted", reason: "timeout" }]);
  });

  it("emits exactly one terminal event even when finish and fail both fire", () => {
    const { events, emit } = collect();
    const bridge = createChatEventBridge(emit);
    bridge.finish({ exitCode: 0 });
    bridge.fail(new Error("late failure"));
    bridge.finish({ exitCode: 1 });
    expect(events).toEqual([{ type: "done", exitCode: 0 }]);
  });

  // The terminal event is the last thing on the stream; runner callbacks that
  // straggle in after finish/fail must not emit behind it.
  describe("ignores late runner callbacks after the terminal event", () => {
    const fireAll = (bridge: ReturnType<typeof createChatEventBridge>): void => {
      bridge.callbacks.onSessionId?.("late-session");
      bridge.callbacks.onAssistantText?.("late text");
      bridge.callbacks.onToolUse?.({ name: "Bash", input: { command: "late" } });
      bridge.callbacks.onToolResult?.({ callId: "late-1", content: "late" });
      bridge.callbacks.onStderr?.("late warning\n");
      bridge.callbacks.onUsage?.({
        contextTokens: 1,
        inputTokens: 1,
        cachedInputTokens: 0,
        outputTokens: 1,
      });
      bridge.callbacks.onBackgroundAgentUpdate?.({
        id: "agent-thread",
        provider: "codex",
        description: "late",
        status: "running",
        startedAt: 1_000,
        updatedAt: 2_000,
      });
    };

    it("after finish()", () => {
      const { events, emit } = collect();
      const bridge = createChatEventBridge(emit);
      bridge.finish({ exitCode: 0 });
      fireAll(bridge);
      expect(events).toEqual([{ type: "done", exitCode: 0 }]);
    });

    it("after fail()", () => {
      const { events, emit } = collect();
      const bridge = createChatEventBridge(emit);
      bridge.fail(new Error("boom"));
      fireAll(bridge);
      expect(events).toEqual([{ type: "error", message: "boom" }]);
    });
  });

  it("fail maps anything else to an error event", () => {
    const first = collect();
    createChatEventBridge(first.emit).fail(new Error("boom"));
    expect(first.events).toEqual([{ type: "error", message: "boom" }]);

    const second = collect();
    createChatEventBridge(second.emit).fail("string failure");
    expect(second.events).toEqual([{ type: "error", message: "string failure" }]);
  });

  describe("html blocks", () => {
    const doc = "<!doctype html>\n<html><body>\n  <h1>Hi</h1>\n</body></html>";
    const htmlBlock = ["```agent-html", doc, "```"].join("\n");

    const htmlDeltas = (events: ChatStreamEvent[]): string =>
      events.flatMap((ev) => (ev.type === "html_delta" ? [ev.delta] : [])).join("");

    it("lifts an html block into text + html events, keeping surrounding prose", () => {
      const { events, emit } = collect();
      const bridge = createChatEventBridge(emit);
      bridge.callbacks.onAssistantText?.(`Here is the page.\n\n${htmlBlock}`);
      expect(events.map((ev) => ev.type)).toEqual(["assistant_text", "html"]);
      expect(events[0]).toMatchObject({ text: "Here is the page." });
      expect(events[1]).toEqual({ type: "html", content: doc });
    });

    it("leaves an empty html block in the prose", () => {
      const { events, emit } = collect();
      const bridge = createChatEventBridge(emit);
      const raw = "```agent-html\n  \n```";
      bridge.callbacks.onAssistantText?.(raw);
      expect(events).toEqual([{ type: "assistant_text", text: raw }]);
    });

    it("emits an html event alongside a question block", () => {
      const { events, emit } = collect();
      const bridge = createChatEventBridge(emit);
      bridge.callbacks.onAssistantText?.(
        `${htmlBlock}\n\n\`\`\`agent-question\n{"question": "More?", "options": ["Yes", "No"]}\n\`\`\``,
      );
      expect(events.map((ev) => ev.type)).toEqual(["html", "question"]);
    });

    it("withholds html fence deltas from the text stream while emitting html_delta lines", () => {
      const { events, emit } = collect();
      const bridge = createChatEventBridge(emit);
      for (const chunk of [
        "Page:\n",
        "```agent-",
        "html\n<!doctype html>\n<html><bo",
        "dy>\n  <h1>H",
        "i</h1>\n\n</body></html>\n",
        "```",
      ]) {
        bridge.callbacks.onAssistantTextDelta?.(chunk);
      }
      const prose = events
        .flatMap((ev) => (ev.type === "assistant_text_delta" ? [ev.delta] : []))
        .join("");
      expect(prose).toBe("Page:\n");
      // Deltas preserve indentation and blank lines; each completed line
      // arrives newline-terminated, and the closing fence is never included.
      expect(htmlDeltas(events)).toBe(
        "<!doctype html>\n<html><body>\n  <h1>Hi</h1>\n\n</body></html>\n",
      );
    });

    it("stops emitting html deltas at the closing fence", () => {
      const { events, emit } = collect();
      const bridge = createChatEventBridge(emit);
      for (const chunk of ["```agent-html\n<p>x</p>\n```\nafter"]) {
        bridge.callbacks.onAssistantTextDelta?.(chunk);
      }
      expect(htmlDeltas(events)).toBe("<p>x</p>\n");
    });

    it("streams content lines that open a nested fence", () => {
      const { events, emit } = collect();
      const bridge = createChatEventBridge(emit);
      bridge.callbacks.onAssistantTextDelta?.("```agent-html\n<pre>\n```js\ncode\n</pre>\n```");
      expect(htmlDeltas(events)).toBe("<pre>\n```js\ncode\n</pre>\n");
    });

    it("carries the message index on html deltas", () => {
      const { events, emit } = collect();
      const bridge = createChatEventBridge(emit);
      bridge.callbacks.onAssistantText?.("First message.");
      bridge.callbacks.onAssistantTextDelta?.("```agent-html\n<p>x</p>\n");
      const deltas = events.filter((ev) => ev.type === "html_delta");
      expect(deltas).toEqual([{ type: "html_delta", index: 1, delta: "<p>x</p>\n" }]);
    });
  });

  describe("plan blocks in the text stream", () => {
    const stream = (chunks: string[]): ChatStreamEvent[] => {
      const { events, emit } = collect();
      const bridge = createChatEventBridge(emit);
      for (const chunk of chunks) bridge.callbacks.onAssistantTextDelta?.(chunk);
      return events;
    };
    const prose = (events: ChatStreamEvent[]): string =>
      events.flatMap((ev) => (ev.type === "assistant_text_delta" ? [ev.delta] : [])).join("");
    const blockEvents = (events: ChatStreamEvent[]): ChatStreamEvent[] =>
      events.filter((ev) => ev.type === "html_delta" || ev.type === "view_line");

    const plan = [
      "Here it is.",
      "<proposed_plan>",
      "# Teach the grammar",
      "",
      "```agent-html",
      "<p>an example</p>",
      "```",
      "",
      "```agent-view",
      '{"id":"root","type":"Divider"}',
      "```",
      "",
      "Then ship it.",
      "</proposed_plan>",
    ].join("\n");

    it("streams fences inside a plan as text, with no block events", () => {
      const events = stream([plan]);
      expect(prose(events)).toBe(plan);
      expect(blockEvents(events)).toEqual([]);
    });

    it("recognizes a fence split across chunks inside a plan", () => {
      const events = stream(["<proposed_plan>\n# T\n\n`", "``agent-", "html\n<p>x</p>\n`", "``\nafter\n"]);
      expect(prose(events)).toBe("<proposed_plan>\n# T\n\n```agent-html\n<p>x</p>\n```\nafter\n");
      expect(blockEvents(events)).toEqual([]);
    });

    it("recognizes tags split across chunks", () => {
      const events = stream([
        "<propos",
        "ed_plan>\r",
        "\n# T\n",
        "```agent-html\n<p>x</p>\n```\n</proposed",
        "_plan>\n",
        "```agent-html\n<p>real</p>\n",
      ]);
      expect(events.flatMap((ev) => (ev.type === "html_delta" ? [ev.delta] : []))).toEqual(["<p>real</p>\n"]);
    });

    it("still suppresses an agent block after the closing tag", () => {
      const events = stream([
        "<proposed_plan>\n# T\n</proposed_plan>\n",
        '```agent-question\n{"question":"More?","options":["Yes"]}\n```',
      ]);
      expect(prose(events)).toBe("<proposed_plan>\n# T\n</proposed_plan>\n");
    });

    it("still suppresses an agent block before a plan", () => {
      const events = stream(["```agent-html\n<p>x</p>\n```\n<proposed_plan>\n"]);
      expect(prose(events)).toBe("");
      expect(blockEvents(events)).toHaveLength(1);
    });

    it("ignores a tag mentioned inside a line", () => {
      const events = stream(["Ends with a <proposed_plan> block.\n```agent-html\n<p>x</p>\n"]);
      expect(prose(events)).toBe("Ends with a <proposed_plan> block.\n");
      expect(blockEvents(events)).toHaveLength(1);
    });

    it("exempts only the first plan, the one a completed message lifts", () => {
      const events = stream([
        "<proposed_plan>\n# First\n</proposed_plan>\n<proposed_plan>\n```agent-html\n<p>x</p>\n",
      ]);
      expect(prose(events)).toBe("<proposed_plan>\n# First\n</proposed_plan>\n<proposed_plan>\n");
      expect(blockEvents(events)).toHaveLength(1);
    });

    it("lifts the plan whole when the message completes", () => {
      const { events, emit } = collect();
      const bridge = createChatEventBridge(emit);
      bridge.callbacks.onAssistantTextDelta?.(plan);
      bridge.callbacks.onAssistantText?.(plan);
      expect(events.at(-1)).toMatchObject({ type: "plan", title: "Teach the grammar" });
      expect(events.filter((ev) => ev.type === "html")).toEqual([]);
    });

    it("parses an unclosed plan as it does without one when the message completes", () => {
      const unclosed = "<proposed_plan>\n```agent-html\n<p>x</p>\n```";
      const { events, emit } = collect();
      const bridge = createChatEventBridge(emit);
      bridge.callbacks.onAssistantTextDelta?.(unclosed);
      bridge.callbacks.onAssistantText?.(unclosed);
      const done = events.filter((ev) => ev.type !== "assistant_text_delta");
      expect(done).toEqual([
        { type: "assistant_text", text: "<proposed_plan>" },
        { type: "html", content: "<p>x</p>" },
      ]);
    });

    it("starts the next message outside the plan", () => {
      const { events, emit } = collect();
      const bridge = createChatEventBridge(emit);
      bridge.callbacks.onAssistantTextDelta?.("<proposed_plan>\n# T\n");
      bridge.callbacks.onAssistantText?.("Done.");
      bridge.callbacks.onAssistantTextDelta?.("```agent-html\n<p>x</p>\n");
      expect(blockEvents(events)).toEqual([{ type: "html_delta", index: 1, delta: "<p>x</p>\n" }]);
    });
  });
});

describe("createChatEventBridge MCP", () => {
  it("emits a status snapshot as an event", () => {
    const events: ChatStreamEvent[] = [];
    const bridge = createChatEventBridge((ev) => events.push(ev));
    bridge.callbacks.onMcpStatus([{ name: "a", status: "failed", error: "no" }]);
    expect(events).toEqual([
      { type: "mcp_status", servers: [{ name: "a", status: "failed", error: "no" }] },
    ]);
  });

  it("stays quiet about status once the turn has ended", () => {
    const events: ChatStreamEvent[] = [];
    const bridge = createChatEventBridge((ev) => events.push(ev));
    bridge.finish({ exitCode: 0 });
    events.length = 0;
    bridge.callbacks.onMcpStatus([{ name: "a", status: "connected" }]);
    expect(events).toEqual([]);
  });

  it("declines elicitations by default, so a host without UI keeps today's behaviour", async () => {
    const bridge = createChatEventBridge(() => {});
    await expect(bridge.callbacks.onMcpElicitation(
      { serverName: "s", message: "m", mode: "url", url: "https://example.com" },
      { signal: new AbortController().signal },
    )).resolves.toEqual({ action: "decline" });
  });
});

describe("createChatEventBridge compaction", () => {
  const usage = (contextTokens: number) => ({
    contextTokens,
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    contextWindow: 200_000,
  });
  const compactions = (events: ChatStreamEvent[]) => events.filter((ev) => ev.type === "compaction");

  it("opens an attempt with the size before it and closes it under the same id", () => {
    const { events, emit } = collect();
    const bridge = createChatEventBridge(emit);
    bridge.callbacks.onUsage(usage(150_000));
    bridge.callbacks.onCompactionStart({ trigger: "auto" });
    bridge.callbacks.onCompaction({ trigger: "auto", preTokens: 150_000 });
    expect(compactions(events)).toEqual([
      { type: "compaction", id: "compaction-1", phase: "started", trigger: "auto", contextTokens: 150_000, contextWindow: 200_000 },
      { type: "compaction", id: "compaction-1", phase: "finished", trigger: "auto" },
    ]);
  });

  it("leaves the size off a start when no usage came before it", () => {
    const { events, emit } = collect();
    const bridge = createChatEventBridge(emit);
    bridge.callbacks.onCompactionStart({ trigger: "manual" });
    expect(compactions(events)).toEqual([
      { type: "compaction", id: "compaction-1", phase: "started", trigger: "manual" },
    ]);
  });

  it("carries the CLI's error on a failed attempt", () => {
    const { events, emit } = collect();
    const bridge = createChatEventBridge(emit);
    bridge.callbacks.onCompactionStart({ trigger: "auto" });
    bridge.callbacks.onCompactionFailed({ trigger: "auto", error: "Conversation too long" });
    expect(compactions(events)).toEqual([
      { type: "compaction", id: "compaction-1", phase: "started", trigger: "auto" },
      { type: "compaction", id: "compaction-1", phase: "failed", trigger: "auto", error: "Conversation too long" },
    ]);
  });

  it("gives each attempt its own id, and no size left from before the last one", () => {
    const { events, emit } = collect();
    const bridge = createChatEventBridge(emit);
    bridge.callbacks.onUsage(usage(150_000));
    bridge.callbacks.onCompactionStart({ trigger: "auto" });
    bridge.callbacks.onCompaction({ trigger: "auto" });
    bridge.callbacks.onCompactionStart({ trigger: "auto" });
    bridge.callbacks.onCompaction({ trigger: "auto" });
    expect(compactions(events)).toEqual([
      { type: "compaction", id: "compaction-1", phase: "started", trigger: "auto", contextTokens: 150_000, contextWindow: 200_000 },
      { type: "compaction", id: "compaction-1", phase: "finished", trigger: "auto" },
      { type: "compaction", id: "compaction-2", phase: "started", trigger: "auto" },
      { type: "compaction", id: "compaction-2", phase: "finished", trigger: "auto" },
    ]);
  });

  it("reads a start repeated while the attempt is open as the same attempt", () => {
    const { events, emit } = collect();
    const bridge = createChatEventBridge(emit);
    bridge.callbacks.onCompactionStart({ trigger: "auto" });
    bridge.callbacks.onCompactionStart({ trigger: "auto" });
    bridge.callbacks.onCompaction({ trigger: "auto" });
    expect(compactions(events)).toEqual([
      { type: "compaction", id: "compaction-1", phase: "started", trigger: "auto" },
      { type: "compaction", id: "compaction-1", phase: "finished", trigger: "auto" },
    ]);
  });

  it("names a failure that had no start, and no reason, with a fresh id", () => {
    const { events, emit } = collect();
    const bridge = createChatEventBridge(emit);
    bridge.callbacks.onCompactionFailed({ trigger: "auto" });
    expect(compactions(events)).toEqual([{ type: "compaction", id: "compaction-1", phase: "failed", trigger: "auto" }]);
  });

  it("names a finish that had no start with a fresh id", () => {
    const { events, emit } = collect();
    const bridge = createChatEventBridge(emit);
    bridge.callbacks.onCompaction({ trigger: "manual" });
    bridge.callbacks.onCompaction({ trigger: "manual" });
    expect(compactions(events).map((ev) => ev.id)).toEqual(["compaction-1", "compaction-2"]);
  });
});

describe("formatToolUse hook", () => {
  it("projects custom summary and details when provided, and falls back otherwise", () => {
    const { events, emit } = collect();
    const bridge = createChatEventBridge(emit, {
      formatToolUse: (info) => {
        if (info.name === "mcp__glasses__read_health") {
          return {
            summary: "Reading Apple Health",
            details: [{ label: "Metrics", value: "sleep, hrv" }],
          };
        }
        return undefined;
      },
    });
    bridge.callbacks.onToolUse({
      name: "mcp__glasses__read_health",
      input: { metrics: ["sleep", "hrv"] },
    });
    bridge.callbacks.onToolUse({
      name: "Bash",
      input: { command: "bun test" },
    });
    expect(events).toEqual([
      {
        type: "tool_use",
        name: "mcp__glasses__read_health",
        summary: "Reading Apple Health",
        details: [{ label: "Metrics", value: "sleep, hrv" }],
      },
      {
        type: "tool_use",
        name: "Bash",
        details: [{ label: "Command", value: "bun test" }],
      },
    ]);
  });

  it("suppresses details when formatToolUse returns an empty details array", () => {
    const { events, emit } = collect();
    const bridge = createChatEventBridge(emit, {
      formatToolUse: () => ({ summary: "Running command", details: [] }),
    });
    bridge.callbacks.onToolUse({
      name: "Bash",
      input: { command: "bun test" },
    });
    expect(events).toEqual([
      { type: "tool_use", name: "Bash", summary: "Running command" },
    ]);
  });

  it("falls back to built-in projection if formatToolUse throws or returns non-array details", () => {
    const { events, emit } = collect();
    const throwingBridge = createChatEventBridge(emit, {
      formatToolUse: () => {
        throw new Error("boom");
      },
    });
    throwingBridge.callbacks.onToolUse({
      name: "Bash",
      summary: "bun test",
      input: { command: "bun test" },
    });
    const badDetailsBridge = createChatEventBridge(emit, {
      formatToolUse: () => ({ summary: "Custom", details: "invalid" as unknown as [] }),
    });
    badDetailsBridge.callbacks.onToolUse({
      name: "Bash",
      input: { command: "ls" },
    });
    expect(events).toEqual([
      {
        type: "tool_use",
        name: "Bash",
        summary: "bun test",
        details: [{ label: "Command", value: "bun test" }],
      },
      {
        type: "tool_use",
        name: "Bash",
        summary: "Custom",
        details: [{ label: "Command", value: "ls" }],
      },
    ]);
  });
});

it("round trips refinements with the same projection as initial tool uses", () => {
  const { events, emit } = collect();
  const { callbacks } = createChatEventBridge(emit);
  const nestedToolNames = ["mcp__demo__check", "mcp__demo__list"];
  callbacks.onToolUse?.({ name: "execute", traceId: 1, callId: "e" });
  callbacks.onToolResult?.({ callId: "e", content: {}, refinedUse: { name: "ExecuteBatch", traceId: 1, nestedToolNames } });
  const decoded = events.map(e => mapSseToChatEvent(parseSseBuffer(encodeChatEvent(e)).events[0]!));
  expect(decoded).toMatchObject([{ type: "tool_use", traceId: 1 }, {
    type: "tool_update", traceId: 1, nestedToolNames, details: nestedToolNames.map(value => ({ value })),
  }]);
});

it("keeps usable tool fields when nested metadata is malformed", () => {
  const event = mapSseToChatEvent({ event: "tool_use", data: { name: "execute", nestedToolNames: ["mcp__demo__ping", 5] } });
  expect(event).toEqual({ type: "tool_use", name: "execute" });
});

it("applies the configured tool formatter to the refined identity", () => {
  const { events, emit } = collect();
  const { callbacks } = createChatEventBridge(emit, { formatToolUse: info => ({ summary: info.name }) });
  callbacks.onToolUse?.({ name: "execute", traceId: 1, callId: "e" });
  const name = "mcp__demo__check";
  callbacks.onToolResult?.({ callId: "e", content: {}, refinedUse: { name, traceId: 1 } });
  expect(events.at(-1)).toMatchObject({ type: "tool_update", name, summary: name });
});

it("projects Cursor ACP tool identities and late edit locations on wire 23", () => {
  const { events, emit } = collect();
  const { callbacks } = createChatEventBridge(emit);
  callbacks.onToolUse?.({ callId: "call-1", name: "mcp__merlo__list_threads" });
  callbacks.onToolUse?.({ callId: "call-2", traceId: 1, name: "Edit" });
  callbacks.onToolResult?.({ callId: "call-2", content: {}, refinedUse: { name: "Edit", traceId: 1, filePaths: ["a.ts", "b.ts"] } });
  const decoded = events.map(event => mapSseToChatEvent(parseSseBuffer(encodeChatEvent(event)).events[0]!));
  expect(decoded).toMatchObject([
    { type: "tool_use", name: "mcp__merlo__list_threads" },
    { type: "tool_use", name: "Edit", traceId: 1 },
    { type: "tool_update", name: "Edit", traceId: 1, details: [{ value: "a.ts" }, { value: "b.ts" }] },
  ]);
});
