import * as z from "zod";
//#region src/title-text.d.ts
/**
 * Chat-title text rules — the bounds and normalizations a title is subject to,
 * with no dependency on how one is generated.
 *
 * They live in the client-safe entry because both sides need them: the server
 * bounds what the model returns and what a host stores, and a client derives
 * the offline title it shows before the generator answers. A client that
 * re-implements the width instead drifts from the generated one, and its copy
 * collects fixes this one never sees.
 */
/** One side of a conversation, as the title model sees it. */
interface ChatTitleMessage {
  role: "user" | "assistant";
  text: string;
}
/** Widest a chat title gets, in UTF-16 units. */
declare const CHAT_TITLE_MAX_LENGTH = 60;
/** Recent messages a host sends as title context unless it says otherwise. */
declare const CHAT_TITLE_RECENT_MESSAGE_LIMIT = 12;
/** Bounds a chat title to {@link CHAT_TITLE_MAX_LENGTH}. Exported so a host
 * deriving its own offline title (the first line of a message, say) lands on
 * the same width as a generated one instead of re-deriving the bound. */
declare function truncateChatTitle(title: string): string;
/** Reduces model or host text to a single bounded title line, or `undefined`
 * when nothing usable is left. */
declare function normalizeChatTitle(raw: string): string | undefined;
/** The title shown before (or instead of) a generated one: the first non-empty
 * line of the request, an image name, or a constant. */
declare function fallbackChatTitle(prompt: string, attachmentNames?: readonly string[]): string;
/**
 * Projects a host's transcript onto the `recentMessages` title context: the
 * last `limit` messages that carry text, oldest first, with every non-user
 * role folded into `assistant`.
 *
 * Hosts model a transcript differently (questions, plans, tool activity), but
 * the title model only cares who was speaking, so the fold belongs here rather
 * than in each host. Callers with pre-shaped `{role, text}` pairs pass them
 * directly; callers with their own message kinds pass a `project` picker that
 * returns the `{role, text}` a message contributes — a plan its markdown, say
 * — or `null` for one that carries no topic signal. Declined rows don't count
 * against the window and the walk stops as soon as it fills, so an
 * arbitrarily long run of tool rows neither starves the window nor costs
 * allocations.
 */
declare function toChatTitleMessages(messages: readonly {
  role: string;
  text: string;
}[], limit?: number): ChatTitleMessage[];
declare function toChatTitleMessages<T>(messages: readonly T[], limit: number | undefined, project: (message: T) => {
  role: string;
  text: string;
} | null): ChatTitleMessage[];
//#endregion
//#region src/question.d.ts
/**
 * The structured clarifying-question block an agent can end a message with:
 *
 *   ```agent-question
 *   {"question": "Which nav style?", "options": ["Sidebar", "Top bar"]}
 *   ```
 *
 * or, to ask several things at once, a list of them — each may set
 * `"multi": true` to take more than one option:
 *
 *   ```agent-question
 *   {"questions": [
 *     {"question": "Which nav style?", "options": ["Sidebar", "Top bar"]},
 *     {"question": "Which pages?", "options": ["Home", "Docs"], "multi": true}
 *   ]}
 *   ```
 *
 * When present and well-formed the block is lifted into a `QuestionSpec` and
 * stripped from the surrounding prose. A malformed block is left untouched as
 * plain text — showing the user a slightly raw message beats dropping it.
 */
/** One question: what to ask and the labels the user can pick from. */
interface QuestionItem {
  /** The clarifying question to put to the user. */
  question: string;
  /** One or more short answer labels the user can pick from. */
  options: string[];
  /** The user may pick more than one option. Absent means one. */
  multi?: boolean;
}
/**
 * A parsed question block. `question`, `options` and `multi` are always its
 * first question, so a client that knows only one question per card still
 * renders something sensible. `questions` is present only when the card is a
 * form the user fills in and then sends — more than one question, or any
 * multi-select one — and holds every question, the first included. Without it
 * the card is the one-tap kind: the picked label is the whole reply.
 */
interface QuestionSpec extends QuestionItem {
  questions?: QuestionItem[];
}
interface ParsedQuestionText {
  /** The message text with a valid question block removed and trimmed. Empty
   * string when the message was nothing but the block. */
  text: string;
  /** The parsed question, or null when the message had no valid block. */
  question: QuestionSpec | null;
}
declare function parseQuestionBlock(raw: string): ParsedQuestionText;
/**
 * A form card's reply, as the next user turn: one numbered line per question,
 * `1. Question → Answer`, several answers joined by `; `, and `(skipped)` for
 * a question left unanswered. `answers[i]` holds question `i`'s picked labels
 * and any typed text; blank ones are dropped.
 */
declare function formatQuestionAnswers(items: readonly QuestionItem[], answers: readonly (readonly string[])[]): string;
//#endregion
//#region src/controls.d.ts
/**
 * Shared schema + helpers for the ```agent-controls``` block: the structured
 * parameter panel an agent can emit at the end of a message (mirroring
 * ```agent-question```).
 *
 * The shared contract covers the *widgets*: typed controls (slider / color /
 * select), their validation, and the current-values model. Anything beyond
 * that — carve's CSS style bindings and scopes, for example — is an app
 * extension: extra fields on the block that the core validator ignores, and
 * that an app-supplied validator (the `validate` parameter of
 * `parseControlsBlock`, the bridge's `controlsValidator` option, the
 * `mapEvent` option of `consumeSseResponse`) lifts into a richer spec. A
 * client that doesn't understand an extension renders the widgets and the
 * Apply round-trip and ignores the rest.
 */
