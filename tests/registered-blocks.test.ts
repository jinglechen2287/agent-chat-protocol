import { describe, expect, it } from "vitest";
import type { ChatEventOf, ChatStreamEvent } from "../src/index";
import { createChatEventBridge, type ChatEventBridgeOptions } from "../src/server/index";

const CHART = { name: "agent-chart", maxBytes: 64 };
const NOTE = { name: "agent-note", maxBytes: 1_000 };

/** Streams `message` in chunks of `size`, then completes it. */
function run(
  message: string,
  options: ChatEventBridgeOptions = { blocks: [CHART, NOTE] },
  size = 5,
): ChatStreamEvent[] {
  const events: ChatStreamEvent[] = [];
  const bridge = createChatEventBridge((ev) => events.push(ev), options);
  for (let at = 0; at < message.length; at += size) {
    bridge.callbacks.onAssistantTextDelta(message.slice(at, at + size));
  }
  bridge.callbacks.onAssistantText(message);
  return events;
}

/** Completes `message` with no deltas before it. */
function complete(message: string, options: ChatEventBridgeOptions = { blocks: [CHART, NOTE] }): ChatStreamEvent[] {
  const events: ChatStreamEvent[] = [];
  createChatEventBridge((ev) => events.push(ev), options).callbacks.onAssistantText(message);
  return events;
}

const BLOCK_TYPES = new Set(["block_start", "block_delta", "block", "block_error", "block_end"]);
const blockEvents = (events: ChatStreamEvent[]) => events.filter((ev) => BLOCK_TYPES.has(ev.type));
const ofType = <K extends ChatStreamEvent["type"]>(events: ChatStreamEvent[], type: K) =>
  events.filter((ev): ev is ChatEventOf<K> => ev.type === type);
const deltasOf = (events: ChatStreamEvent[], id: string): string =>
  ofType(events, "block_delta").flatMap((ev) => (ev.id === id ? [ev.delta] : [])).join("");
const prose = (events: ChatStreamEvent[]): string =>
  ofType(events, "assistant_text_delta").map((ev) => ev.delta).join("");

/** Each id's events, in order, by type. */
function lifecycles(events: ChatStreamEvent[]): Map<string, string[]> {
  const byId = new Map<string, string[]>();
  for (const ev of blockEvents(events)) {
    const id = (ev as { id: string }).id;
    byId.set(id, [...(byId.get(id) ?? []), ev.type]);
  }
  return byId;
}

const fenced = (name: string, body: string): string => `\`\`\`${name}\n${body}\n\`\`\``;

