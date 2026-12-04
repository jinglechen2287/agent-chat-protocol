import { G as CHAT_TITLE_RECENT_MESSAGE_LIMIT, J as normalizeChatTitle, K as ChatTitleMessage, W as CHAT_TITLE_MAX_LENGTH, X as truncateChatTitle, Y as toChatTitleMessages, b as threadTitleEvent, g as ToolCallDetail, h as ThreadTitleEvent, j as ControlsSpec, q as fallbackChatTitle, s as ChatStreamEvent, v as ToolTaskMetadata } from "../events-BUvbcsov.js";
import { AgentCallbacks, ToolUseInfo } from "agent-cli-runner";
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
}
interface ChatEventBridge {
  /** Wire these into the runner's run options. */
  callbacks: Required<AgentCallbacks>;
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
  /**
   * Notifies current subscribers of the event and keeps it for replay. A
   * fragment (`assistant_text_delta`, `view_line`, `html_delta`) is
   * accumulated per message index, outside the replay buffer: a fragment per
   * token would make every reattach replay thousands of frames to rebuild
   * content the completed message supersedes. Every other event is appended to
   * `task.events`.
   */
  push(task: TurnTask, ev: ChatStreamEvent): void;
  /**
   * Everything a (re)attaching client needs, in order: `task.events`, then for
   * each in-flight message, by index: one `assistant_text_delta` holding its
   * text so far, its `view_line` events in arrival order, and one `html_delta`
   * holding its html so far. Empty parts are left out. A client that applies
   * these lands where a continuously connected one already is.
   */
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
export { CHAT_TITLE_MAX_LENGTH, CHAT_TITLE_MODELS, CHAT_TITLE_RECENT_MESSAGE_LIMIT, type ChatEventBridge, type ChatEventBridgeOptions, type ChatTitleGeneratorOptions, type ChatTitleMessage, type ChatTitleProvider, type ChatTitleRunRequest, type ChatTitleRunResult, type ChatTitleRunner, type ChatTitleSource, type CompleteOptions, type TaskStore, type TaskStoreOptions, type ThreadTitleEvent, type ThreadTitleRequest, type ThreadTitleResult, type TurnTask, createChatEventBridge, createTaskStore, createThreadTitleGenerator, fallbackChatTitle, normalizeChatTitle, threadTitleEvent, toChatTitleMessages, toolCallDetails, toolTaskMetadata, truncateChatTitle };
//# sourceMappingURL=index.d.ts.map