interface SliderControl {
  id: string;
  type: "slider";
  label: string;
  min: number;
  max: number;
  step?: number;
  /** Display unit for the numeric value, e.g. "px". */
  unit?: string;
  value: number;
}
interface ColorControl {
  id: string;
  type: "color";
  label: string;
  value: string;
}
interface SelectControl {
  id: string;
  type: "select";
  label: string;
  options: string[];
  value: string;
}
type Control = SliderControl | ColorControl | SelectControl;
interface ControlsSpec {
  title?: string;
  controls: Control[];
}
/** Current values keyed by control id. Range/text inputs report strings, so
 * both are allowed; comparison and app-side consumption coerce as needed. */
type ControlValues = Record<string, string | number>;
/**
 * Validates an unknown JSON value into the core ControlsSpec. Any violation
 * returns null — malformed blocks are left in the message as plain text.
 * Unknown fields (app extensions) are ignored, not rejected: extension
 * validation belongs to the app validator layered on top.
 */
declare function validateControls(value: unknown): ControlsSpec | null;
/** Initial values keyed by control id — the panel's starting state. */
declare function initialControlValues(spec: ControlsSpec): ControlValues;
/** Loose equality over value maps: `4` and `"4"` compare equal because range
 * inputs report strings while specs carry numbers. */
declare function valuesEqual(a: ControlValues | undefined, b: ControlValues | undefined): boolean;
interface ParsedControlsText<TSpec extends ControlsSpec = ControlsSpec> {
  /** The message text with a valid controls block removed and trimmed. Empty
   * string when the message was nothing but the block. */
  text: string;
  /** The parsed spec, or null when the message had no valid block. */
  controls: TSpec | null;
}
/**
 * Extracts the first controls block. `validate` defaults to the core
 * validator; apps with extensions pass their own (e.g. carve's CSS-binding
 * validator) — when it rejects, the block is left in the prose as plain text,
 * exactly like a malformed block. The overloads keep the narrowed spec type
 * tied to the presence of a custom validator.
 */
declare function parseControlsBlock(raw: string): ParsedControlsText;
declare function parseControlsBlock<TSpec extends ControlsSpec>(raw: string, validate: (value: unknown) => TSpec | null): ParsedControlsText<TSpec>;
//#endregion
//#region src/view.d.ts
/**
 * Every component the agent may emit. `prompt` is the exact line VIEW_PROMPT
 * teaches for the entry — keep it terse: shape, then when to use it.
 */
