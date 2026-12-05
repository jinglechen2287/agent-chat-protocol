/**
 * Fence-aware chunking for streamed assistant prose.
 *
 * A message may end with a generative-UI block (one of `BLOCK_KINDS`) that
 * the *completed* message lifts into its own event. Streaming such a block
 * through verbatim would flash raw JSON in the transcript a moment before the
 * rendered card replaces it, so the streamer stops emitting text at the
 * opening fence.
 *
 * Each kind's `stream` rule says what happens to its lines. A `view` block
 * surfaces each *completed line* separately so the bridge can stream
 * validated components into a skeleton view, and an `html` block surfaces its
 * lines verbatim. A `hide` block (question, controls) stays fully suppressed:
 * it renders as one card, so partial delivery has nothing to hydrate.
 *
 * A block of a kind the host registered (see registered-blocks.ts) surfaces its lines verbatim, as html does, until they pass the kind's byte cap. Prose resumes after it closes, so a message can hold several.
 *
 * The remaining job is not splitting a fence: a fragment can end mid-marker,
 * and ```` ``` ```` on its own tells us nothing until the info string that
 * follows it arrives. Those bytes are withheld until they can be classified.
 *
 * A `<proposed_plan>` block is the exception to all of it. Its body is markdown
 * that may show any of these fences as examples, and the completed message
 * lifts the plan first, so inside one they are text like any other.
 *
 * The streamer reads one line at a time and keeps only the unfinished line,
 * so each push costs its own length, not the length of the message so far.
 */

import { closingLine, FENCE, fenceInfo, utf8Length, type BlockKind } from "../block";
import { blockTable, type BlockTable, type RegisteredBlockKind } from "./registered-blocks";

/** A plan tag alone on its line, by the line rules of plan.ts's block match:
 * matched against one LF-terminated line at a time, so only an LF starts a
 * line (a lone CR or U+2028 doesn't, there either). */
const PLAN_TAG_LINE = /^[^\S\r\n]*<(\/?)proposed_plan>[^\S\r\n]*\r?$/;

/** What happened to registered blocks during one push, in order. */
export type StreamedBlockPart =
  /** A block of kind `name` opened. */
  | { type: "open"; name: string }
  /** Completed lines of the open block, newline-terminated and verbatim. */
  | { type: "lines"; text: string }
  /** The open block's body passed its kind's cap. None of its lines follow. */
  | { type: "too_large" };

export interface TextStreamResult {
  /** The portion of the pushed text safe to emit as prose ("" when all of it
   * is withheld). */
  text: string;
  /** Raw completed lines from inside an agent-view block, in order. Empty
   * outside view blocks. The closing fence is never included. */
  viewLines: string[];
  /** Completed lines from inside an agent-html block, newline-terminated and
   * verbatim — indentation and blank lines are content there. Empty outside
   * html blocks; the closing fence is never included. */
  htmlLines: string[];
  /** Registered blocks opening, streaming lines, and passing their cap. The closing fence is never included. */
  blocks: StreamedBlockPart[];
}

export interface TextDeltaStream {
  push(chunk: string): TextStreamResult;
  /** Begins the next assistant message, dropping any withheld state. */
  reset(): void;
}

/** What one push collects before it becomes a {@link TextStreamResult}. */
interface Collected {
  prose: string[];
  viewLines: string[];
  htmlLines: string[];
  blocks: StreamedBlockPart[];
}

/** The registered block being read: how many bytes and lines of its body have streamed, and whether it has passed its cap. */
interface OpenBlock {
  kind: RegisteredBlockKind;
  bytes: number;
  lines: number;
  tooLarge: boolean;
}

