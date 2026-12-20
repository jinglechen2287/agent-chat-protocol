import { J as ChatTitleMessage, K as CHAT_TITLE_MAX_LENGTH, N as ControlsSpec, Q as truncateChatTitle, S as threadTitleEvent, X as normalizeChatTitle, Y as fallbackChatTitle, Z as toChatTitleMessages, _ as ThreadTitleEvent, b as ToolTaskMetadata, c as ChatStreamEvent, q as CHAT_TITLE_RECENT_MESSAGE_LIMIT, r as BackgroundAgent, v as ToolCallDetail } from "../events-BSioNga2.js";
import { AgentCallbacks, ToolUseInfo } from "agent-cli-runner";
//#region src/server/registered-blocks.d.ts
/** One block kind a host registers. */
interface RegisteredBlockKind {
  /** The fence's info string: ```` ```agent-chart ````. */
  name: string;
  /** The most UTF-8 bytes the block's body may hold. Its lines stop streaming at the cap; how the block then ends is `overCap`'s. */
  maxBytes: number;
  /** How a block that passed `maxBytes` ends when its message completes: `error` (the default) cuts it out of the message's text and ends it as `block_error`; `text` leaves it in the text, as a block still open at the end of its message is left, and ends it as `block_end { as: "text" }`. */
  overCap?: "error" | "text";
}
//#endregion
//#region src/server/bridge.d.ts
interface ChatEventBridgeOptions {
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
type ToolUseFormatter = (info: ToolUseInfo) => {
  summary?: string;
  details?: ToolCallDetail[];
} | undefined;
interface ChatEventBridge {
  /** Wire these into the runner's run options. */
  callbacks: Omit<Required<AgentCallbacks>, "onBackgroundAgentUpdate"> & {
    onBackgroundAgentUpdate: (agent: BackgroundAgent) => void;
  };
  /** Call with the runner's result to emit the terminal `done` event. */
  finish(result: {
    exitCode: number;
  }): void;
  /** Call with the runner's rejection to emit the terminal event: AbortError
   * → `aborted` (user), TimeoutError → `aborted` (timeout), else `error`. */
  fail(err: unknown): void;
}
declare function createChatEventBridge(emit: (ev: ChatStreamEvent) => void, options?: ChatEventBridgeOptions): ChatEventBridge;
//#endregion
//#region src/server/task-store.d.ts
interface TurnTask {
  readonly id: string;
  /** Every buffered event so far, in order: the replay buffer. Fragments
   * never enter it (see {@link TaskStore.push}). Read it; don't mutate it. */
  readonly events: ChatStreamEvent[];
  readonly done: boolean;
  /** Abort this to cancel the underlying run (wire it into the runner). */
  readonly abort: AbortController;
}
interface TaskStoreOptions {
  /** How long a completed task stays reattachable. Default 5 minutes. */
  completeTtlMs?: number;
}
interface CompleteOptions {
  /** Overrides the store-level TTL for this task. */
  ttlMs?: number;
}
type Listener = (ev: ChatStreamEvent) => void;
interface TaskStore {
  get(id: string): TurnTask | undefined;
  /** Returns the existing task when the id is already registered. */
  create(id: string): TurnTask;
  /** Notifies current subscribers of the event and keeps it for replay. A fragment (`assistant_text_delta`, `thinking_delta`, `view_line`, `html_delta`, `block_delta`) is accumulated outside the replay buffer, per message index and, for a block, per block id: a fragment per token would make every reattach replay thousands of frames to rebuild content the completed message supersedes. Every other event is appended to `task.events`. A completed message drops its fragments. A reasoning phase's `thinking_delta` text is dropped by `thinking`, the next `thinking_started` and the terminal event alone, so only the current phase replays, and all of it. `block`, `block_error` and `block_end` arrive when their message completes, so each drops that message's fragments and its own block's. The turn's terminal event drops every fragment still held. */
  push(task: TurnTask, ev: ChatStreamEvent): void;
  /** Everything a (re)attaching client needs, in order: `task.events`, then for each in-flight message, by index: one `assistant_text_delta` holding its text so far, its `view_line` events in arrival order, one `html_delta` holding its html so far, and one `block_delta` per open block holding its body so far (in the order the blocks started). Last comes one `thinking_delta` holding the text of the reasoning phase under way. Empty parts are left out. A client that applies these lands where a continuously connected one already is. */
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
declare function createTaskStore(options?: TaskStoreOptions): TaskStore;
//#endregion
//#region src/server/tool-details.d.ts
/** Extracts the stable task identity that clients use to correlate task calls. */
declare function toolTaskMetadata(info: ToolUseInfo): ToolTaskMetadata | undefined;
/**
 * Reduces provider-specific raw tool input to the useful values the transcript
 * should retain.
 */
declare function toolCallDetails(info: ToolUseInfo): ToolCallDetail[];
//#endregion
//#region src/server/thread-title.d.ts
/** The model each provider's title runs use. */
declare const CHAT_TITLE_MODELS: {
  readonly claude: "haiku";
  readonly codex: "gpt-5.6-luna";
  readonly agy: "gemini-4-hydrogen";
  readonly opencode: "default";
  readonly grok: "default";
};
type ChatTitleProvider = keyof typeof CHAT_TITLE_MODELS;
type ChatTitleSource = "model" | "fallback";
/** What the generator asks the host's runner to do: one low-effort,
 * isolated run of `model` on `prompt`. */
interface ChatTitleRunRequest {
  provider: ChatTitleProvider;
  prompt: string;
  model: string;
  effort: "low";
  isolated: true;
  timeoutMs: number;
  signal?: AbortSignal;
}
interface ChatTitleRunResult {
  text: string;
  exitCode: number;
}
type ChatTitleRunner = (request: ChatTitleRunRequest) => Promise<ChatTitleRunResult>;
interface ChatTitleGeneratorOptions {
  run: ChatTitleRunner;
  /** Wall-clock limit for one run. Default 10 seconds. */
  timeoutMs?: number;
  /** Budget for the untrusted text a prompt carries. Default 4,000 chars. */
  maxInputChars?: number;
}
/**
 * One title request. A host names a thread once from its first request
 * (`initial`), and at most refreshes it later (`update`) — once after the
 * first reply when the initial title needed refinement, or when the user asks
 * for a new title. Titles never drift with every turn.
 */
type ThreadTitleRequest = {
  mode: "initial";
  provider: ChatTitleProvider;
  /** The thread's first user request. */
  prompt: string;
  attachmentNames?: readonly string[];
  signal?: AbortSignal;
} | {
  mode: "update";
  provider: ChatTitleProvider;
  /** The title the thread wears now; kept verbatim when still accurate. */
  currentTitle: string;
  /** The thread's first user request — the subject until the user changes it. */
  firstPrompt: string;
  /** Recent conversation, oldest first (see `toChatTitleMessages`). */
  recentMessages: readonly ChatTitleMessage[];
  /** `"user"` when the user asked for a new title, so an accurate one is
   * no reason to keep it; otherwise a host refinement, which keeps an
   * accurate title as it is. */
  reason?: "refinement" | "user";
  attachmentNames?: readonly string[];
  signal?: AbortSignal;
};
interface ThreadTitleResult {
  title: string;
  /** Only from `initial`: the request alone could not reveal the subject
   * ("fix this", a bare link), so the host should `update` once the first
   * reply gives it context. Always false on a fallback or an `update`. */
  needsRefinement: boolean;
  source: ChatTitleSource;
}
/**
 * Builds the thread-title generator. It keeps no state: the host decides when
 * to call it (once per thread, plus an optional refinement) and persists the
 * title itself. Failure never throws: a non-zero exit, an answer that doesn't
 * parse, or any error (building the prompt included) returns the current
 * title, or the first-line fallback, with `source: "fallback"`. Cancellation
 * via `signal` is the exception, and propagates.
 */
declare function createThreadTitleGenerator(options: ChatTitleGeneratorOptions): (request: ThreadTitleRequest) => Promise<ThreadTitleResult>;
//#endregion
export { CHAT_TITLE_MAX_LENGTH, CHAT_TITLE_MODELS, CHAT_TITLE_RECENT_MESSAGE_LIMIT, type ChatEventBridge, type ChatEventBridgeOptions, type ChatTitleGeneratorOptions, type ChatTitleMessage, type ChatTitleProvider, type ChatTitleRunRequest, type ChatTitleRunResult, type ChatTitleRunner, type ChatTitleSource, type CompleteOptions, type RegisteredBlockKind, type TaskStore, type TaskStoreOptions, type ThreadTitleEvent, type ThreadTitleRequest, type ThreadTitleResult, type ToolUseFormatter, type TurnTask, createChatEventBridge, createTaskStore, createThreadTitleGenerator, fallbackChatTitle, normalizeChatTitle, threadTitleEvent, toChatTitleMessages, toolCallDetails, toolTaskMetadata, truncateChatTitle };
//# sourceMappingURL=index.d.ts.map