declare const VIEW_CATALOG: {
  readonly Section: {
    readonly schema: z.ZodObject<{
      id: z.ZodString;
      type: z.ZodLiteral<"Section">;
      title: z.ZodOptional<z.ZodString>;
      subtitle: z.ZodOptional<z.ZodString>;
      children: z.ZodArray<z.ZodString>;
    }, z.core.$strip>;
    readonly prompt: "Section {title?, subtitle?, children[]} — top-level report region with a heading";
  };
  readonly Grid: {
    readonly schema: z.ZodObject<{
      id: z.ZodString;
      type: z.ZodLiteral<"Grid">;
      columns: z.ZodOptional<z.ZodNumber>;
      children: z.ZodArray<z.ZodString>;
    }, z.core.$strip>;
    readonly prompt: "Grid {columns? 2-4, children[]} — side-by-side cards/stats; collapses on phones";
  };
  readonly Stack: {
    readonly schema: z.ZodObject<{
      id: z.ZodString;
      type: z.ZodLiteral<"Stack">;
      direction: z.ZodOptional<z.ZodEnum<{
        row: "row";
        column: "column";
      }>>;
      gap: z.ZodOptional<z.ZodEnum<{
        s: "s";
        m: "m";
        l: "l";
      }>>;
      children: z.ZodArray<z.ZodString>;
    }, z.core.$strip>;
    readonly prompt: "Stack {direction?, gap?, children[]} — plain vertical (default) or horizontal group";
  };
  readonly Card: {
    readonly schema: z.ZodObject<{
      id: z.ZodString;
      type: z.ZodLiteral<"Card">;
      title: z.ZodOptional<z.ZodString>;
      children: z.ZodArray<z.ZodString>;
    }, z.core.$strip>;
    readonly prompt: "Card {title?, children[]} — bordered grouping inside a Grid or Section";
  };
  readonly Divider: {
    readonly schema: z.ZodObject<{
      id: z.ZodString;
      type: z.ZodLiteral<"Divider">;
    }, z.core.$strip>;
    readonly prompt: "Divider {} — horizontal rule";
  };
  readonly Heading: {
    readonly schema: z.ZodObject<{
      id: z.ZodString;
      type: z.ZodLiteral<"Heading">;
      level: z.ZodNumber;
      text: z.ZodString;
    }, z.core.$strip>;
    readonly prompt: "Heading {level 1-4, text}";
  };
  readonly Text: {
    readonly schema: z.ZodObject<{
      id: z.ZodString;
      type: z.ZodLiteral<"Text">;
      value: z.ZodString;
      variant: z.ZodOptional<z.ZodEnum<{
        body: "body";
        caption: "caption";
        muted: "muted";
      }>>;
    }, z.core.$strip>;
    readonly prompt: "Text {value, variant?: body|caption|muted} — one plain paragraph";
  };
  readonly Markdown: {
    readonly schema: z.ZodObject<{
      id: z.ZodString;
      type: z.ZodLiteral<"Markdown">;
      value: z.ZodString;
    }, z.core.$strip>;
    readonly prompt: "Markdown {value} — rich prose: links, lists, inline code";
  };
  readonly Badge: {
    readonly schema: z.ZodObject<{
      id: z.ZodString;
      type: z.ZodLiteral<"Badge">;
      label: z.ZodString;
      variant: z.ZodOptional<z.ZodEnum<{
        error: "error";
        success: "success";
        neutral: "neutral";
        info: "info";
        warn: "warn";
      }>>;
    }, z.core.$strip>;
    readonly prompt: "Badge {label, variant?: neutral|info|success|warn|error} — small status chip";
  };
  readonly Callout: {
    readonly schema: z.ZodObject<{
      id: z.ZodString;
      type: z.ZodLiteral<"Callout">;
      variant: z.ZodEnum<{
        error: "error";
        success: "success";
        info: "info";
        warn: "warn";
      }>;
      title: z.ZodOptional<z.ZodString>;
      children: z.ZodArray<z.ZodString>;
    }, z.core.$strip>;
    readonly prompt: "Callout {variant: info|success|warn|error, title?, children[]} — highlighted finding";
  };
  readonly Stat: {
    readonly schema: z.ZodObject<{
      id: z.ZodString;
      type: z.ZodLiteral<"Stat">;
      label: z.ZodString;
      value: z.ZodString;
      delta: z.ZodOptional<z.ZodString>;
      trend: z.ZodOptional<z.ZodEnum<{
        up: "up";
        down: "down";
        flat: "flat";
      }>>;
      spark: z.ZodOptional<z.ZodArray<z.ZodNumber>>;
    }, z.core.$strip>;
    readonly prompt: "Stat {label, value, delta?, trend?: up|down|flat, spark?: number[]} — KPI tile";
  };
  readonly Table: {
    readonly schema: z.ZodObject<{
      id: z.ZodString;
      type: z.ZodLiteral<"Table">;
      columns: z.ZodArray<z.ZodObject<{
        key: z.ZodString;
        label: z.ZodString;
        align: z.ZodOptional<z.ZodEnum<{
          left: "left";
          center: "center";
          right: "right";
        }>>;
        format: z.ZodOptional<z.ZodEnum<{
          number: "number";
          date: "date";
          percent: "percent";
        }>>;
      }, z.core.$strip>>;
      rows: z.ZodArray<z.ZodRecord<z.ZodString, z.ZodUnion<readonly [z.ZodString, z.ZodNumber, z.ZodBoolean, z.ZodNull]>>>;
      sortable: z.ZodOptional<z.ZodBoolean>;
    }, z.core.$strip>;
    readonly prompt: "Table {columns: {key,label,align?,format?: number|percent|date}[], rows, sortable?} — aggregate first, ≤200 rows";
  };
  readonly Chart: {
    readonly schema: z.ZodObject<{
      id: z.ZodString;
      type: z.ZodLiteral<"Chart">;
      kind: z.ZodEnum<{
        line: "line";
        bar: "bar";
        area: "area";
        pie: "pie";
        scatter: "scatter";
        heatmap: "heatmap";
      }>;
      series: z.ZodArray<z.ZodObject<{
        label: z.ZodString;
        points: z.ZodArray<z.ZodObject<{
          x: z.ZodUnion<readonly [z.ZodString, z.ZodNumber]>;
          y: z.ZodNumber;
        }, z.core.$strip>>;
      }, z.core.$strip>>;
      xLabel: z.ZodOptional<z.ZodString>;
      yLabel: z.ZodOptional<z.ZodString>;
    }, z.core.$strip>;
    readonly prompt: "Chart {kind: line|bar|area|pie|scatter|heatmap, series: {label, points:{x,y}[]}[], xLabel?, yLabel?} — downsample to ≤300 points";
  };
  readonly Progress: {
    readonly schema: z.ZodObject<{
      id: z.ZodString;
      type: z.ZodLiteral<"Progress">;
      label: z.ZodOptional<z.ZodString>;
      value: z.ZodNumber;
      max: z.ZodOptional<z.ZodNumber>;
    }, z.core.$strip>;
    readonly prompt: "Progress {label?, value, max?} — completion bar";
  };
  readonly Code: {
    readonly schema: z.ZodObject<{
      id: z.ZodString;
      type: z.ZodLiteral<"Code">;
      value: z.ZodString;
      language: z.ZodOptional<z.ZodString>;
      filename: z.ZodOptional<z.ZodString>;
      highlight: z.ZodOptional<z.ZodArray<z.ZodTuple<[z.ZodNumber, z.ZodNumber], null>>>;
    }, z.core.$strip>;
    readonly prompt: "Code {value, language?, filename?, highlight?: [from,to][]} — syntax-highlighted source";
  };
  readonly Diff: {
    readonly schema: z.ZodObject<{
      id: z.ZodString;
      type: z.ZodLiteral<"Diff">;
      value: z.ZodString;
      filename: z.ZodOptional<z.ZodString>;
    }, z.core.$strip>;
    readonly prompt: "Diff {value (unified diff), filename?} — colored add/remove rendering";
  };
  readonly Diagram: {
    readonly schema: z.ZodObject<{
      id: z.ZodString;
      type: z.ZodLiteral<"Diagram">;
      source: z.ZodString;
    }, z.core.$strip>;
    readonly prompt: "Diagram {source} — Mermaid: flowcharts, sequence, architecture sketches";
  };
  readonly Timeline: {
    readonly schema: z.ZodObject<{
      id: z.ZodString;
      type: z.ZodLiteral<"Timeline">;
      items: z.ZodArray<z.ZodObject<{
        label: z.ZodString;
        detail: z.ZodOptional<z.ZodString>;
        status: z.ZodEnum<{
          done: "done";
          active: "active";
          pending: "pending";
          failed: "failed";
        }>;
      }, z.core.$strip>>;
    }, z.core.$strip>;
    readonly prompt: "Timeline {items: {label, detail?, status: done|active|pending|failed}[]} — ordered narrative";
  };
  readonly Tabs: {
    readonly schema: z.ZodObject<{
      id: z.ZodString;
      type: z.ZodLiteral<"Tabs">;
      items: z.ZodArray<z.ZodObject<{
        label: z.ZodString;
        children: z.ZodArray<z.ZodString>;
      }, z.core.$strip>>;
    }, z.core.$strip>;
    readonly prompt: "Tabs {items: {label, children[]}[]} — switch between sub-sections locally";
  };
  readonly Details: {
    readonly schema: z.ZodObject<{
      id: z.ZodString;
      type: z.ZodLiteral<"Details">;
      summary: z.ZodString;
      children: z.ZodArray<z.ZodString>;
      open: z.ZodOptional<z.ZodBoolean>;
    }, z.core.$strip>;
    readonly prompt: "Details {summary, children[], open?} — collapsible section for secondary depth";
  };
  readonly Image: {
    readonly schema: z.ZodObject<{
      id: z.ZodString;
      type: z.ZodLiteral<"Image">;
      src: z.ZodString;
      alt: z.ZodString;
      caption: z.ZodOptional<z.ZodString>;
    }, z.core.$strip>;
    readonly prompt: "Image {src, alt, caption?}";
  };
  readonly Input: {
    readonly schema: z.ZodObject<{
      id: z.ZodString;
      type: z.ZodLiteral<"Input">;
      bind: z.ZodString;
      label: z.ZodString;
      placeholder: z.ZodOptional<z.ZodString>;
      value: z.ZodOptional<z.ZodString>;
    }, z.core.$strip>;
    readonly prompt: "Input {bind: $var, label, placeholder?, value?} — free text";
  };
  readonly Select: {
    readonly schema: z.ZodObject<{
      id: z.ZodString;
      type: z.ZodLiteral<"Select">;
      bind: z.ZodString;
      label: z.ZodString;
      options: z.ZodArray<z.ZodString>;
      value: z.ZodString;
    }, z.core.$strip>;
    readonly prompt: "Select {bind: $var, label, options[], value}";
  };
  readonly Slider: {
    readonly schema: z.ZodObject<{
      id: z.ZodString;
      type: z.ZodLiteral<"Slider">;
      bind: z.ZodString;
      label: z.ZodString;
      min: z.ZodNumber;
      max: z.ZodNumber;
      step: z.ZodOptional<z.ZodNumber>;
      value: z.ZodNumber;
    }, z.core.$strip>;
    readonly prompt: "Slider {bind: $var, label, min, max, step?, value}";
  };
  readonly Checkbox: {
    readonly schema: z.ZodObject<{
      id: z.ZodString;
      type: z.ZodLiteral<"Checkbox">;
      bind: z.ZodString;
      label: z.ZodString;
      checked: z.ZodOptional<z.ZodBoolean>;
    }, z.core.$strip>;
    readonly prompt: "Checkbox {bind: $var, label, checked?}";
  };
  readonly DateRange: {
    readonly schema: z.ZodObject<{
      id: z.ZodString;
      type: z.ZodLiteral<"DateRange">;
      bind: z.ZodString;
      label: z.ZodString;
      start: z.ZodOptional<z.ZodString>;
      end: z.ZodOptional<z.ZodString>;
    }, z.core.$strip>;
    readonly prompt: "DateRange {bind: $var, label, start?, end?} — ISO dates";
  };
  readonly Button: {
    readonly schema: z.ZodObject<{
      id: z.ZodString;
      type: z.ZodLiteral<"Button">;
      label: z.ZodString;
      variant: z.ZodOptional<z.ZodEnum<{
        primary: "primary";
        secondary: "secondary";
        ghost: "ghost";
      }>>;
      message: z.ZodOptional<z.ZodString>;
      href: z.ZodOptional<z.ZodString>;
    }, z.core.$strip>;
    readonly prompt: "Button {label, variant?: primary|secondary|ghost, message? | href?} — message templates send \"{$var}\"-interpolated text as the next user turn; href opens a link. Exactly one of the two.";
  };
};
type ViewComponent = { [K in keyof typeof VIEW_CATALOG]: z.infer<(typeof VIEW_CATALOG)[K]["schema"]>; }[keyof typeof VIEW_CATALOG];
interface ViewSpec {
  /** Reachable components in traversal order; `components[0].id === "root"`. */
  components: ViewComponent[];
}
/**
 * Validates an unknown `{ components }` value into a ViewSpec. Invalid
 * components are skipped, duplicate ids keep the first occurrence, and the
 * reference graph is reduced to a tree: reachable from `root`, each id
 * rendered at most once, repeat/cyclic/dangling/too-deep references pruned.
 * Returns null when no valid `root` component exists.
 */
