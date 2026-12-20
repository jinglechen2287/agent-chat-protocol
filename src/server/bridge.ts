/**
 * The runner→events bridge: adapts agent-cli-runner callbacks into the typed {@link ChatStreamEvent} stream, lifting the generative-UI blocks (plan, question, controls, view, html, and the kinds the host registers) out of each message on the way through.
 *
 * Usage:
 *
 *   const bridge = createChatEventBridge((ev) => store.push(task, ev), {
 *     presetSessionId: newSessionId,   // first turn only, when pre-minted
 *   });
 *   try {
 *     const result = await runClaude({ ...options, ...bridge.callbacks });
 *     bridge.finish(result);
 *   } catch (err) {
 *     bridge.fail(err);
 *   }
 */

import type {
  AgentCallbacks,
  CompactionFailureInfo,
  CompactionInfo,
  CompactionStartInfo,
  McpElicitationResponse,
  McpServerStatusInfo,
  TokenUsage,
  ToolUseInfo,
} from "agent-cli-runner";
import { PROTOCOL_VERSION, type BackgroundAgent, type ChatStreamEvent, type ToolCallDetail, type ToolTaskMetadata } from "../events";
import { validateControls, type ControlsSpec } from "../controls";
import { validateViewComponent } from "../view";
import { definedProps, parseJson } from "../guards";
import { toolCallDetails } from "./tool-details";
import { createTaskCallTracker } from "./task-tracking";
import { createTextDeltaStream } from "./text-stream";
import { blockTable, type RegisteredBlockKind } from "./registered-blocks";
import { readMessage, type LiftedBlock, type MessageParts } from "./message-reader";

export interface ChatEventBridgeOptions {
  /**
   * A session id the caller minted before spawning (so the client learns it
   * even if the CLI dies before reporting one). The bridge announces it
   * immediately; if the runner later reports a different id, that one is
   * announced too and supersedes it.
   */
  presetSessionId?: string;
  /**
   * The session id of a resumed turn — the client already holds it, so the
   * contract says `session_started` is not re-emitted. The bridge treats it
   * as already announced; a *different* runner-reported id is still announced
   * (the client must learn a changed id or its next resume would fail).
   */
  knownSessionId?: string;
  /**
   * Overrides controls-block validation (default: the core widgets-only
   * validator). Apps that extend the spec (e.g. carve's CSS style bindings)
   * pass their validator; when it rejects a block, the block stays in the
   * assistant text as prose, exactly like a malformed block.
   */
  controlsValidator?: (value: unknown) => ControlsSpec | null;
  /** Block kinds the host adds beside the built-in ones, each a fence name and a byte cap. Every occurrence streams as `block_start` and `block_delta` under its own id and ends as `block`, `block_error` or `block_end`. A fence no kind names stays assistant text. Throws on a name a built-in kind has, a name given twice, a name no fence can carry, or a cap that isn't a positive whole number of bytes. */
  blocks?: readonly RegisteredBlockKind[];
  /** Whether ```` ```agent-html ```` is the built-in page block, emitted as `html` and `html_delta`. Default true. With false, agent-html is a fence like any other: register it in `blocks` to stream it as a block, or leave it out to keep it as text. */
  builtinHtml?: boolean;
  /** Optional host formatter for tool calls (such as domain MCP or API tools). Return `undefined` (or omit `summary`/`details`) to fall back to the built-in coding-CLI projection; return `details: []` to suppress details. Exceptions are caught and fall back to the built-in projection. */
  formatToolUse?: ToolUseFormatter;
  /** The clock reasoning steps are timed by, in ms since the epoch. Default `Date.now`. */
  now?: () => number;
}

/** Optional per-call formatter for `tool_use` and `tool_update` events. Return `undefined` (or omit a field) to fall back to the built-in projection; return `details: []` to suppress details. */
export type ToolUseFormatter = (info: ToolUseInfo) => { summary?: string; details?: ToolCallDetail[] } | undefined;

/** A reasoning phase under way. */
interface ThinkingPhase {
  text: string;
  /** The start it is announced by, unlike any other phase's of the turn. */
  startedAt: number;
  /** What the clock read as it opened, which its duration counts from. */
  openedAt: number;
}

