import { describe, expect, it } from "vitest";
import {
  PROTOCOL_VERSION,
  isTerminalEvent,
  threadTitleEvent,
  type ChatStreamEvent,
} from "../src/index";
import {
  consumeSseResponse,
  encodeChatEvent,
  formatSseEvent,
  mapSseToChatEvent,
  parseSseBuffer,
  toSseEvent,
} from "../src/index";

describe("parseSseBuffer", () => {
  it("parses a complete event block and returns the trailing remainder", () => {
    const result = parseSseBuffer(
      'event: assistant_text\ndata: {"text":"hi"}\n\nevent: done\ndata: {"exi',
    );
    expect(result.events).toEqual([
      { event: "assistant_text", data: { text: "hi" } },
    ]);
    expect(result.remainder).toBe('event: done\ndata: {"exi');
  });

  it("parses multiple events from one buffer", () => {
    const result = parseSseBuffer(
      'event: a\ndata: {"x":1}\n\nevent: b\ndata: {"y":2}\n\n',
    );
    expect(result.events).toHaveLength(2);
    expect(result.remainder).toBe("");
  });

  it("joins multi-line data before JSON parsing", () => {
    const result = parseSseBuffer('event: a\ndata: {"x":\ndata: 1}\n\n');
    expect(result.events).toEqual([{ event: "a", data: { x: 1 } }]);
  });

  it("leaves non-JSON data as a string", () => {
    const result = parseSseBuffer("event: a\ndata: plain text\n\n");
    expect(result.events).toEqual([{ event: "a", data: "plain text" }]);
  });

  it("defaults the event name to message", () => {
    const result = parseSseBuffer('data: {"x":1}\n\n');
    expect(result.events).toEqual([{ event: "message", data: { x: 1 } }]);
  });

  it("skips blocks with no data lines", () => {
    const result = parseSseBuffer("event: a\n\n");
    expect(result.events).toEqual([]);
  });

  it("accepts CRLF framing and line endings", () => {
    const result = parseSseBuffer(
      'event: assistant_text\r\ndata: {"text":"hi"}\r\n\r\nevent: done\r\ndata: {',
    );
    expect(result.events).toEqual([
      { event: "assistant_text", data: { text: "hi" } },
    ]);
    expect(result.remainder).toBe("event: done\r\ndata: {");
  });

  it("strips only the single optional space after the data colon", () => {
    const result = parseSseBuffer("data:  padded \n\n");
    expect(result.events).toEqual([{ event: "message", data: " padded " }]);
  });

  it("accepts mixed line endings: LF field lines closed by a CRLF blank line", () => {
    const result = parseSseBuffer(
      'event: assistant_text\ndata: {"text":"hi"}\n\r\nevent: done\ndata: {"exitCode":0}\n\r\n',
    );
    expect(result.events).toEqual([
      { event: "assistant_text", data: { text: "hi" } },
      { event: "done", data: { exitCode: 0 } },
    ]);
    expect(result.remainder).toBe("");
  });

  it("accepts CRLF field lines closed by a lone-CR blank line", () => {
    const result = parseSseBuffer('event: a\r\ndata: {"x":1}\r\n\rdata: 2\n\n');
    expect(result.events).toEqual([
      { event: "a", data: { x: 1 } },
      { event: "message", data: 2 },
    ]);
    expect(result.remainder).toBe("");
  });

  it("holds back a trailing CR so a CRLF boundary split across chunks parses once complete", () => {
    // The stream's frame boundary is \n\r\n; the chunk cut lands between the
    // \r and the \n, so the first parse must not treat the bare \r as a
    // complete terminator.
    const first = parseSseBuffer('event: a\ndata: {"x":1}\n\r');
    expect(first.events).toEqual([]);
    expect(first.remainder).toBe('event: a\ndata: {"x":1}\n\r');

    const second = parseSseBuffer(
      first.remainder + '\nevent: b\ndata: {"y":2}\n\r\n',
    );
    expect(second.events).toEqual([
      { event: "a", data: { x: 1 } },
      { event: "b", data: { y: 2 } },
    ]);
    expect(second.remainder).toBe("");
  });
});

