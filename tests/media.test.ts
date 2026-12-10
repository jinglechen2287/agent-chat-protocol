import { describe, expect, it } from "vitest";
import {
  PROTOCOL_VERSION,
  encodeChatEvent,
  isTerminalEvent,
  mapSseToChatEvent,
  parseSseBuffer,
  type ChatStreamEvent,
  type MediaAttachment,
} from "../src/index";
import { createTaskStore } from "../src/server/index";

describe("media event", () => {
  const sample: MediaAttachment = {
    id: "att-1",
    name: "chart.png",
    mimeType: "image/png",
    size: 4096,
    alt: "Weekly HRV chart",
    width: 800,
    height: 600,
  };

  it("round-trips through SSE encoding and decoding with optional fields", () => {
    const ev: ChatStreamEvent = {
      type: "media",
      attachments: [sample],
      caption: "HRV over the past 7 days",
    };
    expect(isTerminalEvent(ev)).toBe(false);
    expect(PROTOCOL_VERSION).toBe(19);
    const frames = parseSseBuffer(encodeChatEvent(ev)).events;
    expect(frames).toHaveLength(1);
    expect(mapSseToChatEvent(frames[0]!)).toEqual(ev);
  });

  it("round-trips minimal media attachments without alt, dimensions, or caption", () => {
    const ev: ChatStreamEvent = {
      type: "media",
      attachments: [{ id: "att-2", name: "photo.jpg", mimeType: "image/jpeg", size: 1024 }],
    };
    const frames = parseSseBuffer(encodeChatEvent(ev)).events;
    expect(mapSseToChatEvent(frames[0]!)).toEqual(ev);
  });

  it("rejects empty attachments or malformed media fields", () => {
    expect(mapSseToChatEvent({ event: "media", data: { attachments: [] } })).toBeNull();
    expect(mapSseToChatEvent({ event: "media", data: { attachments: "nope" } })).toBeNull();
    expect(
      mapSseToChatEvent({
        event: "media",
        data: { attachments: [{ ...sample, width: 0 }] },
      }),
    ).toBeNull();
    expect(
      mapSseToChatEvent({
        event: "media",
        data: { attachments: [{ ...sample, height: -5 }] },
      }),
    ).toBeNull();
    expect(
      mapSseToChatEvent({
        event: "media",
        data: { attachments: [{ ...sample, width: 12.5 }] },
      }),
    ).toBeNull();
    expect(
      mapSseToChatEvent({
        event: "media",
        data: { attachments: [{ ...sample, alt: 123 }] },
      }),
    ).toBeNull();
    expect(
      mapSseToChatEvent({
        event: "media",
        data: { attachments: [sample], caption: 42 },
      }),
    ).toBeNull();
  });

  it("buffers media in TaskStore and replays it ahead of unfinished text deltas without clearing open fragments", () => {
    const store = createTaskStore();
    const task = store.create("t-media");
    store.push(task, { type: "assistant_text_delta", index: 0, delta: "Here is " });
    const mediaEv: ChatStreamEvent = { type: "media", attachments: [sample] };
    store.push(task, mediaEv);
    expect(store.replay(task)).toEqual([
      mediaEv,
      { type: "assistant_text_delta", index: 0, delta: "Here is " },
    ]);
  });
});
