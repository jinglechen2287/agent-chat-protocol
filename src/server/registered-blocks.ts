/**
 * Block kinds a host registers on the bridge beside the built-in ones, and how a registration is checked. The streamer (text-stream.ts) and the completed-message reader (message-reader.ts) both read the table this builds, with the same opening, closing and byte-cap rules, so the live stream and the completed message agree on where each block starts and ends and on whether it fits.
 *
 * Unlike a built-in kind, a registered kind is lifted at every occurrence, and prose resumes after each one closes. Its body is opaque text, like an agent-html page: only a line holding just ``` closes it.
 */

import { BLOCK_KINDS, type BlockKind } from "../block";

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
