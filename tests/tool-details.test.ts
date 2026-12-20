import { describe, expect, it } from "vitest";
import { toolCallDetails } from "../src/server/index";

describe("toolCallDetails", () => {
  it("gives a tool named like an object member the generic fallback", () => {
    expect(
      toolCallDetails({ name: "constructor", summary: "did a thing", input: { command: "x" } }),
    ).toEqual([{ label: "Details", value: "did a thing" }]);
  });

  it("projects Bash to its command", () => {
    expect(
      toolCallDetails({ name: "Bash", input: { command: "bun test" } }),
    ).toEqual([{ label: "Command", value: "bun test" }]);
  });

  it("projects file tools to their file path", () => {
    for (const name of ["Read", "Edit", "MultiEdit", "Write"]) {
      expect(
        toolCallDetails({ name, input: { file_path: "/x/api.ts" } }),
      ).toEqual([{ label: "File", value: "/x/api.ts" }]);
    }
  });

  it("projects Grep to pattern and path", () => {
    expect(
      toolCallDetails({ name: "Grep", input: { pattern: "foo", path: "src" } }),
    ).toEqual([
      { label: "Pattern", value: "foo" },
      { label: "Path", value: "src" },
    ]);
  });

  it("projects WebFetch and WebSearch", () => {
    expect(
      toolCallDetails({ name: "WebFetch", input: { url: "https://x.test" } }),
    ).toEqual([{ label: "URL", value: "https://x.test" }]);
    expect(
      toolCallDetails({ name: "WebSearch", input: { query: "how" } }),
    ).toEqual([{ label: "Query", value: "how" }]);
  });

  it("projects WebFetch's extraction prompt alongside the URL", () => {
    expect(
      toolCallDetails({
        name: "WebFetch",
        input: { url: "https://x.test", prompt: "Summarize the changelog" },
      }),
    ).toEqual([
      { label: "URL", value: "https://x.test" },
      { label: "Prompt", value: "Summarize the changelog" },
    ]);
  });

  it("projects Bash's human description alongside the command", () => {
    expect(
      toolCallDetails({
        name: "Bash",
        input: { command: "bun test", description: "Run the test suite" },
      }),
    ).toEqual([
      { label: "Command", value: "bun test" },
      { label: "Description", value: "Run the test suite" },
    ]);
  });

  it("projects the launched subagent type for Task and Agent", () => {
    for (const name of ["Task", "Agent"]) {
      expect(
        toolCallDetails({
          name,
          input: { description: "Map the plumbing", subagent_type: "Explore" },
        }),
      ).toEqual([
        { label: "Task", value: "Map the plumbing" },
        { label: "Agent", value: "Explore" },
      ]);
    }
  });

  it("projects task creation metadata", () => {
    expect(
      toolCallDetails({
        name: "TaskCreate",
        input: {
          taskId: "7",
          subject: "Ship task indicators",
          description: "Show the task subject and status in the transcript.",
          activeForm: "Shipping task indicators",
        },
      }),
    ).toEqual([
      { label: "Task", value: "Ship task indicators" },
      { label: "Task ID", value: "7" },
      {
        label: "Description",
        value: "Show the task subject and status in the transcript.",
      },
      { label: "Active form", value: "Shipping task indicators" },
    ]);
  });

  it("projects task update metadata", () => {
    expect(
      toolCallDetails({
        name: "TaskUpdate",
        input: {
          taskId: "7",
          subject: "Ship task indicators",
          status: "in_progress",
        },
      }),
    ).toEqual([
      { label: "Task", value: "Ship task indicators" },
      { label: "Task ID", value: "7" },
      { label: "Status", value: "In progress" },
    ]);
  });

  it("projects every Codex plan item with a readable status", () => {
    expect(
      toolCallDetails({
        name: "TodoWrite",
        summary: "1/3 steps completed",
        planItems: [
          { text: "Inspect repository", status: "completed" },
          { text: "Implement support", status: "in_progress" },
          { text: "Verify tests", status: "pending" },
        ],
      }),
    ).toEqual([
      { label: "Completed", value: "Inspect repository" },
      { label: "In progress", value: "Implement support" },
      { label: "Pending", value: "Verify tests" },
    ]);
  });

  it("projects Skill to the skill name and its arguments", () => {
    expect(
      toolCallDetails({
        name: "Skill",
        input: { skill: "code-review", args: "--base main" },
      }),
    ).toEqual([
      { label: "Skill", value: "code-review" },
      { label: "Arguments", value: "--base main" },
    ]);
  });

  it("projects Skill with just the skill name when there are no arguments", () => {
    expect(
      toolCallDetails({ name: "Skill", input: { skill: "linear" } }),
    ).toEqual([{ label: "Skill", value: "linear" }]);
  });

  it.each(["file_change", "fileChange"])(
    "expands Codex %s batches on Edit",
    (type) => {
      const changes = [
        { kind: "update", path: "a.ts" },
        { kind: "add", path: "b.ts" },
        { kind: "delete", path: "c.ts" },
      ];
      const batch = toolCallDetails({ name: "Edit", input: { type, changes } });
      expect(batch).toEqual([
        { label: "Modified file", value: "a.ts" },
        { label: "Added file", value: "b.ts" },
        { label: "Deleted file", value: "c.ts" },
      ]);
      // A repeated input path must keep the specific change kind from the batch.
      for (const change of changes) {
        const input = { type, changes: [change] };
        const expected = batch.filter(row => row.value === change.path);
        expect(toolCallDetails({ name: "Edit", input })).toEqual(expected);
        expect(toolCallDetails({ name: "Edit", input: { ...input, path: change.path } })).toEqual(expected);
      }
    },
  );

  it("falls back to the summary with a tool-appropriate label", () => {
    expect(toolCallDetails({ name: "Bash", summary: "ls -la" })).toEqual([
      { label: "Command", value: "ls -la" },
    ]);
    expect(toolCallDetails({ name: "SomethingNew", summary: "did stuff" })).toEqual([
      { label: "Details", value: "did stuff" },
    ]);
  });

  it("returns no details when there is nothing meaningful", () => {
    expect(toolCallDetails({ name: "Bash" })).toEqual([]);
    expect(toolCallDetails({ name: "Bash", input: { command: "  " } })).toEqual([]);
  });
});