export interface ChatEventBridge {
  /** Wire these into the runner's run options. */
  callbacks: Omit<Required<AgentCallbacks>, "onBackgroundAgentUpdate"> & {
    onBackgroundAgentUpdate: (agent: BackgroundAgent) => void;
  };
  /** Call with the runner's result to emit the terminal `done` event. */
  finish(result: { exitCode: number }): void;
  /** Call with the runner's rejection to emit the terminal event: AbortError
   * → `aborted` (user), TimeoutError → `aborted` (timeout), else `error`. */
  fail(err: unknown): void;
}

/** The events one completed assistant message becomes, from the parts the reader found in it. Controls are a complete UI response, so when one is valid all surrounding prose is suppressed and only the panel is emitted. Views, html pages and registered blocks are content like prose: their surrounding text stays. */
function assistantMessageEvents(
  parts: MessageParts,
  settleBlocks: (blocks: LiftedBlock[]) => ChatStreamEvent[],
): ChatStreamEvent[] {
  const events: ChatStreamEvent[] = [];
  if (!parts.controls && parts.text) events.push({ type: "assistant_text", text: parts.text });
  if (parts.plan) events.push({ type: "plan", ...parts.plan });
  if (parts.view) events.push({ type: "view", spec: parts.view });
  if (parts.html) events.push({ type: "html", content: parts.html });
  events.push(...settleBlocks(parts.blocks));
  if (parts.question) events.push({ type: "question", ...parts.question });
  if (parts.controls) events.push({ type: "controls", spec: parts.controls });
  return events;
}