describe("a registered block kind", () => {
  it("streams its lines under an occurrence id and completes as a block", () => {
    const message = `Here is the chart.\n\n${fenced("agent-chart", "a,1\nb,2")}\n\nThat is all.`;
    const events = run(message);
    const [start] = ofType(events, "block_start");
    expect(start).toEqual({ type: "block_start", id: start!.id, name: "agent-chart", index: 0 });
    expect(deltasOf(events, start!.id)).toBe("a,1\nb,2\n");
    expect(ofType(events, "block")).toEqual([
      { type: "block", id: start!.id, name: "agent-chart", content: "a,1\nb,2" },
    ]);
    expect(ofType(events, "assistant_text")).toEqual([
      { type: "assistant_text", text: "Here is the chart.\n\nThat is all." },
    ]);
    expect(prose(events)).not.toContain("a,1");
  });

  it("keeps two blocks of one kind in a message apart", () => {
    const message = [fenced("agent-chart", "first"), "Between.", fenced("agent-chart", "second"), ""].join("\n");
    const events = run(message);
    const starts = ofType(events, "block_start");
    expect(starts).toHaveLength(2);
    expect(starts[0]!.id).not.toBe(starts[1]!.id);
    expect(deltasOf(events, starts[0]!.id)).toBe("first\n");
    expect(deltasOf(events, starts[1]!.id)).toBe("second\n");
    expect(ofType(events, "block")).toEqual([
      { type: "block", id: starts[0]!.id, name: "agent-chart", content: "first" },
      { type: "block", id: starts[1]!.id, name: "agent-chart", content: "second" },
    ]);
    // Prose resumes after a registered block closes.
    expect(prose(events)).toContain("Between.");
  });

  it("gives every occurrence in a turn its own id", () => {
    const events: ChatStreamEvent[] = [];
    const bridge = createChatEventBridge((ev) => events.push(ev), { blocks: [CHART] });
    const message = fenced("agent-chart", "x");
    for (let i = 0; i < 3; i += 1) {
      bridge.callbacks.onAssistantTextDelta(message);
      bridge.callbacks.onAssistantText(message);
    }
    const ids = ofType(events, "block").map((ev) => ev.id);
    expect(new Set(ids).size).toBe(3);
    expect(ofType(events, "block_start").map((ev) => ev.index)).toEqual([0, 1, 2]);
  });

  it("streams kinds of different names side by side", () => {
    const events = run([fenced("agent-note", "remember"), fenced("agent-chart", "c,3"), ""].join("\n"));
    expect(ofType(events, "block").map((ev) => [ev.name, ev.content])).toEqual([
      ["agent-note", "remember"],
      ["agent-chart", "c,3"],
    ]);
  });

  it("keeps indentation and blank lines in its content, and reads CRLF as LF", () => {
    const events = run("```agent-note\r\n  indented\r\n\r\nlast\r\n```\r\n");
    const [start] = ofType(events, "block_start");
    expect(deltasOf(events, start!.id)).toBe("  indented\n\nlast\n");
    expect(ofType(events, "block")[0]!.content).toBe("  indented\n\nlast");
  });

  it("opens at an indented fence, as the built-in kinds do", () => {
    const events = run("Steps:\n  ```agent-note\n  body\n  ```\n");
    expect(ofType(events, "block")[0]!.content).toBe("  body");
  });

  it("does not depend on where the chunks split", () => {
    const message = `Intro\n${fenced("agent-chart", "a,1\nb,2")}\nmid\n${fenced("agent-note", "n")}\nend`;
    const whole = summary(run(message, undefined, message.length));
    for (let size = 1; size < 12; size += 1) {
      expect(summary(run(message, undefined, size)), `chunks of ${size}`).toEqual(whole);
    }
  });
});

/** Chunking changes how fragments group, not what they add up to: the events other than fragments, the prose, and what each id's deltas add up to. */
function summary(events: ChatStreamEvent[]) {
  const ids = ofType(events, "block_start").map((ev) => ev.id);
  return {
    events: events.filter((ev) => ev.type !== "assistant_text_delta" && ev.type !== "block_delta"),
    prose: prose(events),
    blocks: ids.map((id) => deltasOf(events, id)),
  };
}

describe("fences that are not registered blocks", () => {
  it("leaves an unregistered fence in the assistant text", () => {
    const message = `Look:\n${fenced("agent-table", "a|b")}\nDone.`;
    const events = run(message);
    expect(blockEvents(events)).toEqual([]);
    expect(ofType(events, "assistant_text")).toEqual([{ type: "assistant_text", text: message }]);
    expect(prose(events)).toBe(message);
  });

  it("does not lift a registered fence inside a plan", () => {
    const message = `<proposed_plan>\n# Plan\n${fenced("agent-chart", "x")}\n</proposed_plan>`;
    const events = run(message);
    expect(blockEvents(events)).toEqual([]);
    expect(ofType(events, "plan")[0]!.planMarkdown).toContain("```agent-chart");
  });

  it("does not lift a registered fence inside a built-in block", () => {
    const events = run(`\`\`\`agent-html\n<pre>\n\`\`\`agent-chart\n</pre>\n\`\`\``);
    expect(blockEvents(events)).toEqual([]);
    expect(ofType(events, "html")).toHaveLength(1);
  });
});