declare function validateViewSpec(value: unknown): ViewSpec | null;
interface ParsedViewText {
  /** The message text with a valid view block removed and trimmed. */
  text: string;
  /** The parsed view, or null when the message had no renderable block. */
  view: ViewSpec | null;
}
/**
 * Extracts the first ```agent-view``` block: one JSON component per line.
 * Malformed or unknown lines are skipped; a block with no valid root (or one
 * over the size ceiling) is left in the prose as plain text, exactly like a
 * malformed controls block.
 */
declare function parseViewBlock(raw: string): ParsedViewText;
/** The prompt section that teaches the view grammar. Injected alongside
 * QUESTION_PROMPT via --append-system-prompt / developerInstructions; a test
 * asserts every catalog entry appears here, so prompt and validator move
 * together. */
declare const VIEW_PROMPT: string;
//#endregion
//#region src/events.d.ts
/**
 * Version of this event contract. Servers include it on `session_started` so
 * clients replaying buffered events across a deploy can detect skew.
 */
declare const PROTOCOL_VERSION = 23;
/** A small provider-normalized value shown inside an expanded tool-call row,
 * e.g. `{ label: "Command", value: "bun test" }`. */
interface ToolCallDetail {
  label: string;
  value: string;
}
/** Provider-normalized task identity carried by task-management tool calls.
 * It lets clients correlate a later TaskUpdate with its earlier TaskCreate. */
