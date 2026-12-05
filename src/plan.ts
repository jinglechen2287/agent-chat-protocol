/**
 * The proposed-plan block a plan-mode agent ends its final message with:
 *
 *   <proposed_plan>
 *   # Add subtract to a.ts
 *   ...markdown...
 *   </proposed_plan>
 *
 * When present and well-formed the block is lifted into a `PlanSpec` and
 * stripped from the surrounding prose. A malformed or unclosed block is left
 * untouched as plain text — a raw plan in the transcript beats dropping it.
 *
 * Tags, not a fenced block, deliberately: plan markdown legitimately contains
 * code fences, and an inner ``` would close an outer fence. XML-ish tags have
 * no such collision, stream invisibly through markdown renderers that drop
 * unknown HTML, and match the `<proposed_plan>` convention Codex is already
 * trained on.
 */

import { extractBlock, splitPatternFinder, utf8Length } from "./block";

export interface PlanSpec {
  /** The plan body, verbatim markdown. */
  planMarkdown: string;
  /** The first markdown heading inside the plan, or null when it has none. */
  title: string | null;
}

export interface ParsedPlanText {
  /** The message text with a valid plan block removed and trimmed. Empty
   * string when the message was nothing but the block. */
  text: string;
  /** The parsed plan, or null when the message had no valid block. */
  plan: PlanSpec | null;
}

/** Defensive ceiling on the plan body, in UTF-8 bytes. Plans are long-form documents, and a host may ask for one as a complete HTML page, so this matches the html block's ceiling; it only exists so a runaway generation can't flood clients through one event. */
const MAX_PLAN_BYTES = 262_144;

/** Matches the first plan block. Both tags must sit on their own line
 * (surrounding whitespace allowed) so an inline mention of the tag in prose
 * is never mistaken for a block. Non-greedy: stops at the first closing tag. */
const findBlock = splitPatternFinder(
  /(?:^|\n)[^\S\r\n]*<proposed_plan>[^\S\r\n]*\r?\n/g,
  // `??`: a closing tag right after the opening line closes an empty block,
  // which then stays prose, instead of the match running on to a later tag.
  /(?:([\s\S]*?)\r?\n)??[^\S\r\n]*<\/proposed_plan>[^\S\r\n]*\r?(?=\n|$)/y,
);

/** The first ATX heading in the plan markdown, used as the card title.
 * Scans line by line so `# comment` lines inside fenced code blocks are never
 * mistaken for headings; per CommonMark, only a closing marker of the same
 * character and at least the opening's length ends a fence. */
function planTitle(planMarkdown: string): string | null {
  let fence: { char: string; length: number } | null = null;
  for (const line of planMarkdown.split(/\r\n|\n|\r/)) {
    // Up to three spaces of indentation (never tabs), per CommonMark.
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      const rest = line.slice(line.indexOf(marker) + marker.length);
      if (!fence) {
        // A backtick opener may not carry backticks in its info string.
        if (marker[0] === "~" || !rest.includes("`")) {
          fence = { char: marker[0]!, length: marker.length };
        }
      } else if (
        marker[0] === fence.char &&
        marker.length >= fence.length &&
        // A closing fence allows only spaces or tabs after the marker.
        /^[ \t]*$/.test(rest)
      ) {
        fence = null;
      }
      continue;
    }
    if (fence) continue;
    // Empty ATX headings (`##`, `### ###`, `# #`) carry no text and are
    // skipped; the card title is the first heading with content.
    const heading = /^ {0,3}#{1,6}(?:[ \t]+(.*))?$/.exec(line)?.[1]
      // A trailing #-run alone or preceded by whitespace is an ATX closing
      // sequence, not part of the title.
      ?.replace(/(?:^[ \t]*|[ \t]+)#+[ \t]*$/, "")
      .trim();
    if (heading && heading.length > 0) return heading;
  }
  return null;
}

/** A plan block's body as the plan it holds, or null when it is blank or over the ceiling. */
function decodePlan(body: string): PlanSpec | null {
  const planMarkdown = body.replace(/\r\n/g, "\n").trim();
  if (!planMarkdown || utf8Length(planMarkdown) > MAX_PLAN_BYTES) return null;
  return { planMarkdown, title: planTitle(planMarkdown) };
}

export function parseProposedPlan(raw: string): ParsedPlanText {
  const { text, value } = extractBlock(raw, findBlock, decodePlan);
  return { text, plan: value };
}

/** A line, without its "\n", that opens a plan block. */
const OPENING_LINE = /^[^\S\r\n]*<proposed_plan>[^\S\r\n]*\r?$/;

/** Whether `line`, without its "\n", is a plan block's opening tag. Its "\n" must follow for the block to open. */
export function isPlanOpening(line: string): boolean {
  return OPENING_LINE.test(line);
}

/** The plan whose opening tag is the line at `lineStart`, with the span {@link parseProposedPlan} cuts for it: from the line break before the tag to the end of the closing tag. Null when the block doesn't close or doesn't hold a plan. */
export function planAt(raw: string, lineStart: number): { index: number; end: number; plan: PlanSpec } | null {
  const block = findBlock(raw.slice(lineStart));
  if (!block || block.index !== 0) return null;
  const plan = decodePlan(block.body);
  if (!plan) return null;
  return { index: lineStart > 0 ? lineStart - 1 : 0, end: lineStart + block.end, plan };
}