describe("a registered block that does not complete as a block", () => {
  it("completes as text when the message ends with it still open", () => {
    const message = "Partial:\n```agent-chart\na,1\nb,";
    const events = run(message);
    const [start] = ofType(events, "block_start");
    expect(deltasOf(events, start!.id)).toBe("a,1\n");
    expect(ofType(events, "assistant_text")).toEqual([{ type: "assistant_text", text: message }]);
    expect(ofType(events, "block_end")).toEqual([{ type: "block_end", id: start!.id, as: "text" }]);
    expect(ofType(events, "block")).toEqual([]);
  });

  it("completes a blank block as text", () => {
    const message = "Empty:\n```agent-chart\n  \n```";
    const events = run(message);
    const [start] = ofType(events, "block_start");
    expect(ofType(events, "block_end")).toEqual([{ type: "block_end", id: start!.id, as: "text" }]);
    expect(ofType(events, "assistant_text")).toEqual([{ type: "assistant_text", text: message }]);
  });

  it("emits nothing for an open block the stream never showed", () => {
    const message = "Partial:\n```agent-chart\na,1";
    const events = complete(message);
    expect(blockEvents(events)).toEqual([]);
    expect(events).toEqual([{ type: "assistant_text", text: message }]);
  });
});

describe("the byte cap", () => {
  // Three bytes per "€": 21 of them is 63 bytes, one under CHART's cap of 64.
  const fits = "€".repeat(21) + "x";
  const over = "€".repeat(21) + "xy";

  it("measures content in UTF-8 bytes, up to and including the cap", () => {
    for (const events of [run(fenced("agent-chart", fits)), complete(fenced("agent-chart", fits))]) {
      expect(ofType(events, "block").map((ev) => ev.content)).toEqual([fits]);
      expect(ofType(events, "block_error")).toEqual([]);
    }
  });

  it("stops streaming a block's lines once they pass the cap, and ends it when its message completes", () => {
    const events: ChatStreamEvent[] = [];
    const bridge = createChatEventBridge((ev) => events.push(ev), { blocks: [CHART] });
    bridge.callbacks.onAssistantTextDelta(`Intro\n\`\`\`agent-chart\n${"a".repeat(40)}\n`);
    const [start] = ofType(events, "block_start");
    const streamed = deltasOf(events, start!.id);
    expect(streamed).toBe(`${"a".repeat(40)}\n`);
    bridge.callbacks.onAssistantTextDelta(`${"b".repeat(40)}\n${"c".repeat(40)}\n\`\`\`\nAfter.`);
    // Nothing more of it streams, and the prose after it does.
    expect(deltasOf(events, start!.id)).toBe(streamed);
    expect(prose(events)).toBe("Intro\nAfter.");
    expect(ofType(events, "block_error")).toEqual([]);
    bridge.callbacks.onAssistantText(`Intro\n\`\`\`agent-chart\n${"a".repeat(40)}\n${"b".repeat(40)}\n${"c".repeat(40)}\n\`\`\`\nAfter.`);
    expect(ofType(events, "block_error")).toEqual([{ type: "block_error", id: start!.id, reason: "too_large" }]);
  });

  it("completes a block over the cap as one block_error, and drops it from the text", () => {
    const message = `Before.\n\n${fenced("agent-chart", over)}\n\nAfter.`;
    for (const events of [run(message), complete(message)]) {
      const [start] = ofType(events, "block_start");
      expect(lifecycles(events).get(start!.id)?.filter((type) => type !== "block_delta")).toEqual([
        "block_start",
        "block_error",
      ]);
      expect(ofType(events, "block_error")).toEqual([{ type: "block_error", id: start!.id, reason: "too_large" }]);
      expect(ofType(events, "assistant_text")).toEqual([{ type: "assistant_text", text: "Before.\n\nAfter." }]);
    }
  });

  it("cuts off an open block over the cap instead of keeping it as text", () => {
    const message = `Before.\n\`\`\`agent-chart\n${over}\nmore`;
    for (const events of [run(message), complete(message)]) {
      expect(ofType(events, "block_error")).toHaveLength(1);
      expect(ofType(events, "block_end")).toEqual([]);
      expect(ofType(events, "assistant_text")).toEqual([{ type: "assistant_text", text: "Before." }]);
    }
  });

  it("keeps a block over the cap in its message's text, ending it as text, for a kind that asks for that", () => {
    const chart = { ...CHART, overCap: "text" as const };
    const message = `Before.\n\n${fenced("agent-chart", over)}\n\nAfter.`;
    const streamed = run(message, { blocks: [chart, NOTE] });
    const [start] = ofType(streamed, "block_start");
    expect(lifecycles(streamed).get(start!.id)?.filter((type) => type !== "block_delta")).toEqual(["block_start", "block_end"]);
    expect(ofType(streamed, "block_end")).toEqual([{ type: "block_end", id: start!.id, as: "text" }]);
    expect(ofType(streamed, "assistant_text")).toEqual([{ type: "assistant_text", text: message }]);
    // Completed with nothing streamed first, it never opened: it is text, as a block left open is.
    const completed = complete(message, { blocks: [chart, NOTE] });
    expect(blockEvents(completed)).toEqual([]);
    expect(ofType(completed, "assistant_text")).toEqual([{ type: "assistant_text", text: message }]);
  });

  it("keeps a block kept as text exactly as written, blank lines included, beside a block that is lifted", () => {
    const chart = { ...CHART, overCap: "text" as const };
    const kept = fenced("agent-chart", `${"€".repeat(10)}\n\n\n${"€".repeat(12)}`);
    const message = `${kept}\n\nBetween.\n\n\n${fenced("agent-chart", "small")}\n\n\nAfter.`;
    const events = complete(message, { blocks: [chart] });
    expect(ofType(events, "block").map(({ content }) => content)).toEqual(["small"]);
    // Only the blank lines the lifted block leaves stacked together collapse.
    expect(ofType(events, "assistant_text")).toEqual([{ type: "assistant_text", text: `${kept}\n\nBetween.\n\nAfter.` }]);
  });

  it("keeps a block kept as text at the end of its message whole, its trailing spaces and line breaks included, after a block that is lifted", () => {
    const chart = { ...CHART, overCap: "text" as const };
    const open = `\`\`\`agent-chart\n${"€".repeat(22)}  \n\n`;
    const message = `${fenced("agent-chart", "small")}\n\nBetween.\n${open}`;
    const events = complete(message, { blocks: [chart] });
    expect(ofType(events, "block").map(({ content }) => content)).toEqual(["small"]);
    expect(ofType(events, "assistant_text")).toEqual([{ type: "assistant_text", text: `Between.\n${open}` }]);
  });

  it("completes a message of many blocks in time that grows with the message, not its square", () => {
    const message = Array.from({ length: 8_000 }, (_, at) => `section ${at}\n\n${fenced("agent-chart", "x")}`).join("\n\n");
    const started = performance.now();
    const events = complete(message);
    expect(ofType(events, "block")).toHaveLength(8_000);
    expect(performance.now() - started).toBeLessThan(400);
  });

  it("keeps the indent of a block kept as text that comes first once another is lifted", () => {
    const chart = { ...CHART, overCap: "text" as const };
    const indented = `    \`\`\`agent-chart\n    ${over}\n    \`\`\``;
    const message = `${fenced("agent-chart", "small")}\n${indented}\n\nAfter.`;
    const events = complete(message, { blocks: [chart] });
    expect(ofType(events, "assistant_text")).toEqual([{ type: "assistant_text", text: `${indented}\n\nAfter.` }]);
  });

  it("leaves no text behind a message of lifted blocks only, an indented one among them", () => {
    const message = `${fenced("agent-chart", "x")}\n  ${fenced("agent-note", "y")}`;
    const events = complete(message);
    expect(ofType(events, "block")).toHaveLength(2);
    expect(ofType(events, "assistant_text")).toEqual([]);
  });

  it("still lifts a block of that kind that fits, beside one over the cap that stays text", () => {
    const chart = { ...CHART, overCap: "text" as const };
    const message = `${fenced("agent-chart", over)}\n\nBetween.\n\n${fenced("agent-chart", "small")}`;
    const events = complete(message, { blocks: [chart] });
    expect(ofType(events, "block").map(({ content }) => content)).toEqual(["small"]);
    expect(ofType(events, "assistant_text")).toEqual([{ type: "assistant_text", text: `${fenced("agent-chart", over)}\n\nBetween.` }]);
  });

  it("applies each kind's own cap", () => {
    const body = "n".repeat(500);
    const events = run([fenced("agent-note", body), fenced("agent-chart", body), ""].join("\n"));
    expect(ofType(events, "block").map((ev) => ev.name)).toEqual(["agent-note"]);
    expect(ofType(events, "block_error")).toHaveLength(1);
  });
});