describe("mapSseToChatEvent", () => {
  it("maps session_started", () => {
    expect(
      mapSseToChatEvent({ event: "session_started", data: { sessionId: "s1" } }),
    ).toEqual({ type: "session_started", sessionId: "s1" });
  });

  it("carries protocolVersion through session_started when present", () => {
    expect(
      mapSseToChatEvent({
        event: "session_started",
        data: { sessionId: "s1", protocolVersion: 1 },
      }),
    ).toEqual({ type: "session_started", sessionId: "s1", protocolVersion: 1 });
  });

  it("rejects session_started without a string sessionId", () => {
    expect(mapSseToChatEvent({ event: "session_started", data: {} })).toBeNull();
  });

  it("maps assistant_text", () => {
    expect(
      mapSseToChatEvent({ event: "assistant_text", data: { text: "hello" } }),
    ).toEqual({ type: "assistant_text", text: "hello" });
  });

  it("maps assistant_text_delta", () => {
    expect(
      mapSseToChatEvent({ event: "assistant_text_delta", data: { index: 2, delta: "hel" } }),
    ).toEqual({ type: "assistant_text_delta", index: 2, delta: "hel" });
  });

  it("rejects assistant_text_delta without a valid index or delta", () => {
    for (const data of [
      { index: -1, delta: "x" },
      { index: 1.5, delta: "x" },
      { index: "0", delta: "x" },
      { delta: "x" },
      { index: 0 },
      { index: 0, delta: 7 },
    ]) {
      expect(mapSseToChatEvent({ event: "assistant_text_delta", data })).toBeNull();
    }
  });

  it("maps thinking_delta", () => {
    expect(
      mapSseToChatEvent({ event: "thinking_delta", data: { index: 1, delta: "checking" } }),
    ).toEqual({ type: "thinking_delta", index: 1, delta: "checking" });
  });

  it("maps thinking and rejects malformed payloads", () => {
    expect(
      mapSseToChatEvent({ event: "thinking", data: { text: "**Checking**" } }),
    ).toEqual({ type: "thinking", text: "**Checking**" });
    expect(mapSseToChatEvent({ event: "thinking", data: {} })).toBeNull();
    expect(mapSseToChatEvent({ event: "thinking", data: { text: 42 } })).toBeNull();
    expect(
      mapSseToChatEvent({ event: "thinking", data: { text: "", startedAt: 5, durationMs: 0 } }),
    ).toEqual({ type: "thinking", text: "", startedAt: 5, durationMs: 0 });
    expect(
      mapSseToChatEvent({ event: "thinking", data: { text: "a", startedAt: "5", durationMs: -1 } }),
    ).toEqual({ type: "thinking", text: "a" });
  });

  it("maps thinking_started and rejects one without an index or a start", () => {
    expect(
      mapSseToChatEvent({ event: "thinking_started", data: { index: 1, startedAt: 5 } }),
    ).toEqual({ type: "thinking_started", index: 1, startedAt: 5 });
    expect(mapSseToChatEvent({ event: "thinking_started", data: { index: 1 } })).toBeNull();
    expect(mapSseToChatEvent({ event: "thinking_started", data: { index: -1, startedAt: 5 } })).toBeNull();
  });

  it("rejects thinking_delta without a valid index or delta", () => {
    for (const data of [
      { index: -1, delta: "x" },
      { index: 1.5, delta: "x" },
      { index: "0", delta: "x" },
      { delta: "x" },
      { index: 0 },
      { index: 0, delta: 7 },
    ]) {
      expect(mapSseToChatEvent({ event: "thinking_delta", data })).toBeNull();
    }
  });

  it("maps tool_use with optional summary and details", () => {
    expect(mapSseToChatEvent({ event: "tool_use", data: { name: "Bash" } })).toEqual(
      { type: "tool_use", name: "Bash" },
    );
    expect(
      mapSseToChatEvent({
        event: "tool_use",
        data: {
          name: "Bash",
          summary: "bun test",
          details: [{ label: "Command", value: "bun test" }],
        },
      }),
    ).toEqual({
      type: "tool_use",
      name: "Bash",
      summary: "bun test",
      details: [{ label: "Command", value: "bun test" }],
    });
  });

  it("maps optional task metadata on tool_use", () => {
    expect(
      mapSseToChatEvent({
        event: "tool_use",
        data: {
          name: "TaskUpdate",
          task: { id: "7", subject: "Ship task indicators", status: "completed" },
        },
      }),
    ).toEqual({
      type: "tool_use",
      name: "TaskUpdate",
      task: { id: "7", subject: "Ship task indicators", status: "completed" },
    });
  });

  it("maps optional Codex plan items on tool_use", () => {
    expect(
      mapSseToChatEvent({
        event: "tool_use",
        data: {
          name: "TodoWrite",
          plan: [
            { text: "Inspect repository", status: "completed" },
            { text: "Implement support", status: "in_progress" },
          ],
        },
      }),
    ).toEqual({
      type: "tool_use",
      name: "TodoWrite",
      plan: [
        { text: "Inspect repository", status: "completed" },
        { text: "Implement support", status: "in_progress" },
      ],
    });
  });

  it("drops a malformed Codex plan snapshot without dropping the tool call", () => {
    expect(
      mapSseToChatEvent({
        event: "tool_use",
        data: {
          name: "TodoWrite",
          plan: [
            { text: "Valid step", status: "completed" },
            { text: "Missing status" },
          ],
        },
      }),
    ).toEqual({ type: "tool_use", name: "TodoWrite" });
  });

  it("preserves empty tool_use details arrays", () => {
    expect(
      mapSseToChatEvent({ event: "tool_use", data: { name: "Bash", details: [] } }),
    ).toEqual({ type: "tool_use", name: "Bash", details: [] });
  });

  it("drops malformed tool_use details but keeps the event", () => {
    expect(
      mapSseToChatEvent({
        event: "tool_use",
        data: { name: "Bash", details: [{ label: 1 }] },
      }),
    ).toEqual({ type: "tool_use", name: "Bash" });
  });

  it("maps question", () => {
    expect(
      mapSseToChatEvent({
        event: "question",
        data: { question: "Which?", options: ["A", "B"] },
      }),
    ).toEqual({ type: "question", question: "Which?", options: ["A", "B"] });
  });

  it("maps a question with one option", () => {
    expect(
      mapSseToChatEvent({
        event: "question",
        data: { question: "Which?", options: ["only"] },
      }),
    ).toEqual({ type: "question", question: "Which?", options: ["only"] });
  });

  it("keeps a form question's list through encoding and decoding", () => {
    const events: ChatStreamEvent[] = [
      {
        type: "question",
        question: "Where?",
        options: ["A"],
        questions: [
          { question: "Where?", options: ["A"] },
          { question: "Split?", options: ["B", "C"], multi: true },
        ],
      },
      {
        type: "question",
        question: "Which?",
        options: ["A", "B"],
        multi: true,
        questions: [{ question: "Which?", options: ["A", "B"], multi: true }],
      },
    ];
    for (const ev of events) {
      const { events: frames } = parseSseBuffer(encodeChatEvent(ev));
      expect(mapSseToChatEvent(frames[0]!)).toEqual(ev);
    }
  });

  it("drops a malformed question list or multi but keeps the question", () => {
    for (const extra of [
      { questions: [] },
      { questions: "nope" },
      { questions: [{ question: "Q?", options: [] }] },
      { questions: [{ question: "Q?", options: ["A"], multi: "yes" }] },
      { questions: [{ question: 3, options: ["A"] }] },
    ]) {
      expect(
        mapSseToChatEvent({ event: "question", data: { question: "Which?", options: ["A"], ...extra } }),
      ).toEqual({ type: "question", question: "Which?", options: ["A"] });
    }
  });

  it("normalizes options by the question block's rules", () => {
    expect(
      mapSseToChatEvent({ event: "question", data: { question: "Which?", options: [" A ", "A", "B"] } }),
    ).toEqual({ type: "question", question: "Which?", options: ["A", "B"] });
  });

  it("trims the question, skips unusable options, and caps them at eight", () => {
    const options = [" A ", 1, "", "x".repeat(501), "B", "C", "D", "E", "F", "G", "H", "I"];
    expect(
      mapSseToChatEvent({ event: "question", data: { question: "  Which?  ", options } }),
    ).toEqual({ type: "question", question: "Which?", options: ["A", "B", "C", "D", "E", "F", "G", "H"] });
  });

  it("rejects a blank or over-long question", () => {
    for (const question of ["   ", "q".repeat(501)]) {
      expect(mapSseToChatEvent({ event: "question", data: { question, options: ["A"] } })).toBeNull();
    }
  });

  it("normalizes every entry of a form's question list", () => {
    expect(
      mapSseToChatEvent({
        event: "question",
        data: {
          question: "Where?",
          options: ["A"],
          questions: [
            { question: " Where? ", options: ["A", " A "] },
            { question: "Which?", options: [" B ", "C"], multi: true },
          ],
        },
      }),
    ).toEqual({
      type: "question",
      question: "Where?",
      options: ["A"],
      questions: [
        { question: "Where?", options: ["A"] },
        { question: "Which?", options: ["B", "C"], multi: true },
      ],
    });
  });

  it("rejects a question whose own multi is not a boolean", () => {
    expect(
      mapSseToChatEvent({ event: "question", data: { question: "Which?", options: ["A"], multi: "yes" } }),
    ).toBeNull();
  });

  it("rejects a question with no usable options", () => {
    for (const options of [[], [""], [" "]]) {
      expect(
        mapSseToChatEvent({ event: "question", data: { question: "Which?", options } }),
      ).toBeNull();
    }
  });

  it("maps plan", () => {
    expect(
      mapSseToChatEvent({
        event: "plan",
        data: { planMarkdown: "# T\nBody.", title: "T" },
      }),
    ).toEqual({ type: "plan", planMarkdown: "# T\nBody.", title: "T" });
  });

  it("maps a plan with a null title", () => {
    expect(
      mapSseToChatEvent({
        event: "plan",
        data: { planMarkdown: "no heading", title: null },
      }),
    ).toEqual({ type: "plan", planMarkdown: "no heading", title: null });
  });

  it("drops a plan without markdown", () => {
    expect(mapSseToChatEvent({ event: "plan", data: { title: "T" } })).toBeNull();
  });

  it("drops a plan whose markdown is only whitespace", () => {
    expect(
      mapSseToChatEvent({ event: "plan", data: { planMarkdown: " \n\t", title: null } }),
    ).toBeNull();
  });

  it("maps controls through the core validator, dropping extension fields", () => {
    const spec = {
      controls: [
        {
          id: "radius",
          type: "slider",
          label: "Radius",
          min: 0,
          max: 32,
          unit: "px",
          value: 8,
        },
      ],
      styles: [{ property: "border-radius", template: "{radius}" }],
    };
    const mapped = mapSseToChatEvent({ event: "controls", data: spec });
    expect(mapped?.type).toBe("controls");
    if (mapped?.type === "controls") {
      expect(mapped.spec.controls[0]?.id).toBe("radius");
      expect("styles" in mapped.spec).toBe(false);
    }
  });

  it("rejects an invalid controls payload", () => {
    expect(
      mapSseToChatEvent({ event: "controls", data: { controls: [] } }),
    ).toBeNull();
  });

  it("maps a view through the catalog validator", () => {
    const mapped = mapSseToChatEvent({
      event: "view",
      data: {
        components: [
          { id: "root", type: "Stack", children: ["t"] },
          { id: "t", type: "Text", value: "hi" },
          { id: "bad", type: "Hologram" },
        ],
      },
    });
    expect(mapped).toMatchObject({ type: "view" });
    const specValue = (mapped as { spec: { components: { id: string }[] } }).spec;
    expect(specValue.components.map((c) => c.id)).toEqual(["root", "t"]);
  });

  it("rejects a view without a valid root", () => {
    expect(mapSseToChatEvent({
      event: "view",
      data: { components: [{ id: "t", type: "Text", value: "x" }] },
    })).toBeNull();
  });

  it("maps a view_line through the component validator", () => {
    expect(mapSseToChatEvent({
      event: "view_line",
      data: { index: 1, component: { id: "s1", type: "Divider" } },
    })).toEqual({ type: "view_line", index: 1, component: { id: "s1", type: "Divider" } });
  });

  it("rejects view_line frames with bad indexes or unknown components", () => {
    for (const data of [
      { index: -1, component: { id: "s1", type: "Divider" } },
      { index: 0, component: { id: "s1", type: "Hologram" } },
      { index: 0 },
    ]) {
      expect(mapSseToChatEvent({ event: "view_line", data })).toBeNull();
    }
  });

  it("maps stderr", () => {
    expect(mapSseToChatEvent({ event: "stderr", data: { chunk: "warn\n" } })).toEqual(
      { type: "stderr", chunk: "warn\n" },
    );
  });

  it("maps a complete background-agent lifecycle snapshot", () => {
    expect(mapSseToChatEvent({
      event: "background_agent_updated",
      data: {
        agent: {
          id: "task-1",
          provider: "claude",
          parentToolCallId: "tool-1",
          description: "Inspect authentication",
          agentType: "Explore",
          status: "failed",
          error: "Subagent crashed",
          progress: {
            totalTokens: 1200,
            toolUses: 4,
            durationMs: 900,
            lastToolName: "Grep",
          },
          startedAt: 1_000,
          updatedAt: 2_000,
          endedAt: 1_900,
        },
      },
    })).toEqual({
      type: "background_agent_updated",
      agent: {
        id: "task-1",
        provider: "claude",
        parentToolCallId: "tool-1",
        description: "Inspect authentication",
        agentType: "Explore",
        status: "failed",
        error: "Subagent crashed",
        progress: {
          totalTokens: 1200,
          toolUses: 4,
          durationMs: 900,
          lastToolName: "Grep",
        },
        startedAt: 1_000,
        updatedAt: 2_000,
        endedAt: 1_900,
      },
    });
  });

  it("maps an agy subagent snapshot", () => {
    const agent = {
      id: "call_1",
      provider: "agy",
      parentToolCallId: "call_1",
      description: "River Poet",
      agentType: "self",
      status: "completed",
      summary: "Clear stream flows along",
      startedAt: 1_000,
      updatedAt: 2_000,
      endedAt: 2_000,
    };
    expect(mapSseToChatEvent({ event: "background_agent_updated", data: { agent } }))
      .toEqual({ type: "background_agent_updated", agent });
  });

  it("maps an OpenCode subagent snapshot", () => {
    const agent = {
      id: "ses_dc2268622ffeEpBcr1mhIkJv37",
      provider: "opencode",
      parentToolCallId: "call_sub",
      description: "Read a.txt and report",
      agentType: "general",
      status: "running",
      startedAt: 1_000,
      updatedAt: 2_000,
    };
    expect(mapSseToChatEvent({ event: "background_agent_updated", data: { agent } }))
      .toEqual({ type: "background_agent_updated", agent });
  });

  it("rejects malformed background-agent lifecycle snapshots", () => {
    expect(mapSseToChatEvent({
      event: "background_agent_updated",
      data: { agent: { id: "task-1", provider: "claude", status: "unknown" } },
    })).toBeNull();
    expect(mapSseToChatEvent({
      event: "background_agent_updated",
      data: { agent: { id: "", provider: "claude", status: "running" } },
    })).toBeNull();
  });

  it("treats null background-agent optionals as absent", () => {
    expect(mapSseToChatEvent({
      event: "background_agent_updated",
      data: {
        agent: {
          id: "task-1",
          provider: "claude",
          status: "running",
          parentToolCallId: null,
          description: null,
          progress: null,
          endedAt: null,
          startedAt: 1_000,
          updatedAt: 2_000,
        },
      },
    })).toEqual({
      type: "background_agent_updated",
      agent: {
        id: "task-1",
        provider: "claude",
        status: "running",
        startedAt: 1_000,
        updatedAt: 2_000,
      },
    });
  });

  describe("blank optional background-agent text", () => {
    const base = {
      id: "task-1",
      provider: "claude",
      status: "completed",
      startedAt: 1_000,
      updatedAt: 2_000,
      endedAt: 2_000,
    };
    const decode = (agent: Record<string, unknown>) =>
      mapSseToChatEvent({ event: "background_agent_updated", data: { agent } });

    it("keeps a completed update whose description is empty, without the field", () => {
      expect(decode({ ...base, description: "" })).toEqual({
        type: "background_agent_updated",
        agent: base,
      });
    });

    for (const field of ["parentToolCallId", "description", "agentType", "summary", "error"]) {
      for (const blank of ["", "   "]) {
        it(`keeps the status and other fields when ${field} is ${JSON.stringify(blank)}`, () => {
          const decoded = decode({
            ...base,
            description: "Review the diff",
            progress: { totalTokens: 1_200, toolUses: 3, durationMs: 900, lastToolName: "Read" },
            [field]: blank,
          });
          expect(decoded).toEqual({
            type: "background_agent_updated",
            agent: {
              ...base,
              ...(field === "description" ? {} : { description: "Review the diff" }),
              progress: { totalTokens: 1_200, toolUses: 3, durationMs: 900, lastToolName: "Read" },
            },
          });
        });
      }
    }

    it("keeps the progress counts when lastToolName is blank", () => {
      expect(decode({ ...base, progress: { toolUses: 4, lastToolName: " " } })).toEqual({
        type: "background_agent_updated",
        agent: { ...base, progress: { toolUses: 4 } },
      });
    });
  });

  it("maps context_usage with optional window and model", () => {
    expect(
      mapSseToChatEvent({
        event: "context_usage",
        data: { contextTokens: 21591, contextWindow: 1_000_000, model: "claude-opus-4-8[1m]" },
      }),
    ).toEqual({
      type: "context_usage",
      contextTokens: 21591,
      contextWindow: 1_000_000,
      model: "claude-opus-4-8[1m]",
    });
    expect(
      mapSseToChatEvent({ event: "context_usage", data: { contextTokens: 100 } }),
    ).toEqual({ type: "context_usage", contextTokens: 100 });
  });

  it("maps a user steer, and drops one missing its ids", () => {
    const steer = {
      type: "user_message" as const,
      text: "also update the docs",
      steerId: "steer-1",
      turnId: "turn-1",
      mode: "edit",
      ts: 1_700_000_000_000,
    };
    const { type: _type, ...data } = steer;
    expect(mapSseToChatEvent({ event: "user_message", data })).toEqual(steer);
    expect(mapSseToChatEvent(toSseEvent(steer))).toEqual(steer);
    expect(mapSseToChatEvent({ event: "user_message", data: { ...data, steerId: "" } })).toBeNull();
    expect(mapSseToChatEvent({ event: "user_message", data: { ...data, text: "  " } })).toBeNull();
    expect(mapSseToChatEvent({ event: "user_message", data: { ...data, ts: "now" } })).toBeNull();
  });

  it("maps a steer's files, and a steer of files alone", () => {
    const file = { id: "a1", name: "shot.png", mimeType: "image/png", size: 12 };
    const steer = {
      type: "user_message" as const,
      text: "look at this",
      steerId: "steer-1",
      turnId: "turn-1",
      mode: "edit",
      ts: 1,
      attachments: [file],
    };
    expect(mapSseToChatEvent(toSseEvent(steer))).toEqual(steer);
    const filesOnly = { ...steer, text: "" };
    expect(mapSseToChatEvent(toSseEvent(filesOnly))).toEqual(filesOnly);
    const { type: _type, ...data } = steer;
    expect(mapSseToChatEvent({ event: "user_message", data: { ...data, text: "", attachments: [] } })).toBeNull();
    expect(mapSseToChatEvent({ event: "user_message", data: { ...data, attachments: [{ ...file, id: "" }] } })).toBeNull();
    expect(mapSseToChatEvent({ event: "user_message", data: { ...data, attachments: [{ ...file, size: -1 }] } })).toBeNull();
    expect(mapSseToChatEvent({ event: "user_message", data: { ...data, attachments: "a1" } })).toBeNull();
  });

  it("maps a non-empty thread title", () => {
    expect(
      mapSseToChatEvent({ event: "thread_title", data: { title: "Fix login redirect" } }),
    ).toEqual({ type: "thread_title", title: "Fix login redirect" });
    expect(
      mapSseToChatEvent({ event: "thread_title", data: { title: "   " } }),
    ).toBeNull();
  });

  it("reads only the title from an older server's thread_title", () => {
    expect(
      mapSseToChatEvent({
        event: "thread_title",
        data: { title: "Fix login", overarchingTask: "x", pivotCandidate: null },
      }),
    ).toEqual({ type: "thread_title", title: "Fix login" });
  });

  it("threadTitleEvent builds the event from a title", () => {
    expect(threadTitleEvent({ title: "T" })).toEqual({ type: "thread_title", title: "T" });
  });

  it("rejects context_usage without a numeric contextTokens", () => {
    expect(
      mapSseToChatEvent({ event: "context_usage", data: { contextWindow: 200000 } }),
    ).toBeNull();
  });

  it("rejects negative or fractional context token counts", () => {
    expect(
      mapSseToChatEvent({ event: "context_usage", data: { contextTokens: -1 } }),
    ).toBeNull();
    expect(
      mapSseToChatEvent({ event: "context_usage", data: { contextTokens: 1.5 } }),
    ).toBeNull();
  });

  it("drops an empty or non-string model but keeps the event", () => {
    expect(
      mapSseToChatEvent({
        event: "context_usage",
        data: { contextTokens: 100, model: "" },
      }),
    ).toEqual({ type: "context_usage", contextTokens: 100 });
    expect(
      mapSseToChatEvent({
        event: "context_usage",
        data: { contextTokens: 100, model: "   " },
      }),
    ).toEqual({ type: "context_usage", contextTokens: 100 });
    expect(
      mapSseToChatEvent({
        event: "context_usage",
        data: { contextTokens: 100, model: 42 },
      }),
    ).toEqual({ type: "context_usage", contextTokens: 100 });
  });

  it("drops a non-positive or fractional contextWindow but keeps the event", () => {
    expect(
      mapSseToChatEvent({
        event: "context_usage",
        data: { contextTokens: 100, contextWindow: 0 },
      }),
    ).toEqual({ type: "context_usage", contextTokens: 100 });
    expect(
      mapSseToChatEvent({
        event: "context_usage",
        data: { contextTokens: 100, contextWindow: 200_000.5 },
      }),
    ).toEqual({ type: "context_usage", contextTokens: 100 });
  });

  it("maps done with a fallback exit code", () => {
    expect(mapSseToChatEvent({ event: "done", data: { exitCode: 0 } })).toEqual({
      type: "done",
      exitCode: 0,
    });
    expect(mapSseToChatEvent({ event: "done", data: {} })).toEqual({
      type: "done",
      exitCode: -1,
    });
  });

  it("maps aborted with an optional reason", () => {
    expect(mapSseToChatEvent({ event: "aborted", data: {} })).toEqual({
      type: "aborted",
    });
    expect(
      mapSseToChatEvent({ event: "aborted", data: { reason: "timeout" } }),
    ).toEqual({ type: "aborted", reason: "timeout" });
    expect(
      mapSseToChatEvent({ event: "aborted", data: { reason: "weird" } }),
    ).toEqual({ type: "aborted" });
  });

  it("maps error with a fallback message", () => {
    expect(
      mapSseToChatEvent({ event: "error", data: { message: "boom" } }),
    ).toEqual({ type: "error", message: "boom" });
    expect(mapSseToChatEvent({ event: "error", data: {} })).toEqual({
      type: "error",
      message: "unknown error",
    });
  });

  it("returns null for unknown events", () => {
    expect(mapSseToChatEvent({ event: "nope", data: {} })).toBeNull();
  });
});

