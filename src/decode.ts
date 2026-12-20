/**
 * Wire decoding: validates a decoded SSE frame back into the typed
 * {@link ChatStreamEvent} union. Unknown event names and malformed payloads
 * map to null, so clients skip them and the stream stays forward-compatible.
 *
 * One decoder per event type, in a table the compiler checks for
 * completeness: a variant added to the union without a decoder here is a type
 * error, not a frame every client silently drops.
 */

import type {
  AttachmentRef,
  BackgroundAgent,
  BackgroundAgentProgress,
  BackgroundAgentStatus,
  BlockErrorReason,
  ChatEventOf,
  ChatStreamEvent,
  CompactionPhase,
  CompactionTrigger,
  McpElicitation,
  McpElicitationAction,
  McpServerStatus,
  MediaAttachment,
  PendingMessage,
  AbortReason,
  ToolCallDetail,
  ToolPlanItem,
  ToolTaskMetadata,
} from "./events";
import { validateQuestionItem, validateQuestionList } from "./question";
import { validateControls } from "./controls";
import { validateViewComponent, validateViewSpec } from "./view";
import type { SseEvent } from "./sse";
import {
  definedProps,
  hasOwn,
  hasText,
  isFiniteNumber,
  isIndex,
  isNonEmptyString,
  isPositiveIndex,
  isRecord,
  memberOf,
} from "./guards";

type EventType = ChatStreamEvent["type"];
type Payload = Record<string, unknown>;

const isBackgroundAgentStatus = memberOf<BackgroundAgentStatus>({
  pending: true,
  running: true,
  completed: true,
  failed: true,
  interrupted: true,
});
const isMcpServerState = memberOf<McpServerStatus["status"]>({
  connecting: true,
  connected: true,
  failed: true,
  "needs-auth": true,
  disabled: true,
});
const isElicitationAction = memberOf<McpElicitationAction>({ accept: true, decline: true, cancel: true });
const isPendingKind = memberOf<PendingMessage["kind"]>({ steer: true, queue: true });
const isAbortReason = memberOf<AbortReason>({ user: true, timeout: true });
const isCompactionPhase = memberOf<CompactionPhase>({ started: true, finished: true, failed: true });
const isCompactionTrigger = memberOf<CompactionTrigger>({ manual: true, auto: true });
const isBlockErrorReason = memberOf<BlockErrorReason>({ too_large: true });
const isBlockEndForm = memberOf<ChatEventOf<"block_end">["as"]>({ text: true });

function toolFields({ summary, details, nestedToolNames }: Payload) {
  return definedProps({
    summary: typeof summary === "string" ? summary : undefined,
    details: isToolCallDetails(details) ? details : undefined,
    nestedToolNames: Array.isArray(nestedToolNames) && nestedToolNames.every(hasText) ? nestedToolNames : undefined,
  });
}