interface ToolTaskMetadata {
  id?: string;
  subject?: string;
  status?: string;
}
/** One provider-normalized step from a Codex or agy plan/todo snapshot. */
interface ToolPlanItem {
  text: string;
  status: string;
}
type BackgroundAgentStatus = "pending" | "running" | "completed" | "failed" | "interrupted";
interface BackgroundAgentProgress {
  totalTokens?: number;
  toolUses?: number;
  durationMs?: number;
  lastToolName?: string;
}
/** A complete, replace-in-place snapshot of one provider background agent. */
interface BackgroundAgent {
  id: string;
  /** Non-blank provider ID supplied by the host or its backend. */
  provider: string;
  parentToolCallId?: string;
  description?: string;
  agentType?: string;
  status: BackgroundAgentStatus;
  summary?: string;
  error?: string;
  progress?: BackgroundAgentProgress;
  /** Unix epoch timestamp in milliseconds, captured by the runner clock. */
  startedAt: number;
  /** Unix epoch timestamp in milliseconds for this snapshot. */
  updatedAt: number;
  /** Unix epoch timestamp in milliseconds when the agent reached a terminal state. */
  endedAt?: number;
}
/** Where one MCP server stands, normalized across providers. */
interface McpServerStatus {
  name: string;
  status: "connecting" | "connected" | "failed" | "needs-auth" | "disabled";
  /** Why it failed, when the provider says. */
  error?: string;
}
/** An MCP server asking the user for something while its tool call waits. The
 * host mints `id`; the client quotes it when answering through the host's own
 * API. */
type McpElicitation = {
  id: string;
  serverName: string;
  message: string;
} & ({
  mode: "form";
  requestedSchema: Record<string, unknown>;
} | {
  mode: "url";
  url: string;
});
type McpElicitationAction = "accept" | "decline" | "cancel";
/** A file the user sent with a message, as the host stores it. `id` names it
 * to the host's attachment route; the bytes never ride the stream. */
interface AttachmentRef {
  id: string;
  name: string;
  mimeType: string;
  /** Bytes. */
  size: number;
}
/** A media file the agent or host sent in the transcript. `id` names it to the
 * host's attachment route; the bytes never ride the stream. */
interface MediaAttachment extends AttachmentRef {
  alt?: string;
  /** Pixel width when known. */
  width?: number;
  /** Pixel height when known. */
  height?: number;
}
/** Words the user sent that wait on the host: a `steer` for the running turn
 * the agent hasn't taken yet, or a `queue`d message to run as a turn of its
 * own once the thread is free. `id` is the id the sending client minted. */
interface PendingMessage {
  id: string;
  kind: "steer" | "queue";
  text: string;
  /** The app-defined chat mode it was sent in. */
  mode: string;
  /** Unix milliseconds the host took it. */
  ts: number;
  /** Another thread's agent sent it; on another of the host's machines when
   * `machineId` is given. */
  from?: {
    threadId: string;
    title: string;
    machineId?: string;
    machineName?: string;
  };
  /** Files sent with it; absent when none. */
  attachments?: AttachmentRef[];
}
/** One compaction attempt's step: it began, it replaced the history with a summary, or it gave up and left the history as it was. */
type CompactionPhase = "started" | "finished" | "failed";
/** `manual` when the user asked for the compaction, `auto` when the agent CLI decided on it. */
type CompactionTrigger = "manual" | "auto";
/** Why a registered block did not complete: `too_large` when its body passed its kind's byte cap. */
type BlockErrorReason = "too_large";
/** Why a turn ended without completing. `user` is a deliberate cancel;
 * `timeout` is the runner's wall-clock limit. Render them differently. */