/** `table` says which fences open blocks; by default the built-in kinds alone. */
export function createTextDeltaStream(table: BlockTable = blockTable()): TextDeltaStream {
  /** What the stream is reading: prose, the lines of a view, html or registered block, or nothing more (a question or controls block, or a view or html block that has closed: the rest of the message is suppressed). */
  let mode: "prose" | "view" | "html" | "block" | "done" = "prose";
  /** The kind of the built-in block that left "prose" mode, once one has. */
  let openKind: BlockKind | undefined;
  /** The registered block being read, in "block" mode. */
  let openBlock: OpenBlock | undefined;
  /** Where the message's first plan block stands, the only one a completed
   * message lifts. A closing tag after its opening tag closes it for good. */
  let plan: "before" | "open" | "closed" = "before";
  /** The unfinished line, in the chunks it arrived in; joined once, when its
   * newline arrives, so a long line costs its length once and not per push. */
  let line: string[] = [];
  let lineLength = 0;
  /** How many spaces and tabs the unfinished line starts with, and whether a
   * character other than those has arrived yet. An opening fence may be
   * indented, as it is under a list item, and the completed parser finds it
   * there, so the streamer must too. */
  let indent = 0;
  let indentDone = false;
  /** The first three characters after the indentation: enough to tell a
   * fence. */
  let head = "";
  /** The part of the unfinished line not emitted yet. */
  let unemitted: string[] = [];

  const resetLine = (): void => {
    line = [];
    lineLength = 0;
    indent = 0;
    indentDone = false;
    head = "";
    unemitted = [];
  };

  /** Reads a piece's leading characters into the indentation and the head;
   * stops as soon as both are settled, so a long line costs nothing here. */
  const readHead = (piece: string): void => {
    for (let i = 0; i < piece.length && head.length < FENCE.length; i += 1) {
      const char = piece[i]!;
      if (!indentDone && (char === " " || char === "\t")) indent += 1;
      else {
        indentDone = true;
        head += char;
      }
    }
  };

  /** Whether the unfinished line must be withheld because it may still turn
   * into a fence that opens a generative-UI block: only indentation so far,
   * one or two backticks after it, or a fence outside the plan whose info
   * string hasn't ended. Inside the plan a fence is plain text, since the
   * completed message lifts the plan first. */
  const withheld = (): boolean => {
    if (!indentDone) return true;
    if (head === FENCE) return plan !== "open";
    return lineLength - indent <= 2 && /^`+$/.test(head);
  };

  const readPlanTag = (text: string): void => {
    if (plan === "closed") return;
    const tag = PLAN_TAG_LINE.exec(text);
    if (!tag) return;
    if (tag[1] === "") plan = "open";
    else if (plan === "open") plan = "closed";
  };

  /** Handles one line of the open registered block, its "\r" stripped: the closing line goes back to prose, and a line that would take the body past its cap cuts the block off. The body is its lines joined by "\n", as the completed parser measures it. */
  const readBlockLine = (block: OpenBlock, content: string, out: Collected): void => {
    if (closingLine(content, false)) {
      mode = "prose";
      openBlock = undefined;
      return;
    }
    if (block.tooLarge) return;
    const bytes = block.bytes + (block.lines > 0 ? 1 : 0) + utf8Length(content);
    if (bytes > block.kind.maxBytes) {
      block.tooLarge = true;
      out.blocks.push({ type: "too_large" });
      return;
    }
    block.bytes = bytes;
    block.lines += 1;
    const last = out.blocks.at(-1);
    if (last?.type === "lines") last.text += `${content}\n`;
    else out.blocks.push({ type: "lines", text: `${content}\n` });
  };

  /** Handles one completed line, given without its "\n". */
  const completeLine = (text: string, out: Collected): void => {
    if (mode === "prose") {
      if (head === FENCE && plan !== "open") {
        // The fence line was withheld whole; its info string says what opens.
        const name = fenceInfo(text.slice(indent + FENCE.length));
        const registered = table.registered.get(name);
        if (registered) {
          openBlock = { kind: registered, bytes: 0, lines: 0, tooLarge: false };
          mode = "block";
          out.blocks.push({ type: "open", name });
          return;
        }
        const kind = table.builtin.get(name);
        if (kind) {
          openKind = kind;
          mode = kind.stream === "hide" ? "done" : kind.stream;
          return;
        }
        // An ordinary code block streams like any other prose.
      }
      out.prose.push(unemitted.join(""), "\n");
      readPlanTag(text);
      return;
    }
    const content = text.replace(/\r$/, "");
    if (openBlock) {
      readBlockLine(openBlock, content, out);
      return;
    }
    // The completed parser's closing rule: a bare ``` line closes either block
    // (a content line like ```js opens a nested fence instead), and a JSON
    // block also closes at a record that ends in ```.
    const close = closingLine(content, openKind?.json ?? false);
    if (close) {
      if (close.bodyTail.trim()) out.viewLines.push(close.bodyTail.trim());
      mode = "done";
    } else if (mode === "html") {
      // Whitespace is content in a page: html lines stay verbatim.
      out.htmlLines.push(`${content}\n`);
    } else if (content.trim()) {
      // Each view line is one JSON object, trimmed as the completed parser
      // trims it.
      out.viewLines.push(content.trim());
    }
  };

  return {
    push(chunk) {
      const out: Collected = { prose: [], viewLines: [], htmlLines: [], blocks: [] };
      let at = 0;
      while (mode !== "done") {
        const newline = chunk.indexOf("\n", at);
        const piece = chunk.slice(at, newline === -1 ? chunk.length : newline);
        if (piece) {
          line.push(piece);
          unemitted.push(piece);
          lineLength += piece.length;
          readHead(piece);
        }
        if (newline === -1) break;
        completeLine(line.join(""), out);
        resetLine();
        at = newline + 1;
      }
      if (mode === "done") {
        resetLine();
      } else if (mode === "prose" && !withheld()) {
        out.prose.push(unemitted.join(""));
        unemitted = [];
      }
      return { text: out.prose.join(""), viewLines: out.viewLines, htmlLines: out.htmlLines, blocks: out.blocks };
    },

    reset() {
      mode = "prose";
      openKind = undefined;
      openBlock = undefined;
      plan = "before";
      resetLine();
    },
  };
}
