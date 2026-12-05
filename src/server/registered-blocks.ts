/**
 * Block kinds a host registers on the bridge beside the built-in ones: how a registration is checked, and how a completed message's registered blocks are found. The streamer (text-stream.ts) reads the same table one line at a time with the same opening, closing and byte-cap rules, so the live stream and the completed message agree on where each block starts and ends and on whether it fits.
 *
 * Unlike a built-in kind, a registered kind is lifted at every occurrence, and prose resumes after each one closes. Its body is opaque text, like an agent-html page: only a line holding just ``` closes it.
 */

import {
  BLOCK_KINDS,
  closingLine,
  openingFence,
  utf8Length,
  withoutBlocks,
  type BlockKind,
} from "../block";

/** One block kind a host registers. */
export interface RegisteredBlockKind {
  /** The fence's info string: ```` ```agent-chart ````. */
  name: string;
  /** The most UTF-8 bytes the block's body may hold. A block that passes it is cut off and ends as `block_error`. */
  maxBytes: number;
}

/** The fences one bridge reads as blocks. */
export interface BlockTable {
  builtin: ReadonlyMap<string, BlockKind>;
  registered: ReadonlyMap<string, RegisteredBlockKind>;
}

/** What a fence's info string can hold and still name one block: no whitespace and no backtick. */
const FENCE_NAME = /^[^\s`]+$/;

/** The table for a bridge's options. Throws on a registration no fence could name, a name a built-in kind already has, a name given twice, or a cap that isn't a positive whole number of bytes. With `builtinHtml` false, agent-html is not built in, so it can be registered. */
export function blockTable(blocks: readonly RegisteredBlockKind[] = [], builtinHtml = true): BlockTable {
  const builtin = new Map<string, BlockKind>();
  for (const kind of Object.values(BLOCK_KINDS)) {
    if (builtinHtml || kind.name !== BLOCK_KINDS.html.name) builtin.set(kind.name, kind);
  }
  const registered = new Map<string, RegisteredBlockKind>();
  for (const { name, maxBytes } of blocks) {
    if (typeof name !== "string" || !FENCE_NAME.test(name)) {
      throw new TypeError(`Block kind name ${JSON.stringify(name)} can't be a fence's info string.`);
    }
    if (builtin.has(name)) {
      const hint = name === BLOCK_KINDS.html.name ? " Pass builtinHtml: false to register it." : "";
      throw new Error(`Block kind ${name} is built in.${hint}`);
    }
    if (registered.has(name)) throw new Error(`Block kind ${name} is registered twice.`);
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
      throw new RangeError(`Block kind ${name} needs maxBytes to be a positive whole number, not ${maxBytes}.`);
    }
    registered.set(name, { name, maxBytes });
  }
  return { builtin, registered };
}

/** How one registered block in a completed message ends. `text` when it was still open at the end of the message or its body was blank: its raw text stays in the prose. */
export type LiftedOutcome = { type: "block"; content: string } | { type: "too_large" } | { type: "text" };

export interface LiftedBlock {
  name: string;
  outcome: LiftedOutcome;
}

export interface LiftedBlocks {
  /** `raw` with each block and each block over its cap cut out. `raw` unchanged when nothing was cut. */
  text: string;
  /** Every registered block in the message, in order. */
  blocks: LiftedBlock[];
}

/** Where a block's closing line is: it starts at `lineStart`, the block ends at `end`, and the next line starts at `next`. */
interface Closing {
  lineStart: number;
  end: number;
  next: number;
}

/** The first line from `from` on that closes a block, by {@link closingLine}; null when none does. */
function findClosing(raw: string, from: number, json: boolean): Closing | null {
  for (let lineStart = from; ; ) {
    const newline = raw.indexOf("\n", lineStart);
    const lineEnd = newline === -1 ? raw.length : newline;
    const close = closingLine(raw.slice(lineStart, lineEnd).replace(/\r$/, ""), json);
    if (close) return { lineStart, end: lineStart + close.end, next: newline === -1 ? raw.length : newline + 1 };
    if (newline === -1) return null;
    lineStart = newline + 1;
  }
}

/** Finds every registered block in a completed message, reading it one line at a time as the streamer does. An opening fence must end its line. A built-in block's body belongs to that block, so a registered fence inside one stays where it is. Blocks that complete, and blocks over their kind's cap, are cut out of the text; a block still open at the end of the message, or with a blank body, stays in it. */
export function liftRegisteredBlocks(raw: string, table: BlockTable): LiftedBlocks {
  if (table.registered.size === 0) return { text: raw, blocks: [] };
  const blocks: LiftedBlock[] = [];
  const cuts: { index: number; end: number }[] = [];
  for (let lineStart = 0; lineStart < raw.length; ) {
    const newline = raw.indexOf("\n", lineStart);
    if (newline === -1) break;
    const fence = openingFence(raw.slice(lineStart, newline));
    const bodyStart = newline + 1;
    const registered = fence && table.registered.get(fence.info);
    if (!registered) {
      const builtin = fence && table.builtin.get(fence.info);
      if (builtin) {
        // A built-in block's body belongs to it: skip to its end, or stop at the message's.
        const closing = findClosing(raw, bodyStart, builtin.json);
        if (!closing) break;
        lineStart = closing.next;
      } else {
        lineStart = bodyStart;
      }
      continue;
    }
    const closing = findClosing(raw, bodyStart, false);
    const body = (closing ? raw.slice(bodyStart, closing.lineStart) : raw.slice(bodyStart))
      .replace(/\r?\n$/, "")
      .replace(/\r\n/g, "\n");
    const span = { index: lineStart + fence.indent, end: closing ? closing.end : raw.length };
    if (utf8Length(body) > registered.maxBytes) {
      blocks.push({ name: registered.name, outcome: { type: "too_large" } });
      cuts.push(span);
    } else if (!closing || body.trim() === "") {
      blocks.push({ name: registered.name, outcome: { type: "text" } });
    } else {
      blocks.push({ name: registered.name, outcome: { type: "block", content: body } });
      cuts.push(span);
    }
    if (!closing) break;
    lineStart = closing.next;
  }
  return { text: cuts.length > 0 ? withoutBlocks(raw, cuts) : raw, blocks };
}
