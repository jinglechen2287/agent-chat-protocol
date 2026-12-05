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
  BackgroundAgentInfo,
  CompactionFailureInfo,
  CompactionInfo,
  CompactionStartInfo,
  McpElicitationResponse,
  McpServerStatusInfo,
  TokenUsage,
  ToolUseInfo,
} from "agent-cli-runner";
import { PROTOCOL_VERSION, type ChatStreamEvent, type ToolTaskMetadata } from "../events";
import { parseQuestionBlock } from "../question";
import { parseProposedPlan } from "../plan";
import {
  parseControlsBlock,
  validateControls,
  type ControlsSpec,
} from "../controls";
import { parseViewBlock, validateViewComponent } from "../view";
import { parseHtmlBlock } from "../html";
import { BLOCK_KINDS } from "../block";
import { definedProps, parseJson } from "../guards";
import { toolCallDetails } from "./tool-details";
import { createTaskCallTracker } from "./task-tracking";
import { createTextDeltaStream } from "./text-stream";
import {
  blockTable,
  liftRegisteredBlocks,
  type BlockTable,
  type LiftedBlock,
  type RegisteredBlockKind,
} from "./registered-blocks";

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
}

export interface ChatEventBridge {
  /** Wire these into the runner's run options. */
  callbacks: Required<AgentCallbacks>;
  /** Call with the runner's result to emit the terminal `done` event. */
  finish(result: { exitCode: number }): void;
  /** Call with the runner's rejection to emit the terminal event: AbortError
   * → `aborted` (user), TimeoutError → `aborted` (timeout), else `error`. */
  fail(err: unknown): void;
}

/**
 * The events one completed assistant message becomes. The agent may end a
 * message with structured plan, question, controls, view, or html blocks.
 * Controls are a complete UI response, so when one is valid all surrounding
 * prose is suppressed and only the panel is emitted. Views and html pages are
 * content like prose: their surrounding text stays. The plan block is lifted
 * first: its body is markdown that may contain any of the fenced blocks, and
 * those belong to the plan, not the turn.
 */
function assistantMessageEvents(
  text: string,
  controlsValidator: (value: unknown) => ControlsSpec | null,
  table: BlockTable,
  settleBlocks: (blocks: LiftedBlock[]) => ChatStreamEvent[],
): ChatStreamEvent[] {
  const parsedPlan = parseProposedPlan(text);
  // Registered blocks come out before the built-in ones are looked for, so a built-in fence inside a registered block's body stays in that body.
  const registered = liftRegisteredBlocks(parsedPlan.text, table);
  const parsedQuestion = parseQuestionBlock(registered.text);
  const parsedControls = parseControlsBlock(parsedQuestion.text, controlsValidator);
  const parsedView = parseViewBlock(parsedControls.text);
  const parsedHtml = table.builtin.has(BLOCK_KINDS.html.name)
    ? parseHtmlBlock(parsedView.text)
    : { text: parsedView.text, html: null };
  const events: ChatStreamEvent[] = [];
  if (!parsedControls.controls && parsedHtml.text) {
    events.push({ type: "assistant_text", text: parsedHtml.text });
  }
  if (parsedPlan.plan) events.push({ type: "plan", ...parsedPlan.plan });
  if (parsedView.view) events.push({ type: "view", spec: parsedView.view });
  if (parsedHtml.html) events.push({ type: "html", content: parsedHtml.html });
  events.push(...settleBlocks(registered.blocks));
  if (parsedQuestion.question) events.push({ type: "question", ...parsedQuestion.question });
  if (parsedControls.controls) events.push({ type: "controls", spec: parsedControls.controls });
  return events;
}

export function createChatEventBridge(
  emit: (ev: ChatStreamEvent) => void,
  options: ChatEventBridgeOptions = {},
): ChatEventBridge {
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
  const table = blockTable(options.blocks, options.builtinHtml ?? true);

  // Fragments carry the index of the message they will become, so a client can
  // keep per-message scratch buffers and discard each one when its completed
  // `assistant_text` lands.
  const textStream = createTextDeltaStream(table);
  let messageIndex = 0;

  // Registered blocks. Each occurrence gets an id unique within the turn; the ones the stream opened in the message being written wait here for the completed message to say how they end. `ended` once one has had its last event, which the stream gives a block that passes its cap.
  let blockCount = 0;
  const nextBlockId = (): string => {
    blockCount += 1;
    return `block-${blockCount}`;
  };
  let streamedBlocks: { id: string; name: string; ended: boolean }[] = [];

  /** The events that end the message's registered blocks. The completed message's blocks match the streamed ones in order while their names agree; a block the stream already cut off for its size needs nothing more. A block the stream never opened gets a `block_start` before its `block` or `block_error`, and nothing when it stays text. A streamed block the completed message doesn't hold ends as text. */
  const settleBlocks = (lifted: LiftedBlock[]): ChatStreamEvent[] => {
    const events: ChatStreamEvent[] = [];
    let next = 0;
    for (const { name, outcome } of lifted) {
      const streamed = streamedBlocks[next]?.name === name ? streamedBlocks[next] : undefined;
      next = streamed ? next + 1 : streamedBlocks.length;
      if (streamed?.ended && outcome.type === "too_large") continue;
      let id = streamed && !streamed.ended ? streamed.id : undefined;
      if (streamed) streamed.ended = true;
      if (id === undefined) {
        if (outcome.type === "text") continue;
        id = nextBlockId();
        events.push({ type: "block_start", id, name, index: messageIndex });
      }
      if (outcome.type === "block") events.push({ type: "block", id, name, content: outcome.content });
      else if (outcome.type === "too_large") events.push({ type: "block_error", id, reason: "too_large" });
      else events.push({ type: "block_end", id, as: "text" });
    }
    for (const streamed of streamedBlocks) {
      if (!streamed.ended) events.push({ type: "block_end", id: streamed.id, as: "text" });
    }
    return events;
  };

  const onAssistantTextDelta = (chunk: string): void => {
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
        const block = { id: nextBlockId(), name: part.name, ended: false };
        streamedBlocks.push(block);
        emit({ type: "block_start", id: block.id, name: block.name, index: messageIndex });
        continue;
      }
      // Lines and cut-offs belong to the block the stream opened last.
      const block = streamedBlocks.at(-1);
      if (!block) continue;
      if (part.type === "lines") {
        emit({ type: "block_delta", id: block.id, delta: part.text });
      } else {
        block.ended = true;
        emit({ type: "block_error", id: block.id, reason: "too_large" });
      }
    }
  };

  const onAssistantText = (text: string): void => {
    for (const ev of assistantMessageEvents(text, controlsValidator, table, settleBlocks)) emit(ev);
    // This message is now transcript content; fragments start over for the
    // next one, whether or not this one produced an `assistant_text`.
    streamedBlocks = [];
    textStream.reset();
    messageIndex += 1;
  };

  const tasks = createTaskCallTracker((info: ToolUseInfo, task: ToolTaskMetadata | undefined) => {
    const details = toolCallDetails(info);
    emit({
      type: "tool_use",
      name: info.name,
      ...definedProps({
        summary: info.summary,
        details: details.length > 0 ? details : undefined,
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
      onToolUse: live(tasks.toolUse),
      onToolResult: live(tasks.toolResult),
      onBackgroundAgentUpdate: live((agent: BackgroundAgentInfo) => {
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
      tasks.flush();
      emitTerminal({ type: "done", exitCode: result.exitCode });
    },
    fail(err: unknown): void {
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
