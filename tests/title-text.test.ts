import { describe, expect, it } from "vitest";
import {
  CHAT_TITLE_MAX_LENGTH,
  CHAT_TITLE_RECENT_MESSAGE_LIMIT,
  fallbackChatTitle,
  normalizeChatTitle,
  toChatTitleMessages,
  truncateChatTitle,
} from "../src/server";

describe("normalizeChatTitle", () => {
  it("normalizes model decoration and enforces the title limit", () => {
    expect(normalizeChatTitle('```\nTitle: "Fix   OAuth callback."\n```')).toBe(
      "Fix OAuth callback",
    );
    expect(normalizeChatTitle("```javascript\r\nFix parser\r\n```")).toBe("Fix parser");
    expect(normalizeChatTitle("a".repeat(100))).toBe(`${"a".repeat(59)}…`);
    expect(normalizeChatTitle("   ")).toBeUndefined();
    expect(fallbackChatTitle("", [])).toBe("New thread");
  });
});

describe("truncateChatTitle", () => {
  it("leaves a title within the bound untouched", () => {
    expect(truncateChatTitle("Fix login redirect")).toBe("Fix login redirect");
    expect(truncateChatTitle("x".repeat(CHAT_TITLE_MAX_LENGTH))).toHaveLength(
      CHAT_TITLE_MAX_LENGTH,
    );
  });

  it("truncates an overlong title with an ellipsis", () => {
    const title = truncateChatTitle("x".repeat(CHAT_TITLE_MAX_LENGTH + 20));
    expect(title).toHaveLength(CHAT_TITLE_MAX_LENGTH);
    expect(title.endsWith("…")).toBe(true);
  });

  // Half an emoji renders as a replacement glyph wherever the title is shown.
  it("never cuts a surrogate pair in half at the limit", () => {
    const title = truncateChatTitle(`${"x".repeat(CHAT_TITLE_MAX_LENGTH - 2)}🚀 tail`);
    expect(title).toBe(`${"x".repeat(CHAT_TITLE_MAX_LENGTH - 2)}…`);
    expect(title).not.toMatch(/[\uD800-\uDFFF]/);
  });

  it("keeps a whole surrogate pair that fits", () => {
    const title = truncateChatTitle(`${"x".repeat(CHAT_TITLE_MAX_LENGTH - 3)}🚀 tail`);
    expect(title).toBe(`${"x".repeat(CHAT_TITLE_MAX_LENGTH - 3)}🚀…`);
    // A lead with no trail, or a trail with no lead — the pair itself is fine.
    expect(title).not.toMatch(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
    );
  });
});

describe("normalizeChatTitle surrogate safety", () => {
  it("does not leave a lone surrogate when it truncates", () => {
    const title = normalizeChatTitle(`${"x".repeat(CHAT_TITLE_MAX_LENGTH - 2)}🚀 tail`);
    expect(title).not.toMatch(/[\uD800-\uDFFF]/);
  });
});

describe("toChatTitleMessages", () => {
  it("folds every non-user role into assistant context", () => {
    expect(
      toChatTitleMessages([
        { role: "user", text: "round the button" },
        { role: "assistant", text: "done" },
        { role: "question", text: "which button?" },
        { role: "plan", text: "# Round it" },
      ]),
    ).toEqual([
      { role: "user", text: "round the button" },
      { role: "assistant", text: "done" },
      { role: "assistant", text: "which button?" },
      { role: "assistant", text: "# Round it" },
    ]);
  });

  it("keeps the most recent messages, oldest first", () => {
    const messages = Array.from({ length: 20 }, (_, index) => ({
      role: "user",
      text: `m${index}`,
    }));
    const recent = toChatTitleMessages(messages, 3);
    expect(recent.map(({ text }) => text)).toEqual(["m17", "m18", "m19"]);
  });

  it("defaults to a bounded window", () => {
    const messages = Array.from({ length: 40 }, (_, index) => ({
      role: "user",
      text: `m${index}`,
    }));
    expect(toChatTitleMessages(messages)).toHaveLength(
      CHAT_TITLE_RECENT_MESSAGE_LIMIT,
    );
  });

  // Declined rows must not count against the window: a busy agent turn can
  // end with dozens of tool rows, and the walk has to reach past all of them
  // to the conversation underneath.
  it("walks past an arbitrarily long run of rows the picker declines", () => {
    const messages = [
      { kind: "user", body: "round the button" },
      ...Array.from({ length: 100 }, () => ({ kind: "tool", body: "Read" })),
      { kind: "assistant", body: "Rounded it" },
    ];
    expect(
      toChatTitleMessages(messages, 4, (message) =>
        message.kind === "tool" ? null : { role: message.kind, text: message.body },
      ),
    ).toEqual([
      { role: "user", text: "round the button" },
      { role: "assistant", text: "Rounded it" },
    ]);
  });

  // A blank message carries no topic signal and would only burn budget.
  it("skips messages with no usable text", () => {
    expect(
      toChatTitleMessages([
        { role: "user", text: "   " },
        { role: "assistant", text: "" },
        { role: "user", text: "round the button" },
      ]),
    ).toEqual([{ role: "user", text: "round the button" }]);
  });

  it("counts only kept messages against the limit", () => {
    expect(
      toChatTitleMessages(
        [
          { role: "user", text: "first" },
          { role: "assistant", text: "  " },
          { role: "user", text: "second" },
        ],
        2,
      ),
    ).toEqual([
      { role: "user", text: "first" },
      { role: "user", text: "second" },
    ]);
  });

  it("returns nothing for an empty transcript", () => {
    expect(toChatTitleMessages([])).toEqual([]);
  });
});

// The title text rules are client-safe on purpose: a browser client derives
// the offline title it shows before the generator answers, and must land on
// the same width as the generated one.
describe("client-safe title text rules", () => {
  it("exports the same helpers from the package root", async () => {
    const root = await import("../src/index");
    expect(root.truncateChatTitle("x".repeat(80))).toBe(
      truncateChatTitle("x".repeat(80)),
    );
    expect(root.CHAT_TITLE_MAX_LENGTH).toBe(CHAT_TITLE_MAX_LENGTH);
    expect(root.toChatTitleMessages([{ role: "user", text: "hi" }])).toEqual([
      { role: "user", text: "hi" },
    ]);
    expect(root.fallbackChatTitle("round the button")).toBe("round the button");
  });
});