describe("every occurrence's lifecycle", () => {
  const MESSAGES = [
    `Intro\n${fenced("agent-chart", "a")}\nmid\n${fenced("agent-chart", "b")}\nend`,
    `${fenced("agent-chart", "x".repeat(200))}\n${fenced("agent-note", "kept")}`,
    "```agent-note\nleft open",
    "```agent-chart\n\n```\n```agent-note\nfine\n```",
    `\`\`\`agent-question\n{"question":"Q?","options":["a","b"]}\n\`\`\`\n${fenced("agent-note", "after a question")}`,
  ];

  for (const message of MESSAGES) {
    it(`starts once and ends once: ${JSON.stringify(message.slice(0, 40))}`, () => {
      for (const events of [run(message), run(message, undefined, 1), complete(message)]) {
        for (const [id, types] of lifecycles(events)) {
          expect(types[0], id).toBe("block_start");
          const ends = types.filter((type) => type === "block" || type === "block_error" || type === "block_end");
          expect(ends, id).toHaveLength(1);
          expect(types.at(-1), id).toBe(ends[0]);
        }
      }
    });
  }

  it("lifts a registered block that follows a built-in block when the message completes", () => {
    const events = run(MESSAGES[4]!);
    expect(ofType(events, "question")).toHaveLength(1);
    expect(ofType(events, "block").map((ev) => ev.content)).toEqual(["after a question"]);
  });
});

