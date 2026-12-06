/**
 * What a completed assistant message holds: its prose, and the blocks lifted out of it.
 *
 * A bridge with no registered kinds reads a message as it always has: each built-in parser in turn, on the text the one before it left. A bridge with registered kinds reads it by ownership instead: one scan of the original text, line by line as the streamer reads it, decides which block owns each span, then each parser reads only its own span. So a body is measured as it was written, and nothing inside one block's body (plan tags, another block's fence) is read as a block of its own. The default reader stays as it was so a bridge that registers nothing emits what it did before registered kinds existed.
 */

import {
  BLOCK_KINDS,
  closedBody,
  findClosingLine,
  findLine,
  openingFence,
  utf8Length,
  withoutBlocks,
} from "../block";
import { decodePlan, parseProposedPlan, planTag, type PlanSpec } from "../plan";
import { parseQuestionBlock, type QuestionSpec } from "../question";
import { parseControlsBlock, type ControlsSpec } from "../controls";
import { parseViewBlock, type ViewSpec } from "../view";
import { parseHtmlBlock } from "../html";
import type { BlockTable, RegisteredBlockKind } from "./registered-blocks";

/** How one registered block in a completed message ends. `text` when it is within its cap and was still open at the end of the message or has a blank body: its raw text stays in the prose. */
export type LiftedOutcome = { type: "block"; content: string } | { type: "too_large" } | { type: "text" };

export interface LiftedBlock {
  name: string;
  outcome: LiftedOutcome;
}

export interface MessageParts {
  /** The prose left once the lifted blocks are cut out; the message unchanged when nothing was. */
  text: string;
  plan: PlanSpec | null;
  question: QuestionSpec | null;
  controls: ControlsSpec | null;
  view: ViewSpec | null;
  html: string | null;
  /** Every registered block in the message, in order. */
  blocks: LiftedBlock[];
}

export function readMessage(
  raw: string,
  table: BlockTable,
  controlsValidator: (value: unknown) => ControlsSpec | null,
): MessageParts {
  return table.registered.size === 0
    ? readInOrder(raw, table, controlsValidator)
    : readByOwner(raw, table, controlsValidator);
}

/** The default reader: the plan first, since its body may show any fence as an example, then each built-in parser on what the one before it left. */
function readInOrder(
  raw: string,
  table: BlockTable,
  controlsValidator: (value: unknown) => ControlsSpec | null,
): MessageParts {
  const parsedPlan = parseProposedPlan(raw);
  const parsedQuestion = parseQuestionBlock(parsedPlan.text);
  const parsedControls = parseControlsBlock(parsedQuestion.text, controlsValidator);
  const parsedView = parseViewBlock(parsedControls.text);
  const parsedHtml = table.builtin.has(BLOCK_KINDS.html.name)
    ? parseHtmlBlock(parsedView.text)
    : { text: parsedView.text, html: null };
  return {
    text: parsedHtml.text,
    plan: parsedPlan.plan,
    question: parsedQuestion.question,
    controls: parsedControls.controls,
    view: parsedView.view,
    html: parsedHtml.html,
    blocks: [],
  };
}

/** A part of the message, from `index` to `end`. */
interface Span {
  index: number;
  end: number;
}

/**
 * The reader for a bridge with registered kinds. It walks the original text one line at a time, as the streamer does:
 *
 * - The first plan tag line opens the plan, which owns everything to its closing tag line, or to the end of the message when none comes. It becomes a plan card only when it closes and its body holds a plan; otherwise it stays in the prose with everything inside it.
 * - A registered fence opens a block that owns its lines to the next line holding only ```, or to the end of the message.
 * - A built-in fence opens a block that owns its lines to its own closing line, or to the end of the message. Only the first block of each built-in kind is parsed, as the default reader parses only the first.
 *
 * A registered block is lifted when it closes within its cap, and cut out when it passes the cap; one still open at the end of the message, or with a blank body, stays in the prose. The prose is what is left, with blank lines collapsed once at the end.
 */