// Shapes from agent-cli-runner's agy tests: the runner gives agy's tools
// Claude's names but passes agy's own input fields.
describe("agy tool calls", () => {
  it("reads a subagent call's role and type", () => {
    expect(
      toolCallDetails({
        name: "Agent",
        summary: "Fast Worker",
        input: { Role: "Fast Worker", Prompt: "p", TypeName: "self" },
      }),
    ).toEqual([
      { label: "Task", value: "Fast Worker" },
      { label: "Agent", value: "self" },
    ]);
  });

  it("prefers Claude's field, and falls through a blank or non-string one", () => {
    expect(
      toolCallDetails({
        name: "Agent",
        input: { description: "Map it", Role: "Fast Worker", subagent_type: "Explore", TypeName: "self" },
      }),
    ).toEqual([
      { label: "Task", value: "Map it" },
      { label: "Agent", value: "Explore" },
    ]);
    expect(
      toolCallDetails({
        name: "Agent",
        input: { description: "  ", Role: "Fast Worker", subagent_type: 5, TypeName: "self" },
      }),
    ).toEqual([
      { label: "Task", value: "Fast Worker" },
      { label: "Agent", value: "self" },
    ]);
  });

  it("shows a command from the summary the runner sets", () => {
    expect(
      toolCallDetails({ name: "Bash", summary: "sleep 8", input: { CommandLine: "sleep 8" } }),
    ).toEqual([{ label: "Command", value: "sleep 8" }]);
  });

  it("shows one row per plan step", () => {
    expect(
      toolCallDetails({
        name: "TodoWrite",
        summary: "1 of 2 done",
        planItems: [
          { text: "a", status: "completed" },
          { text: "b", status: "in_progress" },
        ],
        input: { entries: [] },
      }),
    ).toEqual([
      { label: "Completed", value: "a" },
      { label: "In progress", value: "b" },
    ]);
  });
});

// Shapes from agent-cli-runner's OpenCode tests: the runner gives OpenCode's
// tools Claude's names but passes OpenCode's own input fields.
describe("OpenCode tool calls", () => {
  it("reads a file tool's filePath, or its path", () => {
    expect(toolCallDetails({ name: "Edit", input: { filePath: "/w/a.ts", oldString: "a", newString: "b" } }))
      .toEqual([{ label: "File", value: "/w/a.ts" }]);
    expect(toolCallDetails({ name: "Read", input: { path: "a.txt" } })).toEqual([{ label: "File", value: "a.txt" }]);
    expect(toolCallDetails({ name: "Write", input: { file_path: "/w/c.ts", filePath: "/w/d.ts" } }))
      .toEqual([{ label: "File", value: "/w/c.ts" }]);
  });

  it("reads a subagent call's agent", () => {
    expect(
      toolCallDetails({
        name: "Agent",
        summary: "Read a.txt and report",
        input: { agent: "general", description: "Read a.txt and report", prompt: "Read a.txt" },
      }),
    ).toEqual([
      { label: "Task", value: "Read a.txt and report" },
      { label: "Agent", value: "general" },
    ]);
  });
});

it("uses original command line breaks and keeps each edited path once", () => {
  const command = "pwd\nls";
  expect(toolCallDetails({ name: "Bash", input: { CommandLine: command }, summary: "pwd ls" })[0]?.value).toBe(command);
  const filePaths = ["a.ts", "b.ts"];
  expect(toolCallDetails({ name: "Edit", input: { path: "a.ts" }, filePaths }).map(row => row.value)).toEqual(filePaths);
});
