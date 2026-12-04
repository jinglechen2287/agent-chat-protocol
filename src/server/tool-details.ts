/**
 * Projects a runner-reported tool invocation down to the small label/value
 * pairs a transcript should retain — the payload of a `tool_use` event's
 * `details`. Intentionally excludes edit bodies, command output, and other
 * potentially large payloads.
 */

import type { ToolUseInfo } from "agent-cli-runner";
import type { ToolCallDetail, ToolTaskMetadata } from "../events";
import { definedProps, hasOwn, isRecord } from "../guards";

function text(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function detail(label: string, value: unknown): ToolCallDetail | undefined {
  const normalized = text(value);
  return normalized ? { label, value: normalized } : undefined;
}

function displayStatus(value: unknown): string | undefined {
  const status = text(value)?.replace(/_/g, " ");
  return status ? status.charAt(0).toUpperCase() + status.slice(1) : undefined;
}

/** Extracts the stable task identity that clients use to correlate task calls. */
export function toolTaskMetadata(info: ToolUseInfo): ToolTaskMetadata | undefined {
  if (info.name !== "TaskCreate" && info.name !== "TaskUpdate") return undefined;
  const input = info.input;
  if (!input) return undefined;
  const task = definedProps({
    id: text(input.taskId),
    subject: text(input.subject),
    status: text(input.status),
  });
  return Object.keys(task).length > 0 ? task : undefined;
}

function fileChangeLabel(kind: unknown): string {
  switch (kind) {
    case "update":
    case "modify":
    case "modified":
      return "Modified file";
    case "add":
    case "create":
    case "added":
      return "Added file";
    case "delete":
    case "deleted":
      return "Deleted file";
    default:
      return "File";
  }
}

function codexFileChanges(input: Record<string, unknown>): ToolCallDetail[] {
  if (
    (input.type !== "file_change" && input.type !== "fileChange")
    || !Array.isArray(input.changes)
  ) return [];
  const details: ToolCallDetail[] = [];
  for (const change of input.changes) {
    if (!isRecord(change)) continue;
    const file = detail(fileChangeLabel(change.kind), change.path);
    if (file) details.push(file);
  }
  return details;
}

/** One detail row: its label and how to read its value off the tool input. */
type Field = readonly [label: string, read: (input: Record<string, unknown>) => unknown];

/** A row read straight from one input key. */
const key = (label: string, name: string): Field => [label, (input) => input[name]];

/** A row read from the first of `names` that holds text: a blank or
 * non-string value falls through to the next name. */
const firstKey = (label: string, ...names: string[]): Field =>
  [label, (input) => names.map((name) => text(input[name])).find((value) => value !== undefined)];

/** What the transcript keeps for a tool: its rows, and the label its summary
 * gets when no row has a value. */
interface ToolShape {
  fallback: string;
  fields: readonly Field[];
}

// Claude names the path file_path; OpenCode names it filePath, or path.
const FILE_TOOL: ToolShape = { fallback: "File", fields: [firstKey("File", "file_path", "filePath", "path")] };
const SEARCH_TOOL: ToolShape = { fallback: "Pattern", fields: [key("Pattern", "pattern"), key("Path", "path")] };
// Claude names the fields description/subagent_type; agy names them
// Role/TypeName; OpenCode names them description/agent.
const AGENT_TOOL: ToolShape = {
  fallback: "Task",
  fields: [firstKey("Task", "description", "Role"), firstKey("Agent", "subagent_type", "TypeName", "agent")],
};

/** Every tool with curated rows. Any other tool shows its summary under
 * "Details". */
const TOOLS: Record<string, ToolShape> = {
  Bash: { fallback: "Command", fields: [key("Command", "command"), key("Description", "description")] },
  Read: FILE_TOOL,
  Edit: FILE_TOOL,
  MultiEdit: FILE_TOOL,
  Write: FILE_TOOL,
  NotebookEdit: {
    fallback: "Notebook",
    fields: [["Notebook", (input) => input.notebook_path ?? input.file_path]],
  },
  Grep: SEARCH_TOOL,
  Glob: SEARCH_TOOL,
  WebFetch: { fallback: "URL", fields: [key("URL", "url"), key("Prompt", "prompt")] },
  WebSearch: { fallback: "Query", fields: [key("Query", "query")] },
  Task: AGENT_TOOL,
  Agent: AGENT_TOOL,
  TaskCreate: {
    fallback: "Task",
    fields: [
      key("Task", "subject"),
      key("Task ID", "taskId"),
      key("Description", "description"),
      key("Active form", "activeForm"),
    ],
  },
  TaskUpdate: {
    fallback: "Task",
    fields: [key("Task", "subject"), key("Task ID", "taskId"), ["Status", (input) => displayStatus(input.status)]],
  },
  Skill: { fallback: "Skill", fields: [key("Skill", "skill"), key("Arguments", "args")] },
};

/**
 * Reduces provider-specific raw tool input to the useful values the transcript
 * should retain.
 */
export function toolCallDetails(info: ToolUseInfo): ToolCallDetail[] {
  const input = info.input;
  // Own keys only: a tool named "constructor" must not find Object's member.
  const tool = hasOwn(TOOLS, info.name) ? TOOLS[info.name] : undefined;
  const details: ToolCallDetail[] = [];
  const add = (row: ToolCallDetail | undefined): void => {
    if (row) details.push(row);
  };

  for (const planItem of info.planItems ?? []) {
    const status = displayStatus(planItem.status);
    if (status) add(detail(status, planItem.text));
  }

  if (input) {
    if (info.name === "Edit") details.push(...codexFileChanges(input));
    for (const [label, read] of tool?.fields ?? []) add(detail(label, read(input)));
  }

  if (details.length === 0) add(detail(tool?.fallback ?? "Details", info.summary));
  return details;
}