function readByOwner(
  raw: string,
  table: BlockTable,
  controlsValidator: (value: unknown) => ControlsSpec | null,
): MessageParts {
  const cuts: Span[] = [];
  /** Registered blocks that stay in the text: their bodies are kept as written. */
  const kept: Span[] = [];
  const blocks: LiftedBlock[] = [];
  let plan: PlanSpec | null = null;
  let planTagSeen = false;
  const firstBuiltin = new Map<string, Span>();
  for (let lineStart = 0; lineStart < raw.length; ) {
    // An opening line, a plan tag's or a fence's, must end in a line break.
    const newline = raw.indexOf("\n", lineStart);
    if (newline === -1) break;
    const line = raw.slice(lineStart, newline);
    const bodyStart = newline + 1;
    if (!planTagSeen && planTag(line) === "open") {
      planTagSeen = true;
      const closing = findLine(raw, bodyStart, (each) =>
        planTag(each) === "close" ? { bodyTail: "", end: each.length } : null,
      );
      if (!closing) break;
      plan = decodePlan(closedBody(raw, bodyStart, closing));
      // The cut runs from the line break before the opening tag, as the default reader's plan match does.
      if (plan) cuts.push({ index: Math.max(lineStart - 1, 0), end: closing.end });
      lineStart = closing.next;
      continue;
    }
    const fence = openingFence(line);
    const registered = fence && table.registered.get(fence.info);
    const builtin = fence && !registered ? table.builtin.get(fence.info) : undefined;
    if (!fence || (!registered && !builtin)) {
      lineStart = bodyStart;
      continue;
    }
    const closing = findClosingLine(raw, bodyStart, builtin?.json ?? false);
    const span = { index: lineStart + fence.indent, end: closing ? closing.end : raw.length };
    if (registered) {
      const body = closing ? closedBody(raw, bodyStart, closing) : raw.slice(bodyStart).replace(/\r?\n$/, "");
      const outcome = registeredOutcome(registered, body, closing !== null);
      blocks.push({ name: registered.name, outcome });
      // A block kept as text keeps its whole opening line, indent included, so its fences still pair up.
      if (outcome.type === "text") kept.push({ index: lineStart, end: span.end });
      else cuts.push(span);
    } else if (builtin && closing && !firstBuiltin.has(builtin.name)) {
      firstBuiltin.set(builtin.name, span);
    }
    if (!closing) break;
    lineStart = closing.next;
  }

  /** The first block of a built-in kind, read by its own parser from its own span. A block the parser rejects stays in the prose. */
  const builtinValue = <T>(name: string, parse: (text: string) => T | null): T | null => {
    const span = firstBuiltin.get(name);
    if (!span) return null;
    const value = parse(raw.slice(span.index, span.end));
    if (value !== null) cuts.push(span);
    return value;
  };
  const question = builtinValue(BLOCK_KINDS.question.name, (text) => parseQuestionBlock(text).question);
  const controls = builtinValue(BLOCK_KINDS.controls.name, (text) => parseControlsBlock(text, controlsValidator).controls);
  const view = builtinValue(BLOCK_KINDS.view.name, (text) => parseViewBlock(text).view);
  const html = builtinValue(BLOCK_KINDS.html.name, (text) => parseHtmlBlock(text).html);

  // withoutBlocks puts the cuts and the kept blocks in order.
  const text = cuts.length > 0 ? withoutBlocks(raw, cuts, kept) : raw;
  return { text, plan, question, controls, view, html, blocks };
}

/** How a registered block ends, from its body as written. The cap comes first, so a block over it ends as its kind's overCap says even when it never closed: cut out, or left in the text. */
function registeredOutcome(kind: RegisteredBlockKind, rawBody: string, closed: boolean): LiftedOutcome {
  const body = rawBody.replace(/\r\n/g, "\n");
  if (utf8Length(body) > kind.maxBytes) return kind.overCap === "text" ? { type: "text" } : { type: "too_large" };
  if (!closed || body.trim() === "") return { type: "text" };
  return { type: "block", content: body };
}