describe("a completed message that differs from what streamed", () => {
  it("ends a streamed block the completed message doesn't hold as text", () => {
    const events: ChatStreamEvent[] = [];
    const bridge = createChatEventBridge((ev) => events.push(ev), { blocks: [CHART, NOTE] });
    bridge.callbacks.onAssistantTextDelta("```agent-chart\na,1\n");
    bridge.callbacks.onAssistantText(`Just prose.\n${fenced("agent-note", "n")}`);
    const [chart, note] = ofType(events, "block_start");
    expect(chart!.name).toBe("agent-chart");
    expect(note!.name).toBe("agent-note");
    expect(lifecycles(events).get(chart!.id)).toEqual(["block_start", "block_delta", "block_end"]);
    expect(lifecycles(events).get(note!.id)).toEqual(["block_start", "block"]);
  });

  it("completes a block the stream cut off as a block when the completed message's body fits", () => {
    const events: ChatStreamEvent[] = [];
    const bridge = createChatEventBridge((ev) => events.push(ev), { blocks: [CHART] });
    bridge.callbacks.onAssistantTextDelta(`\`\`\`agent-chart\n${"x".repeat(100)}\n`);
    bridge.callbacks.onAssistantText(fenced("agent-chart", "small"));
    const [start] = ofType(events, "block_start");
    expect(lifecycles(events)).toEqual(new Map([[start!.id, ["block_start", "block"]]]));
  });
});