type AbortReason = "user" | "timeout";
type ChatStreamEvent =
/**
 * The turn is running under this session/thread id. Emitted once near the
 * start of a first turn. Clients persist the id and send it back on the next
 * turn to continue the conversation; a second occurrence with a different id
 * supersedes the first. Not emitted on resumed turns — the client already
 * holds the id it resumed with.
 */
{
  type: "session_started";
  sessionId: string;
  /** Contract version the server speaks; see {@link PROTOCOL_VERSION}. */
  protocolVersion?: number;
} |
/**
 * A completed assistant message. Clients MUST render it as GitHub-flavored
 * markdown (sanitized). Multiple occurrences in one turn are separate
 * messages, in order — not fragments to concatenate.
 */
{
  type: "assistant_text";
  text: string;
} |
/**
 * A fragment of the assistant message still being written. `index` counts
 * assistant messages within the turn from 0, so fragments belong to the
 * message the next `assistant_text` will deliver.
 *
 * Clients MUST append `delta` to a scratch buffer for `index` and MAY render
 * that buffer as in-progress prose, and MUST discard the buffer when the
 * `assistant_text` for the same index arrives — that event is the transcript
 * message, and the buffer is never one. Fragments are best-effort: they are
 * not persisted, they stop at a generative-UI block (whose rendered card
 * would otherwise be preceded by its raw markup), and a turn may deliver an
 * `assistant_text` with no preceding fragments at all.
 */
{
  type: "assistant_text_delta";
  index: number;
  delta: string;
} |
/**
 * The model started a reasoning phase while working on assistant message `index`, at `startedAt` (ms since the epoch), whether or not it will share any text. The phase lasts until the next `thinking`, `thinking_started` or terminal event; nothing else ends it, since a host may add events of its own meanwhile. Replayable, so a reattaching client knows how long the phase has run. No two phases of a turn share a `startedAt`. Clients MAY show a live reasoning indicator.
 */
{
  type: "thinking_started";
  index: number;
  startedAt: number;
} |
/**
 * A completed reasoning phase produced by the model. Replayable and
 * persistable in stream order relative to prose and tool calls; supersedes
 * any preceding `thinking_delta` fragments. Clients MAY render it as a
 * collapsed expandable reasoning card and MUST NOT treat it as assistant
 * reply prose. `text` is empty when the model shares none. `startedAt` is
 * the phase's `thinking_started`, and `durationMs` how long it lasted; both
 * are absent from servers before protocol 22.
 */
{
  type: "thinking";
  text: string;
  startedAt?: number;
  durationMs?: number;
} |
/**
 * A fragment of the model's reasoning while working on assistant message
 * `index` (counted from 0, matching `assistant_text_delta`).
 *
 * Fragments are best-effort and never transcript content: they are not
 * persisted, a turn may emit none at all (for example on non-reasoning
 * models), and replay holds only the current in-progress reasoning phase.
 * Clients MAY show a live reasoning indicator or a collapsible thought
 * preview, and MUST discard the fragments held when a `thinking`,
 * `thinking_started` or terminal event arrives.
 */
{
  type: "thinking_delta";
  index: number;
  delta: string;
} |
/**
 * The agent invoked a tool. Clients MUST show at least `name` inline in the
 * transcript and preserve every event in stream order relative to assistant
 * text. `summary` is an optional concise description; `details` are optional
 * curated label/value metadata. Neither carries tool output — this is a trace
 * of what ran, not results. Grouping and expansion layout are non-normative
 * client presentation choices; see the README guidance.
 */
{
  type: "tool_use";
  traceId?: number;
  nestedToolNames?: string[];
  name: string;
  summary?: string;
  details?: ToolCallDetail[];
  task?: ToolTaskMetadata;
  plan?: ToolPlanItem[];
} |
/** Replace the matching invocation's display fields within this turn. Does not add a transcript row. */
{
  type: "tool_update";
  traceId: number;
  name: string;
  summary?: string;
  details?: ToolCallDetail[];
  nestedToolNames?: string[];
} |
/**
 * A structured clarifying question. Clients MUST render the options as
 * selectable choices; the chosen option's label (or a typed free-text reply)
 * is sent verbatim as the next user turn. Selecting locally marks the card
 * answered — no special reply channel exists.
 *
 * With `questions` the card is a form: clients SHOULD render every question,
 * take several picks where `multi` is set and a typed answer for any of
 * them, and send all the answers at once as one user turn, formatted by
 * `formatQuestionAnswers`. A client that ignores `questions` still has the
 * first question in `question` and `options`.
 */