const DECODERS: { [K in EventType]: (d: Payload) => ChatEventOf<K> | null } = {
  session_started: ({ sessionId, protocolVersion }) => {
    if (typeof sessionId !== "string") return null;
    return {
      type: "session_started",
      sessionId,
      ...(typeof protocolVersion === "number" ? { protocolVersion } : {}),
    };
  },
  assistant_text: ({ text }) =>
    typeof text === "string" ? { type: "assistant_text", text } : null,
  assistant_text_delta: ({ index, delta }) =>
    isIndex(index) && typeof delta === "string"
      ? { type: "assistant_text_delta", index, delta }
      : null,
  thinking_started: ({ index, startedAt }) =>
    isIndex(index) && isFiniteNumber(startedAt)
      ? { type: "thinking_started", index, startedAt }
      : null,
  thinking: ({ text, startedAt, durationMs }) =>
    typeof text === "string"
      ? {
          type: "thinking",
          text,
          ...(isFiniteNumber(startedAt) ? { startedAt } : {}),
          ...(isFiniteNumber(durationMs) && durationMs >= 0 ? { durationMs } : {}),
        }
      : null,
  thinking_delta: ({ index, delta }) =>
    isIndex(index) && typeof delta === "string"
      ? { type: "thinking_delta", index, delta }
      : null,
  tool_use: ({ name, traceId, task, plan, ...rest }) => {
    if (typeof name !== "string") return null;
    return {
      type: "tool_use",
      name,
      ...toolFields(rest),
      ...definedProps({
        traceId: isPositiveIndex(traceId) ? traceId : undefined,
        task: decodeToolTask(task),
        plan: toolPlanItems(plan),
      }),
    };
  },
  tool_update: ({ traceId, name, ...rest }) => isPositiveIndex(traceId) && hasText(name)
    ? { type: "tool_update", traceId, name, ...toolFields(rest) }
    : null,
  question: (d) => {
    // The question block's own rules: the first question must hold, and a
    // malformed `questions` list is dropped while the question is kept.
    const first = validateQuestionItem(d);
    if (!first) return null;
    const questions = validateQuestionList(d.questions);
    return { type: "question", ...first, ...(questions ? { questions } : {}) };
  },
  plan: ({ planMarkdown, title }) =>
    hasText(planMarkdown)
      ? { type: "plan", planMarkdown, title: typeof title === "string" ? title : null }
      : null,
  controls: (d) => {
    const spec = validateControls(d);
    return spec ? { type: "controls", spec } : null;
  },
  view: (d) => {
    const spec = validateViewSpec(d);
    return spec ? { type: "view", spec } : null;
  },
  view_line: ({ index, component }) => {
    if (!isIndex(index)) return null;
    const valid = validateViewComponent(component);
    return valid ? { type: "view_line", index, component: valid } : null;
  },
  html: ({ content }) => (typeof content === "string" ? { type: "html", content } : null),
  html_delta: ({ index, delta }) =>
    isIndex(index) && typeof delta === "string" ? { type: "html_delta", index, delta } : null,
  block_start: ({ id, name, index }) =>
    isNonEmptyString(id) && isNonEmptyString(name) && isIndex(index)
      ? { type: "block_start", id, name, index }
      : null,
  block_delta: ({ id, delta }) =>
    isNonEmptyString(id) && typeof delta === "string" ? { type: "block_delta", id, delta } : null,
  block: ({ id, name, content }) =>
    isNonEmptyString(id) && isNonEmptyString(name) && typeof content === "string"
      ? { type: "block", id, name, content }
      : null,
  block_error: ({ id, reason }) =>
    isNonEmptyString(id) && isBlockErrorReason(reason) ? { type: "block_error", id, reason } : null,
  block_end: ({ id, as }) =>
    isNonEmptyString(id) && isBlockEndForm(as) ? { type: "block_end", id, as } : null,
  context_usage: ({ contextTokens, contextWindow, model }) => {
    if (!isIndex(contextTokens)) return null;
    return {
      type: "context_usage",
      contextTokens,
      ...definedProps({
        contextWindow: isIndex(contextWindow) && contextWindow > 0 ? contextWindow : undefined,
        model: hasText(model) ? model : undefined,
      }),
    };
  },
  compaction: ({ id, phase, trigger, contextTokens, contextWindow, error }) => {
    if (!isNonEmptyString(id) || !isCompactionPhase(phase) || !isCompactionTrigger(trigger)) return null;
    // A size or reason it can't read drops that field alone, as context_usage does: losing the whole event could leave an attempt open.
    return {
      type: "compaction",
      id,
      phase,
      trigger,
      ...definedProps({
        contextTokens: isIndex(contextTokens) ? contextTokens : undefined,
        contextWindow: isIndex(contextWindow) && contextWindow > 0 ? contextWindow : undefined,
        error: hasText(error) ? error : undefined,
      }),
    };
  },
  // Fields an older server added (overarchingTask, pivotCandidate) are ignored.
  thread_title: ({ title }) => (hasText(title) ? { type: "thread_title", title } : null),
  background_agent_updated: ({ agent }) => {
    const valid = backgroundAgent(agent);
    return valid ? { type: "background_agent_updated", agent: valid } : null;
  },
  mcp_status: ({ servers }) => {
    const valid = listOf(servers, mcpServerStatus);
    return valid ? { type: "mcp_status", servers: valid } : null;
  },
  mcp_elicitation: ({ request }) => {
    const valid = mcpElicitation(request);
    return valid ? { type: "mcp_elicitation", request: valid } : null;
  },
  mcp_elicitation_resolved: ({ id, action }) =>
    isNonEmptyString(id) && isElicitationAction(action)
      ? { type: "mcp_elicitation_resolved", id, action }
      : null,
  pending_messages: ({ revision, messages }) => {
    if (!isIndex(revision)) return null;
    const valid = listOf(messages, pendingMessage);
    return valid ? { type: "pending_messages", revision, messages: valid } : null;
  },
  user_message: ({ text, steerId, turnId, mode, ts, attachments: rawAttachments }) => {
    const attachments = attachmentRefs(rawAttachments);
    if (attachments === null || typeof text !== "string") return null;
    // Words, files, or both: a steer of files alone has no text.
    if (text.trim() === "" && attachments.length === 0) return null;
    if (!isNonEmptyString(steerId) || !isNonEmptyString(turnId)) return null;
    if (typeof mode !== "string" || !isFiniteNumber(ts)) return null;
    return {
      type: "user_message",
      text,
      steerId,
      turnId,
      mode,
      ts,
      ...(attachments.length > 0 ? { attachments } : {}),
    };
  },
  media: ({ attachments: rawAttachments, caption }) => {
    const attachments = listOf(rawAttachments, mediaAttachment);
    if (!attachments || attachments.length === 0) return null;
    if (caption !== undefined && typeof caption !== "string") return null;
    return {
      type: "media",
      attachments,
      ...(caption !== undefined && caption !== "" ? { caption } : {}),
    };
  },
  stderr: ({ chunk }) => (typeof chunk === "string" ? { type: "stderr", chunk } : null),
  done: ({ exitCode }) => ({
    type: "done",
    exitCode: typeof exitCode === "number" ? exitCode : -1,
  }),
  aborted: ({ reason }) => ({
    type: "aborted",
    ...(isAbortReason(reason) ? { reason } : {}),
  }),
  error: ({ message }) => ({
    type: "error",
    message: typeof message === "string" ? message : "unknown error",
  }),
};