export function createChatEventBridge(
  emit: (ev: ChatStreamEvent) => void,
  options: ChatEventBridgeOptions = {},
): ChatEventBridge {
  // Checked before anything is emitted, so a bad registration announces nothing.
  const table = blockTable(options.blocks, options.builtinHtml ?? true);
  let announcedSessionId = options.knownSessionId;
  let terminal = false;

  /** Drops calls once the turn has ended: late runner callbacks must not
   * follow the terminal event. */
  const live = <A extends unknown[]>(fn: (...args: A) => void) =>
    (...args: A): void => {
      if (!terminal) fn(...args);
    };

  const announceSession = (sessionId: string): void => {
    if (sessionId === announcedSessionId) return;
    announcedSessionId = sessionId;
    emit({
      type: "session_started",
      sessionId,
      protocolVersion: PROTOCOL_VERSION,
    });
  };

  // The contract promises exactly one terminal event per turn: enforce it
  // here so a finish/fail race (or a double call) can't corrupt the stream.
  const emitTerminal = (ev: ChatStreamEvent): void => {
    if (terminal) return;
    terminal = true;
    emit(ev);
  };

  if (options.presetSessionId) announceSession(options.presetSessionId);

  const controlsValidator = options.controlsValidator ?? validateControls;

  // Fragments carry the index of the message they will become, so a client can
  // keep per-message scratch buffers and discard each one when its completed
  // `assistant_text` lands.
  const textStream = createTextDeltaStream(table);
  let messageIndex = 0;
  const now = options.now ?? Date.now;
  /** The reasoning phase under way. */
  let thinking: ThinkingPhase | undefined;
  let lastThinkingStart = -Infinity;

  /** Opens a reasoning phase, unless one is open. Each start is later than the last, so `startedAt` names one phase of the turn. */
  const openThinking = (): ThinkingPhase => {
    if (thinking) return thinking;
    const openedAt = now();
    lastThinkingStart = Math.max(openedAt, lastThinkingStart + 1);
    thinking = { text: "", startedAt: lastThinkingStart, openedAt };
    emit({ type: "thinking_started", index: messageIndex, startedAt: thinking.startedAt });
    return thinking;
  };

  /** Closes the reasoning phase under way into a durable `thinking` event: when the runner says it ended, else before prose, tool calls, compaction, or the terminal event. */
  const flushThinking = (): void => {
    if (terminal || !thinking) return;
    const { text, startedAt, openedAt } = thinking;
    thinking = undefined;
    emit({ type: "thinking", text, startedAt, durationMs: Math.max(0, now() - openedAt) });
  };

  // Registered blocks. Each occurrence gets an id unique within the turn; the ones the stream opened in the message being written wait here for the completed message to say how they end.
  let blockCount = 0;
  const nextBlockId = (): string => {
    blockCount += 1;
    return `block-${blockCount}`;
  };
  let streamedBlocks: { id: string; name: string }[] = [];

  /** The events that end the message's registered blocks, all at once when the message completes. The completed message's blocks match the streamed ones in order while their names agree, and each match ends under its streamed id. A block the stream never opened gets a `block_start` before its `block` or `block_error`, and nothing when it stays text. A streamed block the completed message doesn't hold ends as text. */
  const settleBlocks = (lifted: LiftedBlock[]): ChatStreamEvent[] => {
    const events: ChatStreamEvent[] = [];
    let matched = 0;
    let matching = true;
    for (const { name, outcome } of lifted) {
      const candidate = matching ? streamedBlocks[matched] : undefined;
      const streamed = candidate?.name === name ? candidate : undefined;
      // After the first block that doesn't match, nothing does.
      if (streamed) matched += 1;
      else matching = false;
      let id = streamed?.id;
      if (id === undefined) {
        if (outcome.type === "text") continue;
        id = nextBlockId();
        events.push({ type: "block_start", id, name, index: messageIndex });
      }
      if (outcome.type === "block") events.push({ type: "block", id, name, content: outcome.content });
      else if (outcome.type === "too_large") events.push({ type: "block_error", id, reason: "too_large" });
      else events.push({ type: "block_end", id, as: "text" });
    }
    for (const streamed of streamedBlocks.slice(matched)) {
      events.push({ type: "block_end", id: streamed.id, as: "text" });
    }
    return events;
  };

  const onAssistantTextDelta = (chunk: string): void => {
    // The reply has begun, whether or not this piece of it can be shown yet.
    if (chunk) flushThinking();
    const { text, viewLines, htmlLines, blocks } = textStream.push(chunk);
    if (text) emit({ type: "assistant_text_delta", index: messageIndex, delta: text });
    if (htmlLines.length > 0) {
      emit({ type: "html_delta", index: messageIndex, delta: htmlLines.join("") });
    }
    for (const line of viewLines) {
      // Per-line validation only: graph rules run on the completed view,
      // which supersedes these fragments. A bad line is dropped, matching
      // parseViewBlock's skip-and-survive behavior.
      const parsed = parseJson(line);
      const component = parsed.ok ? validateViewComponent(parsed.value) : null;
      if (component) emit({ type: "view_line", index: messageIndex, component });
    }
    for (const part of blocks) {
      if (part.type === "open") {
        const block = { id: nextBlockId(), name: part.name };
        streamedBlocks.push(block);
        emit({ type: "block_start", id: block.id, name: block.name, index: messageIndex });
        continue;
      }
      // Lines belong to the block the stream opened last.
      const block = streamedBlocks.at(-1);
      if (block) emit({ type: "block_delta", id: block.id, delta: part.text });
    }
  };

  const onThinkingDelta = (chunk: string): void => {
    if (!chunk) return;
    openThinking().text += chunk;
    emit({ type: "thinking_delta", index: messageIndex, delta: chunk });
  };

  const onAssistantText = (text: string): void => {
    flushThinking();
    for (const ev of assistantMessageEvents(readMessage(text, table, controlsValidator), settleBlocks)) emit(ev);
    // This message is now transcript content; fragments start over for the
    // next one, whether or not this one produced an `assistant_text`.
    streamedBlocks = [];
    textStream.reset();
    messageIndex += 1;
  };

  const projectedTool = (info: ToolUseInfo) => {
    let custom: ReturnType<ToolUseFormatter>;
    if (options.formatToolUse) {
      try {
        custom = options.formatToolUse(info);
      } catch {
        custom = undefined;
      }
    }
    const summary = custom?.summary ?? info.summary;
    const details = Array.isArray(custom?.details) ? custom.details : toolCallDetails(info);
    return {
      name: info.name,
      ...definedProps({ summary, details: details.length ? details : undefined, nestedToolNames: info.nestedToolNames }),
    };
  };

  const tasks = createTaskCallTracker((info: ToolUseInfo, task: ToolTaskMetadata | undefined) => {
    emit({
      type: "tool_use",
      ...projectedTool(info),
      ...definedProps({
        traceId: info.traceId,
        task,
        plan: info.planItems && info.planItems.length > 0 ? info.planItems : undefined,
      }),
    });
  });

  // Compaction attempts. The runner reports a start and an end with no id, so the bridge numbers them; an end without a start still gets its own id.
  let compactionCount = 0;
  let openCompactionId: string | undefined;
  /** The last size reported, which a start carries as the context before compacting. */
  let lastUsage: TokenUsage | undefined;
  const nextCompactionId = (): string => {
    compactionCount += 1;
    return `compaction-${compactionCount}`;
  };
  const closeCompaction = (): string => {
    const id = openCompactionId ?? nextCompactionId();
    openCompactionId = undefined;
    return id;
  };

  const onCompactionStart = (info: CompactionStartInfo): void => {
    // A start repeated while the attempt is open is the same attempt: a second id would leave the first open for the rest of the turn.
    if (openCompactionId !== undefined) return;
    flushThinking();
    openCompactionId = nextCompactionId();
    emit({
      type: "compaction",
      id: openCompactionId,
      phase: "started",
      trigger: info.trigger,
      ...definedProps({ contextTokens: lastUsage?.contextTokens, contextWindow: lastUsage?.contextWindow }),
    });
  };

  const onCompaction = (info: CompactionInfo): void => {
    // The size measured so far describes the history just replaced.
    lastUsage = undefined;
    emit({ type: "compaction", id: closeCompaction(), phase: "finished", trigger: info.trigger });
  };

  const onCompactionFailed = (info: CompactionFailureInfo): void => {
    emit({
      type: "compaction",
      id: closeCompaction(),
      phase: "failed",
      trigger: info.trigger,
      ...definedProps({ error: info.error }),
    });
  };

  const onUsage = (usage: TokenUsage): void => {
    lastUsage = usage;
    emit({
      type: "context_usage",
      contextTokens: usage.contextTokens,
      ...definedProps({ contextWindow: usage.contextWindow, model: usage.model }),
    });
  };

  // Answering needs a client and a way back, which only the host has: it
  // overrides this. Until then, the behaviour the CLIs have with no handler.
  const onMcpElicitation = async (): Promise<McpElicitationResponse> => ({ action: "decline" });

  return {
    callbacks: {
      onSessionId: live(announceSession),
      onAssistantText: live(onAssistantText),
      onAssistantTextDelta: live(onAssistantTextDelta),
      onThinkingDelta: live(onThinkingDelta),
      onThinkingStart: live(() => void openThinking()),
      onThinkingEnd: live(flushThinking),
      onToolUse: live((info: ToolUseInfo) => {
        flushThinking();
        tasks.toolUse(info);
      }),
      onToolResult: live((result) => {
        tasks.toolResult(result);
        const use = result.refinedUse;
        if (use?.traceId !== undefined) emit({ type: "tool_update", traceId: use.traceId, ...projectedTool(use) });
      }),
      onBackgroundAgentUpdate: live((agent: BackgroundAgent) => {
        emit({ type: "background_agent_updated", agent });
      }),
      onStderr: live((chunk: string) => emit({ type: "stderr", chunk })),
      onUsage: live(onUsage),
      onCompactionStart: live(onCompactionStart),
      onCompaction: live(onCompaction),
      onCompactionFailed: live(onCompactionFailed),
      onMcpStatus: live((servers: McpServerStatusInfo[]) => emit({ type: "mcp_status", servers })),
      onMcpElicitation,
    },
    finish(result: { exitCode: number }): void {
      if (terminal) return;
      flushThinking();
      tasks.flush();
      emitTerminal({ type: "done", exitCode: result.exitCode });
    },
    fail(err: unknown): void {
      if (terminal) return;
      flushThinking();
      tasks.flush();
      const name = (err as { name?: string } | null)?.name;
      if (name === "AbortError") {
        emitTerminal({ type: "aborted", reason: "user" });
      } else if (name === "TimeoutError") {
        emitTerminal({ type: "aborted", reason: "timeout" });
      } else {
        emitTerminal({
          type: "error",
          message: err instanceof Error ? err.message : String(err),
        });
      }
    },
  };
}