describe("each block's body belongs to that block", () => {
  const TINY = { name: "agent-tiny", maxBytes: 4 };

  it("measures a body after a plan as it was written, blank lines included", () => {
    // "a\n\n\nb" is 5 bytes; a reader that collapsed its blank lines would see 4.
    const message = "<proposed_plan>\n# Plan\n</proposed_plan>\n```agent-tiny\na\n\n\nb\n```\n";
    for (const events of [run(message, { blocks: [TINY] }), complete(message, { blocks: [TINY] })]) {
      expect(ofType(events, "plan")).toHaveLength(1);
      const starts = ofType(events, "block_start");
      expect(starts).toHaveLength(1);
      expect(lifecycles(events).get(starts[0]!.id)?.filter((type) => type !== "block_delta")).toEqual([
        "block_start",
        "block_error",
      ]);
    }
  });

  it("keeps the blank lines of a built-in block beside a registered one", () => {
    const message = `${fenced("agent-chart", "x")}\n${fenced("agent-html", "<p>a</p>\n\n\n<p>b</p>")}`;
    expect(ofType(run(message), "html")).toEqual([{ type: "html", content: "<p>a</p>\n\n\n<p>b</p>" }]);
  });

  it("keeps plan tags inside a registered body as that body", () => {
    const body = "<proposed_plan>\n# Not a plan\n</proposed_plan>";
    for (const events of [run(fenced("agent-note", body)), complete(fenced("agent-note", body))]) {
      expect(ofType(events, "plan")).toEqual([]);
      expect(ofType(events, "block").map((ev) => ev.content)).toEqual([body]);
    }
  });

  it("keeps a block example inside an unfinished registered body as text", () => {
    const message = 'Intro\n```agent-note\n```agent-question\n{"question":"Q?","options":["a","b"]}```';
    for (const events of [run(message), complete(message)]) {
      expect(ofType(events, "question")).toEqual([]);
      expect(ofType(events, "assistant_text")).toEqual([{ type: "assistant_text", text: message }]);
    }
    const [start] = ofType(run(message), "block_start");
    expect(ofType(run(message), "block_end")).toEqual([{ type: "block_end", id: start!.id, as: "text" }]);
  });

  it("keeps a registered fence inside a plan that never closes as text, as the stream showed it", () => {
    const message = "Draft:\n<proposed_plan>\n# Draft\n```agent-chart\nx\n```\nmore";
    for (const events of [run(message), complete(message)]) {
      expect(blockEvents(events)).toEqual([]);
      expect(ofType(events, "plan")).toEqual([]);
      expect(ofType(events, "assistant_text")).toEqual([{ type: "assistant_text", text: message }]);
    }
  });

  it("keeps a registered fence inside a plan too large for a card as text", () => {
    const message = `<proposed_plan>\n${"p".repeat(262_200)}\n${fenced("agent-chart", "x")}\n</proposed_plan>\nAfter.`;
    for (const events of [run(message, undefined, 4096), complete(message)]) {
      expect(blockEvents(events)).toEqual([]);
      expect(ofType(events, "plan")).toEqual([]);
      expect(ofType(events, "assistant_text")).toEqual([{ type: "assistant_text", text: message }]);
    }
  });

  it("collapses CRLF blank lines left where a registered block was", () => {
    const message = "Before.\r\n\r\n```agent-chart\r\nx\r\n```\r\n\r\nAfter.";
    expect(ofType(run(message), "assistant_text")).toEqual([{ type: "assistant_text", text: "Before.\r\n\r\nAfter." }]);
  });

  it("still lifts the first block of each built-in kind once, beside registered blocks", () => {
    const question = '```agent-question\n{"question":"Q?","options":["a","b"]}\n```';
    const message = [fenced("agent-chart", "x"), question, "Between.", question, fenced("agent-html", "<p>p</p>")].join("\n");
    const events = run(message);
    expect(ofType(events, "question")).toHaveLength(1);
    expect(ofType(events, "html")).toHaveLength(1);
    expect(ofType(events, "block")).toHaveLength(1);
    expect(ofType(events, "assistant_text")[0]!.text).toBe(`Between.\n${question}`);
  });
});