({
  type: "question";
} & QuestionSpec) |
/**
 * A proposed implementation plan (a `<proposed_plan>` block body) from a
 * plan-mode turn. Clients MUST render `planMarkdown` as sanitized
 * GitHub-flavored markdown (like `assistant_text` — it is agent output,
 * so unsafe raw HTML and URL schemes must not reach the DOM), SHOULD
 * present it as a distinct plan card (`title` is the plan's first heading,
 * for compact headers), and SHOULD offer the round-trip the emitting
 * prompt promises the agent: user feedback refines the plan in a further
 * plan-mode turn, and an approval sends the plan text back verbatim as an
 * implement request outside plan mode. The plan is transcript content
 * alongside `assistant_text`.
 */
{
  type: "plan";
  planMarkdown: string;
  title: string | null;
} |
/**
 * A live parameter panel. Clients MUST render each control as an input
 * seeded with its `value`, and on Apply send an app-defined message
 * composed from the final values as the next user turn. Apps may extend
 * the spec with extra fields via their own validators (carve layers CSS
 * style bindings this way); a client that doesn't understand an extension
 * renders the widgets + Apply round-trip and ignores the rest. A panel is
 * retired by the next user message.
 */
{
  type: "controls";
  spec: ControlsSpec;
} |
/**
 * A generative-UI view composed from the shared component catalog.
 * Clients MUST render known components natively in graph order, skip
 * unknown or invalid ones (the rest of the view still renders), and treat
 * the event as a transcript message alongside `assistant_text`. Inputs
 * bind view-local $vars; a Button's `message` template — `{$var}` tokens
 * interpolated from those values — is sent verbatim as the next user turn,
 * and `href` Buttons open externally. Views are static content otherwise:
 * no handlers, no expressions, no executable payloads.
 */
{
  type: "view";
  spec: ViewSpec;
} |
/**
 * One validated component of a view still being written, in stream order.
 * `index` counts assistant messages within the turn, matching
 * `assistant_text_delta`. Clients MAY hydrate a skeleton view from these
 * fragments and MUST discard them when the completed `view` (or the
 * message's `assistant_text`) arrives — that event is authoritative and
 * runs full graph validation, which per-line delivery cannot. Like text
 * fragments they are best-effort scratch state: never persisted, never
 * counted as replayed messages, and a view may arrive with no preceding
 * lines at all.
 */
{
  type: "view_line";
  index: number;
  component: ViewComponent;
} |
/**
 * A freeform generated page (an ```agent-html``` block body). Clients MUST
 * render it in a sandboxed frame wired to the bridge protocol in html.ts —
 * never inline in the app document — and treat the event as a transcript
 * message alongside `assistant_text`. The frame's `agent-html:send`
 * messages are sent verbatim as the next user turn.
 */
{
  type: "html";
  content: string;
} |
/**
 * A newline-terminated run of completed lines from an html block still
 * being written. `index` counts assistant messages within the turn,
 * matching `assistant_text_delta`. Clients MAY append deltas to a scratch
 * document and render it as a growing page, and MUST discard the scratch
 * when the completed `html` (or the message's `assistant_text`) arrives —
 * that event is authoritative. Like text fragments they are best-effort
 * scratch state: never persisted, and a page may arrive with no preceding
 * deltas at all.
 */
{
  type: "html_delta";
  index: number;
  delta: string;
} |
/**
 * A block of a kind the host registered opened in the assistant message still being written. `id` names this one occurrence, unique within the turn, so two blocks of one kind in a message stay apart; `index` counts assistant messages within the turn, matching `assistant_text_delta`. Every occurrence starts with this event and ends with exactly one `block`, `block_error` or `block_end` under the same id when its message completes, unless the turn's terminal event comes first, which ends every block still open. Clients MAY show a live preview keyed by `id`. Replayable, and not transcript content by itself.
 */
{
  type: "block_start";
  id: string;
  name: string;
  index: number;
} |
/**
 * A newline-terminated run of completed lines from the open block `id`, verbatim: indentation and blank lines are content. Deltas stop once the body passes its kind's byte cap. Clients MAY append deltas to that block's preview, and MUST discard the preview when the block ends. Like text fragments they are best-effort scratch state, never persisted, and a block may end with no deltas before it.
 */
{
  type: "block_delta";
  id: string;
  delta: string;
} |
/**
 * A completed block of a registered kind: `content` is the block body. A transcript message alongside `assistant_text`, which keeps the surrounding prose; the app that registered `name` decides how to render it. It replaces the preview of the same `id`. Like `block_error` and `block_end`, it arrives when its message completes, so clients MUST discard that message's fragments as they do on `assistant_text`.
 */
{
  type: "block";
  id: string;
  name: string;
  content: string;
} |
/**
 * The block `id` did not complete. `too_large`: its body passed its kind's byte cap, so its deltas stopped there, and the message text doesn't carry it. A kind registered with `overCap: "text"` ends such a block as `block_end` instead. It arrives when its message completes, so clients MUST discard the preview and that message's fragments, and MAY show the failure where the block would have been.
 */
{
  type: "block_error";
  id: string;
  reason: BlockErrorReason;
} |
/**
 * The block `id` completed as something other than a block. `text`: it was still open when its message ended, its body was blank, or it passed the cap of a kind registered with `overCap: "text"`, so its raw text stays in the message's prose. It arrives when its message completes, so clients MUST discard the preview and that message's fragments.
 */
{
  type: "block_end";
  id: string;
  as: "text";
} |
/**
 * A context-window usage snapshot for the turn. Non-terminal and may arrive
 * more than once (each supersedes the last); clients render the latest as a
 * context meter. `contextWindow` is absent when the provider reported no
 * window and none could be resolved — show `contextTokens` without a
 * percentage in that case. Counts are provider-reported and may be
 * approximate; clamp the meter at 100% rather than treating overflow as an
 * error.
 */
{
  type: "context_usage";
  /** Tokens occupying the context window, per the provider's best report. */
  contextTokens: number;
  /** Total window size in tokens, when known. */
  contextWindow?: number;
  /** Model that produced the usage, when known. */
  model?: string;
} |
/**
 * The agent CLI is compacting the conversation: replacing its history with a summary so the context window has room again. Non-terminal and replayable, and not transcript content. Each attempt has an `id` and arrives as `started`, then `finished` or `failed` under the same id; a turn that ends first ends the attempt too, so clients MUST close an attempt still open at the turn's terminal event. A `finished` or `failed` may arrive with no `started` before it. Clients MAY show an open attempt as in progress, and SHOULD treat the size on `started` as the context before compacting: the size after it arrives as a later `context_usage`.
 */
{
  type: "compaction";
  /** One attempt, unique within the turn ("compaction-1", …). */
  id: string;
  phase: CompactionPhase;
  trigger: CompactionTrigger;
  /** started only: the context as last measured before compacting. */
  contextTokens?: number;
  contextWindow?: number;
  /** failed only: the agent CLI's reason, when it gave one. */
  error?: string;
} |
/**
 * The chat's title. Non-terminal; emitted when the host names or renames
 * the thread. Clients MUST update the chat/thread title without adding a
 * transcript message, and MUST apply a repeated title idempotently.
 */
{
  type: "thread_title";
  title: string;
} |
/**
 * A full background-agent lifecycle snapshot. Non-terminal and mutable:
 * clients MUST upsert by `agent.id`, replacing the prior snapshot instead
 * of appending a transcript message for every progress event. Status is one
 * of `pending`, `running`, `completed`, `failed`, or `interrupted`; provider
 * ids, spawn correlation, progress, summaries, errors, and Unix-millisecond
 * timestamps remain available on the snapshot.
 */
{
  type: "background_agent_updated";
  agent: BackgroundAgent;
} |
/**
 * Every MCP server's status, as a complete snapshot that replaces the last.
 * Non-terminal and replayable, and not transcript content: clients MAY show
 * it, and MUST NOT add a transcript message for it.
 */
{
  type: "mcp_status";
  servers: McpServerStatus[];
} |
/**
 * An MCP server needs the user's input, and its tool call is waiting. Non-
 * terminal and replayable, and not transcript content. A client that supports
 * it renders the request and answers through the host's API; it stays open
 * until a matching `mcp_elicitation_resolved` or the end of the turn. A client
 * that doesn't MAY ignore it, in which case the host's timeout ends the wait.
 * Render `url` only with the user's consent, showing its host: the server
 * chose it. The answer itself never appears in the stream.
 */
{
  type: "mcp_elicitation";
  request: McpElicitation;
} |
/** The request `id` is over, however it ended. Clients MUST retire it. */
{
  type: "mcp_elicitation_resolved";
  id: string;
  action: McpElicitationAction;
} |
/**
 * Everything the user sent that still waits on the host, as a complete
 * snapshot that replaces the last: steers the agent hasn't taken and messages
 * queued to run after the turn. `revision` only ever rises for a thread, so a
 * client can ignore an older list it reads later. Non-terminal and
 * replayable, and not transcript content: a steer that lands still arrives as
 * its own `user_message`.
 */
{
  type: "pending_messages";
  revision: number;
  messages: PendingMessage[];
} |
/**
 * The user steered the running turn: words typed while the agent worked,
 * handed to it mid-turn. Non-terminal and replayable. Clients MUST render
 * `text` as a user message at this point in the stream — between the agent
 * output before it and after it — and MUST NOT start a new turn for it.
 * `steerId` is the id the sending client minted, so it can retire its own
 * optimistic copy; `turnId` names the turn steered and `mode` the chat mode
 * the turn runs in (an app-defined string). A steer may carry files, and
 * then `text` may be blank.
 */
{
  type: "user_message";
  text: string;
  steerId: string;
  turnId: string;
  mode: string;
  /** Unix milliseconds the agent took the message. */
  ts: number;
  /** Files sent with the steer; absent when none. */
  attachments?: AttachmentRef[];
} |
/**
 * Media attachments sent by the agent or host. Each item references a
 * host-served file by `id` (the bytes never ride the stream). `name`, `alt`,
 * and `caption` are untrusted agent-supplied text. Non-terminal and
 * replayable; like `tool_use`, a reconnecting client replays buffered
 * `media` events ahead of any unfinished message's text deltas.
 */
{
  type: "media";
  attachments: MediaAttachment[];
  caption?: string;
} |
/**
 * Raw stderr from the agent CLI. Diagnostic channel — clients MAY ignore it
 * or surface it in a collapsed log. Never render it as assistant prose.
 */
{
  type: "stderr";
  chunk: string;
} |
/** Terminal: the turn completed. `exitCode` 0 is success. */
{
  type: "done";
  exitCode: number;
} |
/** Terminal: the turn was killed before completing. See {@link AbortReason};
 * absent means an unspecified abort (treat as `user`). */
{
  type: "aborted";
  reason?: AbortReason;
} |
/** Terminal: the turn failed. `message` is human-readable and safe to show. */
{
  type: "error";
  message: string;
};
/** True for the three events that end a turn's stream: `done`, `aborted`,
 * `error`. After one of these, no further events arrive for the turn. */
