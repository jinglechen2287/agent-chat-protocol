# agent-chat-protocol

A framework-agnostic contract for rendering an agent turn as a live, interactive chat: the streaming event grammar, the SSE codec, the generative-UI vocabulary, and the rendering rules that make them mean something.

Sits between [`agent-cli-runner`](https://github.com/jinglechen2287/agent-cli-runner) (spawns the Claude Code, Codex, agy and OpenCode CLIs and streams callbacks) and each app's own rendering layer. Multiple frontends — a SolidJS studio, a React phone app, a Telegram bot — implement this one contract and deliver the same chat UX without re-deriving the protocol.

```
Layer 3 — Rendering (per app: SolidJS / React / bot — not in this package)
Layer 2 — agent-chat-protocol   ← this package
Layer 1 — agent-cli-runner      (CLI subprocess runtime)
```

## Install

```jsonc
// package.json
"dependencies": {
  "agent-chat-protocol": "github:jinglechen2287/agent-chat-protocol"
}
```

`dist/` is committed, so a `github:` install is build-free. Two entry points:

- `agent-chat-protocol` — **client-safe**: event types, SSE codec, question/controls parsers + validators, prompt sections. No Node-only imports; safe in browser bundles.
- `agent-chat-protocol/server` — **server-only glue**: the runner→events bridge, the reattachable turn store, tool-detail projection, and opt-in thread-title orchestration. Peer-depends on `agent-cli-runner`.

## The event contract

A turn streams `ChatStreamEvent` values. Servers include `PROTOCOL_VERSION = 23` on `session_started`.

| Event | Payload | Terminal |
| --- | --- | --- |
| `session_started` | `sessionId`, `protocolVersion?` | |
| `assistant_text` | `text` | |
| `assistant_text_delta` | `index`, `delta` | Best-effort fragments of the message `assistant_text` will deliver; never persisted. |
| `thinking_started` | `index`, `startedAt` | A reasoning phase began, whether or not its text is shared. |
| `thinking` | `text`, `startedAt?`, `durationMs?` | Completed reasoning phase; durable and replayable in stream order. `text` is empty when the model shares none. |
| `thinking_delta` | `index`, `delta` | Best-effort fragments of the model's reasoning while working on message `index`; never persisted. |
| `tool_update` | `traceId`, `name`, `summary?`, `details?`, `nestedToolNames?` | Replace the matching tool display in this turn. |
| `tool_use` | `traceId?`, `nestedToolNames?`, `name`, `summary?`, `details?: {label, value}[]`, `task?`, `plan?` | `task` correlates task-management calls by ID; `plan` carries Codex and agy step/status snapshots. |
| `question` | `question`, `options: string[]`, `multi?`, `questions?: QuestionItem[]` | `questions` makes the card a form. |
| `plan` | `planMarkdown`, `title: string \| null` | A proposed implementation plan (a `<proposed_plan>` block body) from a plan-mode turn. |
| `controls` | `spec: ControlsSpec` | |
| `view` | `spec: ViewSpec` | A generative-UI view composed from the shared component catalog. |
| `view_line` | `index`, `component` | Best-effort fragments of the view a `view` event will deliver; never persisted. |
| `html` | `content` | A freeform generated page (an ` ```agent-html ` block body), rendered in a sandboxed frame. |
| `html_delta` | `index`, `delta` | Best-effort newline-terminated fragments of the page an `html` event will deliver; never persisted. |
| `block_start` | `id`, `name`, `index` | A block of a registered kind opened; `id` names this one occurrence. |
| `block_delta` | `id`, `delta` | Best-effort newline-terminated fragments of that block's body; never persisted. |
| `block` | `id`, `name`, `content` | The completed block, a transcript message. |
| `block_error` | `id`, `reason: "too_large"` | The block passed its kind's byte cap; its deltas stopped there, and its kind cuts such a block out. |
| `block_end` | `id`, `as: "text"` | The block stayed text: open when its message ended, blank, or over the cap of a kind that keeps such a block as text. |
| `context_usage` | `contextTokens`, `contextWindow?`, `model?` | |
| `compaction` | `id`, `phase`, `trigger`, `contextTokens?`, `contextWindow?`, `error?` | One attempt to compact the conversation: `started`, then `finished` or `failed` under the same `id`. |
| `thread_title` | `title` | The chat's title. |
| `user_message` | `text`, `steerId`, `turnId`, `mode`, `ts`, `attachments?` | A user steer handed to the running turn. |
| `pending_messages` | `revision`, `messages: PendingMessage[]` | What the user sent that still waits: untaken steers and queued messages; each snapshot replaces the last. |
| `background_agent_updated` | `agent: BackgroundAgent` | |
| `mcp_status` | `servers: McpServerStatus[]` | Every MCP server's status; each snapshot replaces the last. |
| `mcp_elicitation` | `request: McpElicitation` | An MCP server needs input while its tool call waits. |
| `mcp_elicitation_resolved` | `id`, `action` | That request is over. |
| `media` | `attachments: MediaAttachment[]`, `caption?` | Media files sent by the agent or host; bytes stay on the host. |
| `stderr` | `chunk` | |
| `done` | `exitCode` | ✓ |
| `aborted` | `reason?: "user" \| "timeout"` | ✓ |
| `error` | `message` | ✓ |

Exactly one terminal event ends every turn (`isTerminalEvent` tells you which ones those are). Unknown event names and malformed payloads decode to `null` — clients skip them, which is what keeps the stream forward-compatible.

### Rendering contract (normative)

What a conforming client MUST do per event. The same text lives as TSDoc on the `ChatStreamEvent` union, so it's in your editor at the point of use.

- **`session_started`** — persist `sessionId` and send it with the next turn request to continue the conversation. A second occurrence with a different id supersedes the first. Not emitted on resumed turns (the client already holds the id it resumed with).
- **`assistant_text`** — render as sanitized GitHub-flavored markdown. Multiple occurrences are separate messages in order, not fragments to concatenate.
- **`assistant_text_delta`** — append `delta` to a scratch buffer for `index` (assistant messages within the turn, counted from 0) and MAY render that buffer as in-progress prose. Discard the buffer when the `assistant_text` for the same index arrives: that event is the transcript message and a fragment buffer is never one, so it MUST NOT be persisted or counted as a replayed message. Fragments are best-effort — they stop at a generative-UI block so its raw markup never precedes the rendered card, and a turn may deliver an `assistant_text` with no preceding fragments at all.
- **`thinking_started`** — the model began a reasoning phase while working on message `index`, at `startedAt` (ms since the epoch). It is sent even when the model shares no text. The phase lasts until the next `thinking`, `thinking_started` or terminal event. Nothing else ends it, because a host may add events of its own meanwhile, such as a delivered steer. It is replayed, so a reattaching client knows how long the phase has run. No two phases of a turn share a `startedAt`.
- **`thinking`** — a completed reasoning phase produced by the model. `text` is empty when the model shares none; `startedAt` and `durationMs` time the phase, and servers before protocol 22 leave them out. Replayable and persistable in stream order relative to prose and tool calls; supersedes any preceding `thinking_delta` fragments. Clients MAY render it as a collapsed expandable reasoning card and MUST NOT treat it as assistant reply prose.
- **`thinking_delta`** — a best-effort fragment of the model's reasoning while working on message `index` (counted from 0, matching `assistant_text_delta`). Never persisted or treated as transcript content; a turn may emit none at all (for example on non-reasoning models). Clients MAY show a live reasoning indicator or a collapsible thought preview, and MUST discard the fragments held when a `thinking`, `thinking_started` or terminal event arrives. Replay holds only the current in-progress reasoning phase.
- **`tool_update`** matches a previous `tool_use` by its positive integer `traceId` within the same turn. Replace the name, summary, details and nested tool names in place. Clear omitted fields. Preserve the original row position on replay. Ignore unknown IDs.
- **`tool_use`** — show at least `name` inline in the transcript, in stream order relative to text (this is the visible tool trace: "Read `api.ts`", "Bash `bun test`"). `summary` is an optional concise description and `details` are optional curated label/value metadata. Task-management calls may also carry `task: { id?, subject?, status? }`, allowing clients to resolve a later update to the earlier task subject. Codex and agy plan updates may carry `plan: { text, status }[]`; clients can render every step while `details` provides the provider-neutral expanded rows. A client MUST preserve every event and its stream order. No tool output is carried — this traces what ran, not results.
- **`question`** — render `options` as selectable choices. The chosen option's label (or a typed free-text reply) is sent **verbatim as the next user turn** — there is no special reply channel. Selecting marks the card answered locally. With `questions` (several questions, or a multi-select one) the card is a form: render every question, take several picks where `multi` is set and a typed answer for any of them, and send all the answers at once as one user turn formatted by `formatQuestionAnswers` (`1. Question → Answer`, `; ` between picks, `(skipped)` for one left). `question` and `options` always hold the first question, so a client that ignores `questions` still renders it.
- **`plan`** — a proposed implementation plan from a plan-mode turn: the body of a `<proposed_plan>` block, lifted by `parseProposedPlan` and stripped from the surrounding prose. Render `planMarkdown` as sanitized GitHub-flavored markdown (like `assistant_text`, it is agent output — unsafe raw HTML and URL schemes must not reach the DOM), ideally as a distinct plan card (`title` is the plan's first heading, for compact headers). Offer the round-trip `PLAN_PROMPT` promises the agent: user feedback is sent as a further plan-mode turn to refine the plan, and an approval sends the plan text back **verbatim** as an implement request outside plan mode — the plan travels in the message, so implementation does not depend on session memory. The event is a transcript message alongside `assistant_text`. Tags rather than a fence, deliberately: plan markdown legitimately contains code fences, and unknown-HTML-dropping markdown renderers keep the raw tag invisible while the plan streams as prose.
- **`controls`** — render each control as an input seeded with its `value` (`slider` → range input with `min`/`max`/`step`, `color` → color picker, `select` → dropdown). On Apply, send an **app-defined message composed from the final values** as the next user turn (carve composes CSS declarations; a simpler app can send `id: value` pairs). Apps may extend the spec with extra fields via the validator seams below — a client that doesn't understand an extension renders the widgets + Apply round-trip and ignores the rest. A panel is retired by the next user message, whatever it is.
- **`view`** — render known catalog components natively in graph order and skip unknown or invalid ones — the rest of the view still renders. The event is a transcript message alongside `assistant_text` (a view's surrounding prose is kept, unlike controls). Inputs bind view-local `$vars`; a Button's `message` template with `{$var}` tokens interpolated is sent verbatim as the next user turn, and `href` Buttons open externally (`noopener`). Views carry no handlers, no expressions, and no executable payloads — the catalog (`VIEW_CATALOG`) is the entire vocabulary, and `VIEW_PROMPT` is generated from it so prompt and validator cannot drift.
- **`view_line`** — one validated component of a view still being written, indexed like `assistant_text_delta`. Clients MAY hydrate a skeleton view from these and MUST discard them when the same message's `view` (or `assistant_text`) arrives — the completed event runs full graph validation, which per-line delivery cannot, so it is the authoritative render. Fragments stay out of the replay buffer; `store.push` accumulates them and `store.replay` hands a late subscriber what it has, exactly like text partials.
- **`html`** — a freeform generated page: the body of an ` ```agent-html ` block, the escape hatch for layouts and interactions the view catalog can't express. Clients MUST render it in a sandboxed frame (never inline in the app document) wired to the postMessage bridge in `html.ts`: the host sends `agent-html:update`/`agent-html:theme` frames in, and validates `agent-html:ready`/`agent-html:height`/`agent-html:send` frames out with `parseHtmlFrameMessage` — a frame runs agent-authored code, so its messages are untrusted input. An `agent-html:send` text is sent verbatim as the next user turn, the freeform twin of a view Button's `message` template. The event is a transcript message alongside `assistant_text`; surrounding prose is kept. Each app writes its own prompt for the emit side, teaching the style-first streaming order, scripts last, and the `AgentBridge.send` API. An empty or oversized block degrades to prose, exactly like a rootless view block.
- **`html_delta`** — a newline-terminated run of completed lines from an html block still being written, indexed like `assistant_text_delta`. Clients MAY append deltas to a scratch document and render it as a growing page (morphing, not re-executing — scripts wait for the completed event), and MUST discard the scratch when the same message's `html` (or `assistant_text`) arrives. Deltas stay out of the replay buffer; `store.push` accumulates them and `store.replay` hands a late subscriber what it has, exactly like text partials.
- **`block_start`** — a block of a kind the host registered (see "Registered block kinds" below) opened in the assistant message still being written. `name` is the kind, the block's fence name. `id` names this one occurrence and is unique within the turn, so two blocks of one kind in a message stay apart; every turn starts again at `block-1`, so a client that keeps blocks across turns keys them by turn and id. `index` counts assistant messages like `assistant_text_delta`. Each id gets one `block_start`, then any number of `block_delta`, then exactly one of `block`, `block_error` or `block_end`, which arrives when its message completes. A turn's terminal event ends every block still open, so clients MUST discard any preview still open when it arrives. Clients MAY show a live preview keyed by `id`. Replayable, and not transcript content by itself.
- **`block_delta`** — a newline-terminated run of completed lines from the open block `id`, verbatim: indentation and blank lines are content. Deltas stop once the body passes its kind's byte cap. Clients MAY append deltas to that block's preview, and MUST discard the preview when the block ends. Deltas stay out of the replay buffer: `store.push` coalesces them per id and `store.replay` hands a late subscriber each open block's body so far. A block may end with no deltas before it.
- **`block`** — a completed block: `content` is the body between the fences, with CRLF read as LF. The event is a transcript message alongside `assistant_text`, which keeps the surrounding prose, and it replaces the preview of the same `id`. The app that registered the kind decides how to render it, and it is agent output, so treat it as untrusted. Like `block_error` and `block_end`, it arrives when its message completes, so clients MUST discard that message's fragments as they do on `assistant_text`.
- **`block_error`** — the block `id` did not complete. `too_large` means its body passed its kind's byte cap: its deltas stop at the line that passed it, and the completed message drops the block from its prose. A kind registered with `overCap: "text"` never sends it: its blocks over the cap end as `block_end`. Clients MUST discard the preview and the message's fragments, and MAY show the failure where the block would have been.
- **`block_end`** — the block `id` stayed text, because it was still open when its message ended, its body was blank, or it passed the cap of a kind registered with `overCap: "text"`. Its raw text is in the message's prose. Clients MUST discard the preview and the message's fragments.
- **`context_usage`** — a context-window usage snapshot; render the latest as a context meter (each occurrence supersedes the last). Show `contextTokens` against `contextWindow` when present, the raw count alone when absent. Counts are provider-reported and may be approximate — clamp the meter at 100% rather than treating overflow as an error.
- **`compaction`** — the agent CLI is compacting the conversation, replacing its history with a summary so the context window has room again. Non-terminal and replayable, and not transcript content. Each attempt has an `id` unique within the turn (every turn starts again at `compaction-1`, so a client that keeps attempts across turns keys them by turn and id) and arrives as `phase: "started"`, then `finished` or `failed` under the same id. A turn that ends first ends the attempt too, so clients MUST close an attempt still open at the turn's terminal event. A `finished` or `failed` may arrive with no `started` before it. `trigger` is `manual` when the user asked for the compaction and `auto` when the CLI decided on it. On `started`, `contextTokens` and `contextWindow` give the context as last measured before compacting; the size after it arrives as a later `context_usage`. `failed` means the attempt ended without compacting, because it failed or the CLI called it off; `error` gives the CLI's reason when it gave one, and the turn may go on. Clients MAY show an open attempt as in progress.
- **`thread_title`** — replace the chat/thread title without adding a transcript message. The host emits it when it names or renames the thread. The event is non-terminal and replayable like every other event, so clients MUST apply a repeated `title` idempotently.
- **`user_message`** — the user steered the running turn: words typed while the agent worked, handed to it mid-turn. Render `text` as a user message at its place in the stream — after the agent output before it, before the output after it — and do not start a new turn for it. `steerId` is the id the sending client minted, so it can retire its optimistic copy when the event arrives; `turnId` names the turn steered and `mode` the app-defined chat mode it runs in. `attachments`, when present, lists the files sent with it (`id`, `name`, `mimeType`, `size`; the bytes stay on the host), and `text` may then be blank. Non-terminal and replayable like every other event.
- **`pending_messages`** — a complete snapshot of what the user sent that still waits on the host, replacing the last: `steer`s the agent hasn't taken yet and messages `queue`d to run as turns of their own once the thread is free, oldest first, each with its `attachments` when it carries files. `revision` only ever rises for a thread, so a client that also reads the list some other way keeps whichever revision is higher. Non-terminal and replayable, and MUST NOT add a transcript message: a steer that lands arrives as its own `user_message`, and a queued message as the next turn's prompt.
- **`background_agent_updated`** — upsert the complete snapshot by `agent.id`, replacing the prior snapshot for that agent. Do not append progress heartbeats as transcript messages. `agent.provider` is a non-blank ID supplied by the host or its backend. Clients can show the ID if they lack a display name for it. Clients on protocol version 17 and earlier skip updates for IDs outside their built-in list. Status is one of `pending`, `running`, `completed`, `failed`, or `interrupted`. The snapshot can also carry spawn correlation, progress, summaries, errors, and timestamps.
- **`mcp_status`** — a complete snapshot of every MCP server, replacing the last. Non-terminal and replayable. Clients MAY show it, and MUST NOT add a transcript message for it.
- **`mcp_elicitation`** — an MCP server needs the user's input and its tool call is waiting. Non-terminal and replayable, and not transcript content. A client that supports it renders the request and answers through the host's own API, quoting `request.id`; the request stays open until a matching `mcp_elicitation_resolved` or the end of the turn. A client that doesn't MAY ignore it, in which case the host's timeout ends the wait. Open `url` only with the user's consent, showing its host, because the server chose it. The answer never appears in the stream.
- **`mcp_elicitation_resolved`** — request `id` is over, however it ended. Clients MUST retire it.
- **`media`** — media files sent by the agent or host. Each attachment carries `id`, `name`, `mimeType`, `size`, and optional `alt`, `width`, and `height`; the bytes stay on the host's attachment route. Render `caption`, when present, below the media. `name`, `alt`, and `caption` are agent-supplied text, so treat them as untrusted like `block`. Non-terminal and replayable; like `tool_use`, a reconnecting client replays buffered `media` events ahead of any unfinished message's text deltas.
- **`stderr`** — diagnostic channel; MAY be ignored or surfaced in a collapsed log. Never render as assistant prose.
- **`done`** — the turn completed; `exitCode` 0 is success.
- **`aborted`** — killed before completing. Render `user` (deliberate cancel) and `timeout` (wall-clock limit) differently; absent reason means treat as `user`.
- **`error`** — the turn failed; `message` is human-readable and safe to show.

### Recommended tool-call presentation (non-normative)

The wire contract ends at the information carried by each `tool_use` event and its position in the stream. The following guidance helps clients present that information consistently without making a particular web, native, terminal, or bot layout part of the protocol:

- Keep `name` visible in the compact transcript trace. A collapsed client may omit `summary`, then reveal the summary or `details` once when expanded. Avoid repeating the same information in both the compact trace and expanded content; on narrow screens, stacking each detail label above its value is usually easier to scan than a two-column layout.
- A client MAY visually group consecutive `tool_use` events with the same `name` into a compact bundle such as `Read ×3`. The expansion should still expose every call's own summary or details. Grouping stops at any intervening event, including assistant text or a different tool call; clients should not reorder or merge non-consecutive events.
- Visual grouping is only a presentation heuristic. It does not imply semantic batching or parallel execution, and the client MUST preserve every event and its stream order in its underlying transcript state.
- Icon selection, colors, pill geometry, spacing, collapsed defaults, breakpoints, and animation remain Layer 3 application concerns.

If consumers eventually need to distinguish an intentional batch or a set of parallel calls, add an optional group identifier through a versioned protocol change rather than inferring that meaning from adjacency or matching names.

### Reconnect / replay

An in-flight turn is rebuilt by replaying its buffered events from the start and then continuing live — the server's turn store keeps the buffer (see `createTaskStore`), and a reattach endpoint writes `store.replay(task)` before subscribing. Because replay and live events are the same union in the same order, a client needs no special reattach rendering path: process events identically either way. Completed turns stay reattachable for a TTL so a refresh just after `done` still sees the terminal event.

The fragment events — `assistant_text_delta`, `thinking_delta`, `view_line`, `html_delta` and `block_delta` — are kept **out** of that buffer. Buffering a fragment per token would make every reattach replay thousands of frames to rebuild content the eventual completed event supersedes anyway. `store.push` sorts each event itself: fragments are accumulated per message index, and a block's deltas per block id, while everything else is buffered, `block_start` included. `store.replay(task)` returns the buffer followed by everything accumulated so far in compact form: for each in-flight message, by index, one `assistant_text_delta` with its text, its `view_line` events, one `html_delta` with its html, and one `block_delta` per open block with its body so far, then one `thinking_delta` with the text of the reasoning phase under way. Only `thinking`, the next `thinking_started` and the terminal event drop that text, so a reattaching client gets all of the current phase. A completed message drops its fragments. `block`, `block_error` and `block_end` arrive when their message completes, so each drops that message's fragments and its own block's deltas. The turn's terminal event drops every fragment still held, so nothing replays after it. Appending those to empty scratch buffers lands the reattaching client exactly where a continuously-connected one already is, so both still run one code path.

## SSE codec

Server side, one typed event becomes one wire frame:

```ts
import { encodeChatEvent } from "agent-chat-protocol";
res.write(encodeChatEvent({ type: "assistant_text", text: "hi" }));
// event: assistant_text\ndata: {"text":"hi"}\n\n
```

Client side, either drive the whole response:

```ts
import { consumeSseResponse } from "agent-chat-protocol";
await consumeSseResponse(await fetch("/chat", init), (ev) => render(ev));
```

or run the primitives yourself (`parseSseBuffer` for framing, `mapSseToChatEvent` for validation) if you manage the reader loop.

Wire notes: the SSE `event:` name is the union's `type`; the `data:` payload is the rest of the variant — except `controls` and `view`, whose specs **are** the payload (not wrapped in `{spec}`).

## Generative UI

The agent emits interactive widgets by ending a message with a fenced block. Both sides of that grammar live here so they can't drift:

**Emit side** — append the question prompt section to your system prompt (Claude and agy `appendSystemPrompt`, Codex `developerInstructions`):

```ts
import { QUESTION_PROMPT, CONTROLS_BLOCK_NAME } from "agent-chat-protocol";
```

Controls emission guidance is **app-authored**: what the controls tune is an app concern (carve's is CSS), so each app writes its own controls prompt section, using `CONTROLS_BLOCK_NAME` as the fence and the core widget schema this package validates.

Three mode prompt sections ship alongside the grammar prompts: `PLAN_PROMPT` teaches a plan-mode turn to research read-only and deliver a `<proposed_plan>` block, `CHAT_PROMPT` teaches a chat-mode turn that can read, search, and run commands but not edit files, and `BUILD_PROMPT` tells a full-access turn that limits from earlier turns' modes are over. All are written for headless CLI turns on any provider; the host supplies the matching enforcement (Claude permission modes, hooks, and sandbox settings; a Codex turn sandbox; agy has no read-only turn of its own, so a host combines its `mode`, which includes `plan`, with `onPermissionRequest`). `CHAT_PROMPT` tells the agent to ask with a question block, so send `QUESTION_PROMPT` with it.

**Parse side** — the bridge does this for you; standalone:

```ts
import { parseQuestionBlock, parseControlsBlock } from "agent-chat-protocol";
```

A question block holds one question, `{"question", "options", "multi"?}`, or a list of them, `{"questions": [...]}`, with no limit on how many. Any invalid question leaves the whole block as text. The shape of a CLI's own question tool is read too: an option written as `{"label", "description"}` becomes its label, and `multiple` or `multiSelect` counts as `multi`.

The built-in fence names are `agent-question`, `agent-controls`, `agent-view` and `agent-html`; a host can add its own (see "Registered block kinds" below). A block ends at the first line holding only ```` ``` ````; question, controls and view blocks also end at a `}` followed by ```` ``` ```` at the end of a line. Malformed blocks are left in the prose as plain text — a slightly raw message beats a dropped one. A valid controls block suppresses its surrounding prose entirely (the panel is the message).

The core controls schema (`ControlsSpec`) is `{ title?, controls }` — the widgets only — validated defensively (bounded counts and lengths, clamped slider values, duplicate-id rejection). `validateControls` returns the canonical core spec or `null`, ignoring unknown fields.

**App extensions** — an app can carry extra fields on the block (carve layers CSS style bindings and scopes) through three seams, all defaulting to the core validator:

- `parseControlsBlock(raw, validate)` — a custom validator lifts the extended spec; when it rejects, the block stays in the prose as plain text.
- `createChatEventBridge(emit, { controlsValidator })` — same, server side.
- `consumeSseResponse(res, onEvent, { mapEvent })` — client side; the default mapper canonicalizes controls to the core spec, dropping extension fields, which is exactly what a client that doesn't understand the extension should see.

## Server bridge

Turn the runner's callbacks into events, buffer them for reattach, and stream:

```ts
import { runClaude } from "agent-cli-runner";
import { createChatEventBridge, createTaskStore } from "agent-chat-protocol/server";
import { encodeChatEvent, isTerminalEvent } from "agent-chat-protocol";

const store = createTaskStore();

async function runTurn(turnId: string, prompt: string, sessionId?: string) {
  const task = store.create(turnId);
  // push keeps fragments out of the replay buffer (see "Reconnect / replay"
  // above) and buffers everything else.
  const bridge = createChatEventBridge((ev) => store.push(task, ev), {
    ...(sessionId ? {} : { presetSessionId: crypto.randomUUID() }),
    // Optional: formatToolUse(info) overrides summary/details for domain tools.
  });
  try {
    const result = await runClaude({
      prompt,
      cwd: process.cwd(),
      signal: task.abort.signal,
      ...(sessionId ? { resumeSessionId: sessionId } : {}),
      ...bridge.callbacks,
    });
    bridge.finish(result);
  } catch (err) {
    bridge.fail(err);
  } finally {
    store.complete(task);
  }
}

// Streaming a (re)attached client: replay the buffer and the accumulated
// fragments, then subscribe — push is synchronous, so done in one tick there
// is no gap.
function stream(task, write: (chunk: string) => void) {
  for (const ev of store.replay(task)) write(encodeChatEvent(ev));
  if (task.done) return;
  const unsub = store.subscribe(task, (ev) => {
    write(encodeChatEvent(ev));
    if (isTerminalEvent(ev)) unsub();
  });
}
```

`bridge.fail` maps the runner's failures onto the contract: `AbortError` → `aborted (user)`, `TimeoutError` → `aborted (timeout)`, anything else → `error`.

### Registered block kinds

A host can add block kinds of its own beside the built-in ones. Each kind is a fence name and a cap on its body in UTF-8 bytes:

```ts
const bridge = createChatEventBridge(emit, {
  blocks: [{ name: "agent-chart", maxBytes: 65_536 }],
});
```

The bridge streams every ` ```agent-chart ` block as `block_start` and `block_delta` under an id of its own, and ends every block of a message when that message completes:

- A block that closes becomes a `block` event and leaves the prose. Prose resumes after it, and a message can hold any number of blocks.
- A block whose body passes `maxBytes` is cut off. The stream sends none of its lines from the one that passes the cap. By default the block ends as `block_error` and the completed message drops it from its prose. A kind registered with `overCap: "text"` keeps such a block in the prose instead, as a block left open is kept, and ends it as `block_end` with `as: "text"`: A host that registers agent-html this way keeps the built-in page path's behaviour for a page over the cap: what the agent wrote stays in the message. The streamer and the completed-message reader measure the same body, as written, so a block the stream cut off is also too large when its message completes.
- A block within its cap that is still open when its message ends, or that has a blank body, stays in the prose, as an agent-html page does. The bridge sends `block_end` with `as: "text"` so a live preview clears.
- A fence that no kind names stays prose, as before.

A bridge with registered kinds reads each completed message by ownership: one scan of the original text, line by line as the streamer reads it, decides which block owns each span, and each parser then reads only its own span. A fence or a plan tag inside a block's body, whether the block is registered, built in, or the plan, belongs to that body and is not read as a block of its own. The plan owns its lines from its first opening tag to its closing tag, or to the end of the message when it never closes, as the streamer reads it. It becomes a plan card only when it closes and holds a plan; otherwise it stays in the prose with every fence inside it. Bodies are measured and lifted as written, and blank lines in the prose, LF or CRLF, are collapsed once, after every block is out. A registered block that follows a question, controls, view or html block in the same message arrives when the message completes, with no deltas before it, since the stream stops at the built-in block.

`builtinHtml` (default `true`) keeps agent-html on the built-in path, as `html` and `html_delta`. With `builtinHtml: false`, agent-html is an ordinary fence: register it in `blocks` to stream pages as blocks, or leave it out to keep them as text. The bridge throws on a kind that shares a name with a built-in one, a name given twice, a name with whitespace or a backtick, or a cap that isn't a positive whole number.

With no `blocks`, the bridge keeps the reader it had before registered kinds: each built-in parser in turn, on the text the one before it left. With no `blocks` and `builtinHtml` left at its default, it emits the same events as 0.10.1, apart from the `protocolVersion` on `session_started`. A bridge checks its registrations before it announces a preset session id, so a bad one throws with nothing emitted.

## Thread titles

`createThreadTitleGenerator` provides one shared, opt-in policy for apps that
use the Claude Code, Codex, agy and OpenCode CLI stack: Claude uses `haiku`, Codex uses
`gpt-5.6-luna`, agy uses `gemini-4-hydrogen`, and OpenCode uses `default`, the model OpenCode itself is set to. Every run asks for low effort, in an
isolated run. The helper owns the
prompt, bounded input, normalization, and heuristic fallback; the app injects
its runner so this package never starts a process or triggers billable work by
itself.

A thread is named once and then left alone, the way ChatGPT and Claude title
their chats:

1. Show `fallbackChatTitle(firstMessage)` immediately.
2. On the first turn only, call `mode: "initial"` with the first request. The
   model returns a short sentence-case title and `needsRefinement`, which is
   true only when the request alone cannot reveal its subject ("fix this", a
   bare link, an unexplained image).
3. If it needed refinement (or generation failed), call `mode: "update"` once
   after the first reply, with that reply as context.
4. Never retitle on later turns. A user's own rename is final; an explicit
   "regenerate title" action calls `mode: "update"` again.

```ts
import { createThreadTitleGenerator } from "agent-chat-protocol/server";

const generateTitle = createThreadTitleGenerator({
  run: (request) => runAgent({
    ...request,
    cwd: temporaryDirectory,
    continueConversation: false,
  }),
});

const first = await generateTitle({
  mode: "initial",
  provider: "claude",
  prompt: firstUserMessage,
  attachmentNames: ["checkout.png"],
  signal,
});

// Later, once — or when the user asks for a new title:
const refined = await generateTitle({
  mode: "update",
  provider: "claude",
  currentTitle: storedTitle,
  firstPrompt: firstUserMessage,
  recentMessages: toChatTitleMessages(transcript),
  signal,
});
```

`update` keeps the current title, returned exactly as given, when it is still
accurate — unless `reason: "user"` says the user asked for a new one, in which
case the model is told to find a different title. A failed, malformed, or placeholder answer ("Title", "New thread")
returns the current title (or the first-line fallback) with
`source: "fallback"`; persist nothing in that case. Cancellation is propagated
to the caller. The generator keeps no state between calls, so a host emits a
plain `threadTitleEvent({ title })` when it stores a new title.

The bounds the prompt budgets against are exported, so a host that stores a
title or derives an offline one stays in step instead of re-deriving them:
`normalizeChatTitle` and `truncateChatTitle` (`CHAT_TITLE_MAX_LENGTH`, cutting
without splitting a surrogate pair), and `fallbackChatTitle`. `toChatTitleMessages`
projects a host transcript onto `recentMessages` — the last
`CHAT_TITLE_RECENT_MESSAGE_LIMIT` messages carrying text, oldest first, every
non-user role folded into `assistant`. Hosts choose the text for their own
message kinds (a plan contributes its markdown) and pass `{role, text}` pairs.

## Design constraints

- **Types + functions, not a framework.** No view layer ships here; rendering is Layer 3, per app.
- **One runtime dependency: `zod`**, used for spec validation in both entries. `agent-cli-runner` is a (type-only) peer of the server entry.
- **Provider-neutral wire contract.** Stream events carry no Claude-, Codex-, agy- or OpenCode-specific shape. The optional server title helper deliberately centralizes the shared CLI model policy behind an injected runner.
- **Strict ESM**, built with tsdown; `dist/` committed for `github:` installs.

## Migrating to 0.9.0

0.9.0 is protocol version 15 and removes the API that was deprecated or kept for migration:

- `store.pushPartial`, `store.pushViewLine` and `store.pushHtmlDelta`: call `store.push`, which routes fragments itself.
- `store.pendingPartials`, `store.pendingViewLines` and `store.pendingHtmlDeltas`, and reading `task.events` before them: call `store.replay(task)`. It groups fragments by message (text, then view lines, then html) instead of by kind.
- `TurnTask` keeps only `id`, `events`, `done` and `abort`, all read-only. `partials`, `viewPartials`, `htmlPartials`, `subscribers` and `cleanupTimer` are private to the store.
- `createChatTitleGenerator`, with its `ChatTitleInput`, `ChatTitleResult` and `previousPrompts`: use `createThreadTitleGenerator`.
- `threadTitleSnapshotEvent`: use `threadTitleEvent({ title })`.
- The `thread_title` fields `overarchingTask` and `pivotCandidate`: removed. A client decoding an older server's event reads the title alone.
- `normalizeTaskSummary` and `CHAT_TITLE_TASK_MAX_LENGTH`: removed.
- The `carve-question` and `carve-controls` fences, and `LEGACY_QUESTION_BLOCK_NAME` / `LEGACY_CONTROLS_BLOCK_NAME`: agents must emit `agent-question` and `agent-controls`.
- A decoded `question` event now follows the question block's own rules, for the first question and for each entry of `questions`. The question is trimmed, and a blank one or one over 500 characters rejects the event. Options are trimmed, de-duplicated and capped at 8; non-string, blank and over-500-character options are skipped. A non-boolean `multi` rejects the event, and `multi: false` decodes as absent. A `questions` list that breaks these rules is dropped, and the event keeps its first question.

## Development

```sh
bun install
bun run test        # vitest (plain `bun test` runs Bun's own runner instead)
bun run typecheck   # tsc --noEmit
bun run build       # tsdown → dist/
```