/**
 * Validates a decoded SSE frame into the typed event union. Returns null for
 * unknown event names and malformed payloads; clients skip those frames.
 */
export function mapSseToChatEvent(ev: SseEvent): ChatStreamEvent | null {
  // A string, and an own key: an event named "constructor" must not reach
  // Object(), and a caller's ["done"] must not coerce to "done".
  if (typeof ev.event !== "string" || !hasOwn(DECODERS, ev.event)) return null;
  const decode = DECODERS[ev.event as EventType] as (d: Payload) => ChatStreamEvent | null;
  // A payload that isn't an object reads as having no fields.
  const data = typeof ev.data === "object" && ev.data !== null ? (ev.data as Payload) : {};
  return decode(data);
}

/** Every entry parsed, or null when the value isn't an array or any entry is
 * malformed: a list is accepted whole or not at all. */
function listOf<T>(value: unknown, parse: (entry: unknown) => T | null): T[] | null {
  if (!Array.isArray(value)) return null;
  const out: T[] = [];
  for (const entry of value) {
    const parsed = parse(entry);
    if (parsed === null) return null;
    out.push(parsed);
  }
  return out;
}

/**
 * Reads optional fields off a record. Absent and `null` both read as absent;
 * a present value the guard rejects reads as absent too but clears `ok`, so
 * the caller can reject the whole payload once at the end. Free text is
 * looser: a blank string carries nothing, so it reads as absent without
 * costing the payload (the runner forwards a CLI's empty strings as they are).
 */
function optionalFields(record: Payload) {
  let ok = true;
  const parse = <T>(key: string, parser: (value: unknown) => T | null): T | undefined => {
    const value = record[key];
    if (value === undefined || value === null) return undefined;
    const parsed = parser(value);
    if (parsed !== null) return parsed;
    ok = false;
    return undefined;
  };
  return {
    get ok(): boolean {
      return ok;
    },
    parse,
    get: <T>(key: string, guard: (value: unknown) => value is T): T | undefined =>
      parse(key, (value) => (guard(value) ? value : null)),
    /** Optional free text. Absent, null, "" and whitespace-only read as absent;
     * a non-string still clears `ok`, as every other malformed field does. */
    text: (key: string): string | undefined => {
      const value = record[key];
      if (value === undefined || value === null) return undefined;
      if (typeof value !== "string") {
        ok = false;
        return undefined;
      }
      return value.trim() === "" ? undefined : value;
    },
  };
}

function backgroundAgentProgress(value: unknown): BackgroundAgentProgress | null {
  if (!isRecord(value)) return null;
  const fields = optionalFields(value);
  const progress = definedProps({
    totalTokens: fields.get("totalTokens", isIndex),
    toolUses: fields.get("toolUses", isIndex),
    durationMs: fields.get("durationMs", isIndex),
    lastToolName: fields.text("lastToolName"),
  });
  return fields.ok ? progress : null;
}