declare function isTerminalEvent(ev: ChatStreamEvent): boolean;
/** The member of {@link ChatStreamEvent} whose `type` is `K`. */
type ChatEventOf<K extends ChatStreamEvent["type"]> = Extract<ChatStreamEvent, {
  type: K;
}>;
/** The `thread_title` member of {@link ChatStreamEvent}. */
type ThreadTitleEvent = ChatEventOf<"thread_title">;
/** Builds a `thread_title` event for a title the host has stored. */
declare function threadTitleEvent(state: {
  title: string;
}): ThreadTitleEvent;
//#endregion
export { ColorControl as A, valuesEqual as B, ParsedViewText as C, ViewSpec as D, ViewComponent as E, SelectControl as F, parseQuestionBlock as G, QuestionItem as H, SliderControl as I, ChatTitleMessage as J, CHAT_TITLE_MAX_LENGTH as K, initialControlValues as L, ControlValues as M, ControlsSpec as N, parseViewBlock as O, ParsedControlsText as P, truncateChatTitle as Q, parseControlsBlock as R, threadTitleEvent as S, VIEW_PROMPT as T, QuestionSpec as U, ParsedQuestionText as V, formatQuestionAnswers as W, normalizeChatTitle as X, fallbackChatTitle as Y, toChatTitleMessages as Z, ThreadTitleEvent as _, BackgroundAgentStatus as a, ToolTaskMetadata as b, ChatStreamEvent as c, McpElicitation as d, McpElicitationAction as f, PendingMessage as g, PROTOCOL_VERSION as h, BackgroundAgentProgress as i, Control as j, validateViewSpec as k, CompactionPhase as l, MediaAttachment as m, AttachmentRef as n, BlockErrorReason as o, McpServerStatus as p, CHAT_TITLE_RECENT_MESSAGE_LIMIT as q, BackgroundAgent as r, ChatEventOf as s, AbortReason as t, CompactionTrigger as u, ToolCallDetail as v, VIEW_CATALOG as w, isTerminalEvent as x, ToolPlanItem as y, validateControls as z };
//# sourceMappingURL=events-BSioNga2.d.ts.map