describe("encode/decode round trip", () => {
  const events: ChatStreamEvent[] = [
    { type: "session_started", sessionId: "s1", protocolVersion: PROTOCOL_VERSION },
    { type: "assistant_text", text: "hello **world**" },
    {
      type: "tool_use",
      name: "Read",
      summary: "api.ts",
      details: [{ label: "File", value: "api.ts" }],
    },
    { type: "question", question: "Which nav?", options: ["Sidebar", "Top bar"] },
    { type: "plan", planMarkdown: "# Plan\n\n1. Do it.", title: "Plan" },
    { type: "plan", planMarkdown: "headingless", title: null },
    {
      type: "controls",
      spec: {
        title: "Corners",
        controls: [
          {
            id: "radius",
            type: "slider",
            label: "Radius",
            min: 0,
            max: 32,
            step: 1,
            unit: "px",
            value: 8,
          },
        ],
      },
    },
    { type: "tool_use", name: "Mystery", details: [] },
    {
      type: "context_usage",
      contextTokens: 21591,
      contextWindow: 1_000_000,
      model: "claude-opus-4-8[1m]",
    },
    { type: "context_usage", contextTokens: 4004 },
    { type: "thread_title", title: "Fix login redirect" },
    {
      type: "background_agent_updated",
      agent: {
        id: "agent-thread",
        provider: "codex",
        description: "Inspect authentication",
        status: "completed",
        summary: "Found the session middleware",
        startedAt: 1_000,
        updatedAt: 2_000,
        endedAt: 2_000,
      },
    },
    { type: "stderr", chunk: "some diagnostics\nwith newlines" },
    { type: "done", exitCode: 0 },
    { type: "aborted", reason: "timeout" },
    { type: "error", message: "boom" },
  ];

  it("survives encodeChatEvent → parseSseBuffer → mapSseToChatEvent for every variant", () => {
    for (const original of events) {
      const wire = encodeChatEvent(original);
      const { events: parsed, remainder } = parseSseBuffer(wire);
      expect(remainder).toBe("");
      expect(parsed).toHaveLength(1);
      expect(mapSseToChatEvent(parsed[0]!)).toEqual(original);
    }
  });

  it("formats SSE frames with event and data lines", () => {
    expect(formatSseEvent({ event: "done", data: { exitCode: 0 } })).toBe(
      'event: done\ndata: {"exitCode":0}\n\n',
    );
  });

  it("strips the type discriminant into the SSE event name", () => {
    expect(toSseEvent({ type: "assistant_text", text: "hi" })).toEqual({
      event: "assistant_text",
      data: { text: "hi" },
    });
  });

  it("sends the controls spec itself as the data payload", () => {
    const spec = {
      controls: [
        { id: "r", type: "slider" as const, label: "R", min: 0, max: 1, value: 0 },
      ],
    };
    expect(toSseEvent({ type: "controls", spec })).toEqual({
      event: "controls",
      data: spec,
    });
  });
});