describe("the built-in agent-html kind", () => {
  const page = fenced("agent-html", "<p>page</p>");

  it("keeps today's html events when builtinHtml is left at its default", () => {
    const events = run(`Page:\n${page}`);
    expect(ofType(events, "html")).toEqual([{ type: "html", content: "<p>page</p>" }]);
    expect(ofType(events, "html_delta").map((ev) => ev.delta).join("")).toBe("<p>page</p>\n");
    expect(blockEvents(events)).toEqual([]);
  });

  it("streams agent-html as a registered block when builtinHtml is off", () => {
    const events = run(`Page:\n${page}`, { builtinHtml: false, blocks: [{ name: "agent-html", maxBytes: 262_144 }] });
    expect(ofType(events, "html")).toEqual([]);
    expect(ofType(events, "html_delta")).toEqual([]);
    expect(ofType(events, "block")).toEqual([
      { type: "block", id: ofType(events, "block_start")[0]!.id, name: "agent-html", content: "<p>page</p>" },
    ]);
  });

  it("leaves agent-html as text when builtinHtml is off and nothing registers it", () => {
    const message = `Page:\n${page}\nDone.`;
    const events = run(message, { builtinHtml: false });
    expect(ofType(events, "html")).toEqual([]);
    expect(prose(events)).toBe(message);
    expect(ofType(events, "assistant_text")).toEqual([{ type: "assistant_text", text: message }]);
  });

  // Registering a kind must not change what a message without it becomes.
  const UNCHANGED = [
    "Just prose.",
    `Page:\n${page}\nafter`,
    `\`\`\`agent-view\n{"id":"root","type":"Text","value":"v"}\n\`\`\`\nouter`,
    `Pick:\n\`\`\`agent-question\n{"question":"Q?","options":["a","b"]}\n\`\`\``,
    "<proposed_plan>\n# T\n```agent-html\n<p>x</p>\n```\n</proposed_plan>\nafter",
    "Run:\n```sh\nbun test\n```\nDone.",
    "```agent-html\n<p>unclosed",
    `    # Overview\n${page}`,
  ];
  for (const message of UNCHANGED) {
    it(`emits the same events with and without registered kinds: ${JSON.stringify(message.slice(0, 30))}`, () => {
      expect(run(message, { blocks: [CHART] })).toEqual(run(message, {}));
      expect(run(message, { blocks: [CHART] }, 1)).toEqual(run(message, {}, 1));
    });
  }
});

describe("registration", () => {
  const make = (options: ChatEventBridgeOptions) => () => createChatEventBridge(() => {}, options);

  it("refuses a kind named like a built-in block", () => {
    expect(make({ blocks: [{ name: "agent-question", maxBytes: 10 }] })).toThrow();
    expect(make({ blocks: [{ name: "agent-view", maxBytes: 10 }] })).toThrow();
    expect(make({ blocks: [{ name: "agent-html", maxBytes: 10 }] })).toThrow();
    expect(make({ builtinHtml: true, blocks: [{ name: "agent-html", maxBytes: 10 }] })).toThrow();
  });

  it("refuses two kinds of one name", () => {
    expect(make({ blocks: [CHART, { ...CHART, maxBytes: 5 }] })).toThrow();
  });

  it("refuses a name a fence cannot carry", () => {
    for (const name of ["", "has space", "back`tick", "line\nbreak"]) {
      expect(make({ blocks: [{ name, maxBytes: 10 }] }), JSON.stringify(name)).toThrow();
    }
  });

  it("refuses a bad registration before announcing the session", () => {
    const events: ChatStreamEvent[] = [];
    const create = () =>
      createChatEventBridge((ev) => events.push(ev), {
        presetSessionId: "s1",
        blocks: [{ name: "agent-question", maxBytes: 10 }],
      });
    expect(create).toThrow();
    expect(events).toEqual([]);
  });

  it("refuses a cap that is not a positive whole number of bytes", () => {
    for (const maxBytes of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(make({ blocks: [{ name: "agent-chart", maxBytes }] }), String(maxBytes)).toThrow();
    }
  });

  it("refuses an overCap that is neither error nor text", () => {
    expect(make({ blocks: [{ name: "agent-chart", maxBytes: 64, overCap: "drop" as never }] })).toThrow();
    expect(make({ blocks: [{ name: "agent-chart", maxBytes: 64, overCap: "text" }] })).not.toThrow();
  });
});