function backgroundAgent(value: unknown): BackgroundAgent | null {
  if (!isRecord(value)) return null;
  const { id, provider, status, startedAt, updatedAt } = value;
  if (!hasText(id) || !hasText(provider) || !isBackgroundAgentStatus(status)) return null;
  if (!isIndex(startedAt) || !isIndex(updatedAt)) return null;

  const fields = optionalFields(value);
  const optional = definedProps({
    parentToolCallId: fields.text("parentToolCallId"),
    description: fields.text("description"),
    agentType: fields.text("agentType"),
    summary: fields.text("summary"),
    error: fields.text("error"),
    progress: fields.parse("progress", backgroundAgentProgress),
    endedAt: fields.get("endedAt", isIndex),
  });
  if (!fields.ok) return null;
  return { id, provider, status, startedAt, updatedAt, ...optional };
}

function pendingMessage(entry: unknown): PendingMessage | null {
  if (!isRecord(entry)) return null;
  const { id, kind, text, mode, ts, from } = entry;
  const attachments = attachmentRefs(entry.attachments);
  if (attachments === null || !isNonEmptyString(id) || !isPendingKind(kind)) return null;
  if (typeof text !== "string" || typeof mode !== "string" || !isFiniteNumber(ts)) return null;
  const sender = from === undefined ? undefined : pendingSender(from);
  if (sender === null) return null;
  return {
    id,
    kind,
    text,
    mode,
    ts,
    ...(sender ? { from: sender } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
  };
}

function pendingSender(value: unknown): NonNullable<PendingMessage["from"]> | null {
  if (!isRecord(value)) return null;
  const { threadId, title, machineId, machineName } = value;
  if (!isNonEmptyString(threadId) || typeof title !== "string") return null;
  if (machineId !== undefined && typeof machineId !== "string") return null;
  if (machineName !== undefined && typeof machineName !== "string") return null;
  return { threadId, title, ...definedProps({ machineId, machineName }) };
}

/** A message's files: none when absent, null when any is malformed. */
function attachmentRefs(value: unknown): AttachmentRef[] | null {
  return value === undefined ? [] : listOf(value, attachmentRef);
}

function attachmentRef(entry: unknown): AttachmentRef | null {
  if (!isRecord(entry)) return null;
  const { id, name, mimeType, size } = entry;
  if (!isNonEmptyString(id) || !isNonEmptyString(name) || !isNonEmptyString(mimeType)) return null;
  return isIndex(size) ? { id, name, mimeType, size } : null;
}

function mediaAttachment(entry: unknown): MediaAttachment | null {
  const base = attachmentRef(entry);
  if (!base || !isRecord(entry)) return null;
  const { alt, width, height } = entry;
  if (alt !== undefined && typeof alt !== "string") return null;
  if (width !== undefined && !isPositiveIndex(width)) return null;
  if (height !== undefined && !isPositiveIndex(height)) return null;
  return {
    ...base,
    ...definedProps({
      alt: alt !== undefined && alt !== "" ? alt : undefined,
      width,
      height,
    }),
  };
}

function mcpServerStatus(entry: unknown): McpServerStatus | null {
  if (!isRecord(entry)) return null;
  const { name, status, error } = entry;
  if (!isNonEmptyString(name) || !isMcpServerState(status)) return null;
  if (error !== undefined && typeof error !== "string") return null;
  return { name, status, ...(error ? { error } : {}) };
}

function mcpElicitation(value: unknown): McpElicitation | null {
  if (!isRecord(value)) return null;
  const { id, serverName, message, mode, requestedSchema, url } = value;
  if (!isNonEmptyString(id) || !isNonEmptyString(serverName)) return null;
  if (typeof message !== "string") return null;
  if (mode === "form") {
    return isRecord(requestedSchema)
      ? { id, serverName, message, mode, requestedSchema }
      : null;
  }
  if (mode === "url") {
    return isNonEmptyString(url) ? { id, serverName, message, mode, url } : null;
  }
  return null;
}

function toolPlanItems(value: unknown): ToolPlanItem[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  return listOf(value, toolPlanItem) ?? undefined;
}

function toolPlanItem(item: unknown): ToolPlanItem | null {
  if (!isRecord(item)) return null;
  const { text, status } = item;
  return hasText(text) && hasText(status) ? { text, status } : null;
}

function decodeToolTask(value: unknown): ToolTaskMetadata | undefined {
  if (!isRecord(value)) return undefined;
  const textOf = (candidate: unknown): string | undefined =>
    hasText(candidate) ? candidate : undefined;
  const task = definedProps({
    id: textOf(value.id),
    subject: textOf(value.subject),
    status: textOf(value.status),
  });
  return Object.keys(task).length > 0 ? task : undefined;
}

function isToolCallDetails(value: unknown): value is ToolCallDetail[] {
  return Array.isArray(value) && value.every((item) =>
    isRecord(item) && typeof item.label === "string" && typeof item.value === "string");
}