describe("consumeSseResponse", () => {
  it("supports a custom mapEvent for app-extended validation", async () => {
    const wire =
      'event: assistant_text\ndata: {"text":"hi"}\n\n' +
      'event: controls\ndata: {"controls":[{"id":"r","type":"slider","label":"R","min":0,"max":1,"value":0}],"styles":[]}\n\n';
    const seen: string[] = [];
    await consumeSseResponse(
      new Response(wire, { status: 200 }),
      (ev) => seen.push(ev.type),
      {
        // An app validator that requires a non-empty styles extension —
        // the controls frame above fails it and is skipped.
        mapEvent: (ev) => {
          if (ev.event === "controls") return null;
          return mapSseToChatEvent(ev);
        },
      },
    );
    expect(seen).toEqual(["assistant_text"]);
  });
});

describe("consumeSseResponse with hostile or failing input", () => {
  const frame = (event: string, data: unknown): string =>
    `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

  for (const type of ["constructor", "__proto__", "toString"]) {
    it(`delivers the events around a view_line whose component type is ${type}`, async () => {
      const wire = frame("view_line", { index: 0, component: { id: "a", type } })
        + frame("assistant_text", { text: "after" });
      const seen: ChatStreamEvent[] = [];
      await consumeSseResponse(new Response(wire, { status: 200 }), (ev) => seen.push(ev));
      expect(seen).toEqual([{ type: "assistant_text", text: "after" }]);
    });

    it(`delivers the events around a frame named ${type}`, async () => {
      const wire = frame(type, { text: "x" }) + frame("assistant_text", { text: "after" });
      const seen: ChatStreamEvent[] = [];
      await consumeSseResponse(new Response(wire, { status: 200 }), (ev) => seen.push(ev));
      expect(seen).toEqual([{ type: "assistant_text", text: "after" }]);
    });
  }

  const streamOf = (wire: string, onCancel: (reason: unknown) => Promise<void> | void) => {
    const bytes = new TextEncoder().encode(wire);
    return new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
      },
      cancel: onCancel,
    });
  };

  it("cancels and unlocks the body when the handler throws, rejecting with the handler's error", async () => {
    const cancelled: unknown[] = [];
    const body = streamOf(frame("assistant_text", { text: "hi" }), (reason) => {
      cancelled.push(reason);
    });
    const boom = new Error("handler failed");
    await expect(consumeSseResponse(new Response(body, { status: 200 }), () => {
      throw boom;
    })).rejects.toBe(boom);
    expect(cancelled).toEqual([boom]);
    expect(body.locked).toBe(false);
  });

  it("rejects with the handler's error even when cancelling never settles", async () => {
    const body = streamOf(frame("assistant_text", { text: "hi" }), () => new Promise<void>(() => {}));
    const boom = new Error("handler failed");
    await expect(consumeSseResponse(new Response(body, { status: 200 }), () => {
      throw boom;
    })).rejects.toBe(boom);
  });

  it("unlocks the body when the stream ends normally", async () => {
    const body = new Response(frame("assistant_text", { text: "hi" })).body!;
    await consumeSseResponse(new Response(body, { status: 200 }), () => {});
    expect(body.locked).toBe(false);
  });
});

describe("html events over SSE", () => {
  it("round-trips html and html_delta through encode and map", () => {
    const html = { type: "html", content: "<!doctype html>\n<p>x</p>" } as const;
    const parsedHtml = parseSseBuffer(encodeChatEvent(html));
    expect(mapSseToChatEvent(parsedHtml.events[0]!)).toEqual(html);

    const delta = { type: "html_delta", index: 1, delta: "<p>x</p>\n" } as const;
    const parsedDelta = parseSseBuffer(encodeChatEvent(delta));
    expect(mapSseToChatEvent(parsedDelta.events[0]!)).toEqual(delta);
  });

  it("rejects malformed html payloads", () => {
    expect(mapSseToChatEvent({ event: "html", data: {} })).toBeNull();
    expect(mapSseToChatEvent({ event: "html", data: { content: 3 } })).toBeNull();
    expect(mapSseToChatEvent({ event: "html_delta", data: { index: -1, delta: "x" } })).toBeNull();
    expect(mapSseToChatEvent({ event: "html_delta", data: { index: 0 } })).toBeNull();
  });
});

describe("isTerminalEvent", () => {
  it("treats done, aborted, and error as terminal", () => {
    expect(isTerminalEvent({ type: "done", exitCode: 0 })).toBe(true);
    expect(isTerminalEvent({ type: "aborted" })).toBe(true);
    expect(isTerminalEvent({ type: "error", message: "x" })).toBe(true);
    expect(isTerminalEvent({ type: "assistant_text", text: "x" })).toBe(false);
    expect(isTerminalEvent({ type: "stderr", chunk: "x" })).toBe(false);
  });
});

describe("pending_messages", () => {
  const roundTrip = (ev: ChatStreamEvent) => {
    const frame = parseSseBuffer(encodeChatEvent(ev)).events[0]!;
    return mapSseToChatEvent(frame);
  };
  const decode = (event: string, data: unknown) => mapSseToChatEvent({ event, data });

  it("round-trips a snapshot of steers and queued messages", () => {
    const ev: ChatStreamEvent = {
      type: "pending_messages",
      revision: 3,
      messages: [
        { id: "s1", kind: "steer", text: "also tests", mode: "edit", ts: 10 },
        { id: "q1", kind: "queue", text: "then deploy", mode: "plan", ts: 11, from: { threadId: "t2", title: "Parent" } },
      ],
    };
    expect(roundTrip(ev)).toEqual(ev);
  });

  it("keeps the Mac a sender lives on", () => {
    const ev: ChatStreamEvent = {
      type: "pending_messages",
      revision: 1,
      messages: [{
        id: "s1", kind: "steer", text: "hi", mode: "edit", ts: 1,
        from: { threadId: "t2", title: "Parent", machineId: "m2", machineName: "Studio" },
      }],
    };
    expect(roundTrip(ev)).toEqual(ev);
    expect(decode("pending_messages", {
      revision: 1,
      messages: [{ id: "s1", kind: "steer", text: "hi", mode: "edit", ts: 1, from: { threadId: "t2", title: "P", machineId: 3 } }],
    })).toBeNull();
  });

  it("keeps a waiting message's files", () => {
    const file = { id: "a1", name: "notes.pdf", mimeType: "application/pdf", size: 2048 };
    const ev: ChatStreamEvent = {
      type: "pending_messages",
      revision: 2,
      messages: [{ id: "q1", kind: "queue", text: "", mode: "edit", ts: 1, attachments: [file] }],
    };
    expect(roundTrip(ev)).toEqual(ev);
    const good = { id: "q1", kind: "queue", text: "x", mode: "edit", ts: 1 };
    expect(decode("pending_messages", { revision: 1, messages: [{ ...good, attachments: [{ ...file, name: "" }] }] })).toBeNull();
    expect(decode("pending_messages", { revision: 1, messages: [{ ...good, attachments: [{ ...file, size: 1.5 }] }] })).toBeNull();
    expect(decode("pending_messages", { revision: 1, messages: [{ ...good, attachments: {} }] })).toBeNull();
  });

  it("round-trips an empty snapshot", () => {
    const ev: ChatStreamEvent = { type: "pending_messages", revision: 0, messages: [] };
    expect(roundTrip(ev)).toEqual(ev);
  });

  it("drops a malformed snapshot, keeping nothing half-valid", () => {
    const good = { id: "s1", kind: "steer", text: "x", mode: "edit", ts: 1 };
    expect(decode("pending_messages", { messages: [] })).toBeNull();
    expect(decode("pending_messages", { revision: -1, messages: [] })).toBeNull();
    expect(decode("pending_messages", { revision: 1.5, messages: [] })).toBeNull();
    expect(decode("pending_messages", { revision: 1, messages: "x" })).toBeNull();
    expect(decode("pending_messages", { revision: 1, messages: [{ ...good, id: "" }] })).toBeNull();
    expect(decode("pending_messages", { revision: 1, messages: [{ ...good, kind: "later" }] })).toBeNull();
    expect(decode("pending_messages", { revision: 1, messages: [{ ...good, text: 3 }] })).toBeNull();
    expect(decode("pending_messages", { revision: 1, messages: [{ ...good, mode: 3 }] })).toBeNull();
    expect(decode("pending_messages", { revision: 1, messages: [{ ...good, ts: "x" }] })).toBeNull();
    expect(decode("pending_messages", { revision: 1, messages: [{ ...good, from: { threadId: "" , title: "x" } }] })).toBeNull();
    expect(decode("pending_messages", { revision: 1, messages: [{ ...good, from: { threadId: "t" } }] })).toBeNull();
  });
});

describe("MCP events", () => {
  const roundTrip = (ev: ChatStreamEvent) => {
    const frame = parseSseBuffer(encodeChatEvent(ev)).events[0]!;
    return mapSseToChatEvent(frame);
  };
  const decode = (event: string, data: unknown) => mapSseToChatEvent({ event, data });

  it("round-trips a status snapshot", () => {
    const ev: ChatStreamEvent = {
      type: "mcp_status",
      servers: [
        { name: "a", status: "connected" },
        { name: "b", status: "failed", error: "Connection closed" },
      ],
    };
    expect(roundTrip(ev)).toEqual(ev);
  });

  it("drops a malformed status snapshot, keeping nothing half-valid", () => {
    expect(decode("mcp_status", {})).toBeNull();
    expect(decode("mcp_status", { servers: "x" })).toBeNull();
    expect(decode("mcp_status", { servers: [{ name: "a" }] })).toBeNull();
    expect(decode("mcp_status", { servers: [{ name: "a", status: "weird" }] })).toBeNull();
    expect(decode("mcp_status", { servers: [{ name: "", status: "failed" }] })).toBeNull();
  });

  it("round-trips form and URL requests", () => {
    const form: ChatStreamEvent = {
      type: "mcp_elicitation",
      request: {
        id: "r1",
        serverName: "probe",
        message: "Who are you?",
        mode: "form",
        requestedSchema: { type: "object", properties: { name: { type: "string" } } },
      },
    };
    const url: ChatStreamEvent = {
      type: "mcp_elicitation",
      request: { id: "r2", serverName: "probe", message: "Sign in", mode: "url", url: "https://example.com" },
    };
    expect(roundTrip(form)).toEqual(form);
    expect(roundTrip(url)).toEqual(url);
  });

  it("drops a malformed request", () => {
    const base = { id: "r", serverName: "s", message: "m" };
    expect(decode("mcp_elicitation", {})).toBeNull();
    expect(decode("mcp_elicitation", { request: { ...base, mode: "other" } })).toBeNull();
    expect(decode("mcp_elicitation", { request: { ...base, mode: "form" } })).toBeNull();
    expect(decode("mcp_elicitation", { request: { ...base, mode: "form", requestedSchema: [] } })).toBeNull();
    expect(decode("mcp_elicitation", { request: { ...base, mode: "url" } })).toBeNull();
    expect(decode("mcp_elicitation", { request: { id: "", serverName: "s", message: "m", mode: "url", url: "u" } })).toBeNull();
  });

  it("round-trips a resolution and drops a malformed one", () => {
    const ev: ChatStreamEvent = { type: "mcp_elicitation_resolved", id: "r1", action: "accept" };
    expect(roundTrip(ev)).toEqual(ev);
    expect(decode("mcp_elicitation_resolved", { id: "r1" })).toBeNull();
    expect(decode("mcp_elicitation_resolved", { id: "r1", action: "maybe" })).toBeNull();
    expect(decode("mcp_elicitation_resolved", { action: "accept" })).toBeNull();
  });
});

describe("compaction events", () => {
  const roundTrip = (ev: ChatStreamEvent) => {
    const frame = parseSseBuffer(encodeChatEvent(ev)).events[0]!;
    return mapSseToChatEvent(frame);
  };
  const decode = (event: string, data: unknown) => mapSseToChatEvent({ event, data });

  it("round-trips each phase", () => {
    const started: ChatStreamEvent = {
      type: "compaction",
      id: "compaction-1",
      phase: "started",
      trigger: "auto",
      contextTokens: 150_000,
      contextWindow: 200_000,
    };
    const finished: ChatStreamEvent = { type: "compaction", id: "compaction-1", phase: "finished", trigger: "manual" };
    const failed: ChatStreamEvent = {
      type: "compaction",
      id: "compaction-2",
      phase: "failed",
      trigger: "auto",
      error: "Conversation too long",
    };
    expect(roundTrip(started)).toEqual(started);
    expect(roundTrip(finished)).toEqual(finished);
    expect(roundTrip(failed)).toEqual(failed);
  });

  it("drops a compaction with a bad id, phase, or trigger", () => {
    const base = { id: "compaction-1", phase: "started", trigger: "auto" };
    expect(decode("compaction", base)).toEqual({ type: "compaction", ...base });
    expect(decode("compaction", { ...base, id: "" })).toBeNull();
    expect(decode("compaction", { ...base, phase: "paused" })).toBeNull();
    expect(decode("compaction", { ...base, phase: undefined })).toBeNull();
    expect(decode("compaction", { ...base, trigger: "scheduled" })).toBeNull();
  });

  it("keeps a compaction whose size or reason it can't read, without that field", () => {
    const base = { id: "compaction-1", phase: "started", trigger: "auto" } as const;
    expect(decode("compaction", { ...base, contextTokens: -1, contextWindow: 200_000 })).toEqual({ type: "compaction", ...base, contextWindow: 200_000 });
    expect(decode("compaction", { ...base, contextTokens: 5, contextWindow: "big" })).toEqual({ type: "compaction", ...base, contextTokens: 5 });
    expect(decode("compaction", { ...base, contextTokens: 5, contextWindow: 0 })).toEqual({ type: "compaction", ...base, contextTokens: 5 });
    expect(decode("compaction", { ...base, phase: "failed", error: 5 })).toEqual({ type: "compaction", ...base, phase: "failed" });
  });
});

describe("registered block events", () => {
  const roundTrip = (ev: ChatStreamEvent) => mapSseToChatEvent(parseSseBuffer(encodeChatEvent(ev)).events[0]!);
  const decode = (event: string, data: unknown) => mapSseToChatEvent({ event, data });

  it("round-trips each event", () => {
    const events: ChatStreamEvent[] = [
      { type: "block_start", id: "block-1", name: "agent-chart", index: 2 },
      { type: "block_delta", id: "block-1", delta: "a,1\n" },
      { type: "block", id: "block-1", name: "agent-chart", content: "a,1\nb,2" },
      { type: "block_error", id: "block-2", reason: "too_large" },
      { type: "block_end", id: "block-3", as: "text" },
    ];
    for (const ev of events) expect(roundTrip(ev)).toEqual(ev);
  });

  it("keeps an empty delta or content", () => {
    expect(decode("block_delta", { id: "b", delta: "" })).toEqual({ type: "block_delta", id: "b", delta: "" });
    expect(decode("block", { id: "b", name: "n", content: "" })).toEqual({ type: "block", id: "b", name: "n", content: "" });
  });

  it("drops a block_start without an id, a name or a valid index", () => {
    const base = { id: "block-1", name: "agent-chart", index: 0 };
    expect(decode("block_start", { ...base, id: "" })).toBeNull();
    expect(decode("block_start", { ...base, name: 5 })).toBeNull();
    expect(decode("block_start", { ...base, name: "" })).toBeNull();
    expect(decode("block_start", { ...base, index: -1 })).toBeNull();
    expect(decode("block_start", { ...base, index: 0.5 })).toBeNull();
  });

  it("drops a delta or a block whose fields it can't read", () => {
    expect(decode("block_delta", { id: "b" })).toBeNull();
    expect(decode("block_delta", { delta: "x\n" })).toBeNull();
    expect(decode("block", { id: "b", name: "n" })).toBeNull();
    expect(decode("block", { id: "b", content: "x" })).toBeNull();
  });

  it("drops an ending with an unknown reason or form", () => {
    expect(decode("block_error", { id: "b", reason: "invalid" })).toBeNull();
    expect(decode("block_error", { id: "", reason: "too_large" })).toBeNull();
    expect(decode("block_end", { id: "b", as: "html" })).toBeNull();
    expect(decode("block_end", { id: "b" })).toBeNull();
  });
});
