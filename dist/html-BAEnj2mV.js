import * as z from "zod";
//#region src/title-text.ts
/** Widest a chat title gets, in UTF-16 units. */
const CHAT_TITLE_MAX_LENGTH = 60;
/** Recent messages a host sends as title context unless it says otherwise. */
const CHAT_TITLE_RECENT_MESSAGE_LIMIT = 12;
/**
* Cuts to `max` UTF-16 units without splitting a surrogate pair: half an
* emoji renders as a replacement glyph wherever the value is shown, and
* survives into whatever the host persists.
*/
function truncateAt(value, max) {
	if (value.length <= max) return value;
	const cut = max - 1;
	const lead = value.charCodeAt(cut - 1);
	const trail = value.charCodeAt(cut);
	const splitsPair = lead >= 55296 && lead <= 56319 && trail >= 56320 && trail <= 57343;
	return `${value.slice(0, splitsPair ? cut - 1 : cut).trimEnd()}…`;
}
/** The first line of `text` with content, trimmed, or `undefined`. */
function firstLine(text) {
	return text.split("\n").map((line) => line.trim()).find(Boolean);
}
/** Wrapping quote pairs a model puts around a title. */
const QUOTE_PAIRS = [
	["\"", "\""],
	["'", "'"],
	["`", "`"],
	["“", "”"]
];
/** Bounds a chat title to {@link CHAT_TITLE_MAX_LENGTH}. Exported so a host
* deriving its own offline title (the first line of a message, say) lands on
* the same width as a generated one instead of re-deriving the bound. */
function truncateChatTitle(title) {
	return truncateAt(title, 60);
}
/**
* Strip a wrapping markdown code fence, tolerating any info string
* (```json, ```JSON, ```javascript), CRLF line endings, and a missing
* newline before the closing fence. Internal: the generator uses it on model
* output, and it is not exported from either entry.
*/
function stripCodeFence(raw) {
	return raw.trim().replace(/^```[^\n]*\r?\n?/, "").replace(/\r?\n?```$/, "").trim();
}
/** Reduces model or host text to a single bounded title line, or `undefined`
* when nothing usable is left. */
function normalizeChatTitle(raw) {
	let title = stripCodeFence(raw);
	title = firstLine(title) ?? "";
	title = title.replace(/^title\s*:\s*/i, "").trim();
	for (const [open, close] of QUOTE_PAIRS) if (title.startsWith(open) && title.endsWith(close)) {
		title = title.slice(open.length, -close.length).trim();
		break;
	}
	title = title.replace(/\s+/g, " ").replace(/[.!?]+$/, "").trim();
	return title ? truncateChatTitle(title) : void 0;
}
/** The title shown before (or instead of) a generated one: the first non-empty
* line of the request, an image name, or a constant. */
function fallbackChatTitle(prompt, attachmentNames = []) {
	const line = firstLine(prompt);
	if (line) return truncateChatTitle(line);
	return attachmentNames[0] ? truncateChatTitle(`Image: ${attachmentNames[0]}`) : "New thread";
}
function toChatTitleMessages(messages, limit = 12, project) {
	const recent = [];
	for (let index = messages.length - 1; index >= 0 && recent.length < limit; index -= 1) {
		const raw = messages[index];
		if (raw === void 0 || raw === null) continue;
		const message = project ? project(raw) : raw;
		if (!message || message.text.trim() === "") continue;
		recent.push({
			role: message.role === "user" ? "user" : "assistant",
			text: message.text
		});
	}
	return recent.reverse();
}
//#endregion
//#region src/events.ts
/**
* Version of this event contract. Servers include it on `session_started` so
* clients replaying buffered events across a deploy can detect skew.
*/
const PROTOCOL_VERSION = 23;
/** True for the three events that end a turn's stream: `done`, `aborted`,
* `error`. After one of these, no further events arrive for the turn. */
function isTerminalEvent(ev) {
	return ev.type === "done" || ev.type === "aborted" || ev.type === "error";
}
/** Builds a `thread_title` event for a title the host has stored. */
function threadTitleEvent(state) {
	return {
		type: "thread_title",
		title: state.title
	};
}
/** Every fenced block the completed message lifts into its own event. */
const BLOCK_KINDS = {
	question: {
		name: "agent-question",
		json: true,
		stream: "hide"
	},
	controls: {
		name: "agent-controls",
		json: true,
		stream: "hide"
	},
	view: {
		name: "agent-view",
		json: true,
		stream: "view"
	},
	html: {
		name: "agent-html",
		json: false,
		stream: "html"
	}
};
let encoder;
/** Size of `text` in UTF-8 bytes, the unit every block ceiling is set in. The
* encoder is made on first use, so importing the package doesn't need a global
* `TextEncoder` until a parser measures something. */
function utf8Length(text) {
	if (!encoder) encoder = new TextEncoder();
	return encoder.encode(text).length;
}
/**
* A finder from a grammar split at the end of its opening line: `open`
* (global) finds the opening line, and `rest` (sticky) matches the body,
* group 1, and the closing line from where the opening ends.
*
* Only the first opener is tried. Any closer after a later opener also comes
* after the first, and the body may span opener lines, so if any opener
* matches the first one does: the result equals an unanchored search, without
* the unanchored search's restart at every opener, which made a run of
* unclosed openers cost time quadratic in the message length.
*/
function splitPatternFinder(open, rest) {
	return (raw) => {
		open.lastIndex = 0;
		const opening = open.exec(raw);
		if (!opening) return null;
		rest.lastIndex = opening.index + opening[0].length;
		const tail = rest.exec(raw);
		if (!tail) return null;
		return {
			index: opening.index,
			end: rest.lastIndex,
			body: tail[1] ?? ""
		};
	};
}
/**
* Where one line of a fenced block, its "\r" already stripped, closes the
* block, or null when it doesn't. The completed parser and the streamer both
* ask this, so they can't disagree about where a block ends.
*
* - A line holding only ``` closes any block, whitespace around it allowed
*   (the whitespace `trim()` removes), and the whole line goes with it.
* - With `json`, for blocks whose body is JSON (question, controls, view),
*   the first ``` outside a JSON string closes the block too, wherever it sits
*   on the line: what precedes it is the last of the body, and what follows
*   it stays prose. A ``` inside a string, such as a code fence in a Markdown
*   component's value, never closes the block, unless the string is still
*   open at the end of the line, which no valid JSON is.
*
* `bodyTail` is the part of the line that belongs to the body; `end` is where
* the block ends within the line.
*/
function closingLine(line, json) {
	if (line.trim() === "```") return {
		bodyTail: "",
		end: line.length
	};
	if (!json) return null;
	let inString = false;
	for (let i = 0; i < line.length; i += 1) {
		const char = line[i];
		if (inString) {
			if (char === "\\") i += 1;
			else if (char === "\"") inString = false;
		} else if (char === "\"") inString = true;
		else if (char === "`" && line.startsWith("```", i)) {
			const after = i + 3;
			return {
				bodyTail: line.slice(0, i),
				end: line.slice(after).trim() === "" ? line.length : after
			};
		}
	}
	const trimmed = line.trimEnd();
	if (inString && trimmed.endsWith("```")) return {
		bodyTail: trimmed.slice(0, -3),
		end: line.length
	};
	return null;
}
/**
* The info string of an opening fence line, by the completed parser's rule:
* the text right after the ``` up to trailing whitespace. Leading whitespace
* stays, so "``` agent-view" names no agent block in either the parser or the
* streamer.
*/
function fenceInfo(afterFence) {
	let end = afterFence.length;
	if (afterFence[end - 1] === "\r") end -= 1;
	while (end > 0 && isLineSpace(afterFence[end - 1])) end -= 1;
	return afterFence.slice(0, end);
}
/** Whitespace that doesn't end a line. */
function isLineSpace(char) {
	return char !== "\r" && char !== "\n" && /\s/.test(char);
}
/**
* The finder for the first block of `kind`: a fence whose info string is
* exactly the kind's name (trailing spaces allowed), so an ordinary ```json
* block never matches. The opening fence starts a line, after optional spaces
* or tabs (an indented list item), as the streamer requires too; a fence
* mentioned mid-sentence stays prose. The block ends at the first line
* {@link closingLine} accepts, read one line at a time, so a ``` in the
* middle of a line (a code fence inside a JSON string, a JS template literal)
* never ends it early.
*/
function fencedBlockFinder(kind) {
	const open = new RegExp("(^|\\n)([ \\t]*)```" + kind.name + "[^\\S\\r\\n]*\\r?\\n", "g");
	return (raw) => {
		open.lastIndex = 0;
		const opening = open.exec(raw);
		if (!opening) return null;
		const bodyStart = opening.index + opening[0].length;
		const closing = findClosingLine(raw, bodyStart, kind.json);
		if (!closing) return null;
		return {
			index: opening.index + opening[1].length + opening[2].length,
			end: closing.end,
			body: closedBody(raw, bodyStart, closing)
		};
	};
}
/** The first line from `from` on that `closes`, given each line without its "\n", reads as a block's closing line: what of the line is still body, and where in the line the block ends. Null when no line does. */
function findLine(raw, from, closes) {
	for (let lineStart = from;;) {
		const newline = raw.indexOf("\n", lineStart);
		const lineEnd = newline === -1 ? raw.length : newline;
		const close = closes(raw.slice(lineStart, lineEnd));
		if (close) {
			const next = newline === -1 ? raw.length : newline + 1;
			return {
				lineStart,
				bodyTail: close.bodyTail,
				end: lineStart + close.end,
				next
			};
		}
		if (newline === -1) return null;
		lineStart = newline + 1;
	}
}
/** The first line from `from` on that closes a fenced block, read one line at a time by {@link closingLine}, so a ``` in the middle of a line (a code fence inside a JSON string, a JS template literal) never ends it early. Null when no line does. */
function findClosingLine(raw, from, json) {
	return findLine(raw, from, (line) => closingLine(line.replace(/\r$/, ""), json));
}
/** The body of a block that opens at `bodyStart` and closes at `closing`: the lines before the closing one, without the line break that ends them, then whatever part of the closing line is still body. */
function closedBody(raw, bodyStart, closing) {
	const lines = raw.slice(bodyStart, closing.lineStart);
	return closing.bodyTail === "" ? lines.replace(/\r?\n$/, "") : lines + closing.bodyTail;
}
/**
* `raw` with the block cut out. Removing a block from the middle of a message
* leaves the blank lines that bracketed it stacked together, so those collapse
* to one blank line and the result is trimmed.
*/
function withoutBlock(raw, block) {
	return (raw.slice(0, block.index) + raw.slice(block.end)).replace(/\n{3,}/g, "\n\n").trim();
}
/** `raw` with each of `blocks` cut out, in any order, none overlapping another or a kept block. A run of three or more line breaks, LF or CRLF, collapses to its first two, and the result is trimmed, except within `kept`: blocks left in the text, whose bodies stay exactly as written, blank lines and trailing whitespace included. With nothing kept, the whole text is tidied as it always was. {@link withoutBlock} keeps its LF-only rule, so the default reader's text stays as it was. */
function withoutBlocks(raw, blocks, kept = []) {
	const marks = [...blocks.map((span) => ({
		...span,
		keep: false
	})), ...kept.map((span) => ({
		...span,
		keep: true
	}))].sort((a, b) => a.index - b.index);
	/** The text left, as runs: prose, which is tidied, and kept blocks, which aren't. */
	const runs = [];
	let prose = "";
	let from = 0;
	for (const mark of marks) {
		prose += raw.slice(from, mark.index);
		if (mark.keep) {
			runs.push({
				text: prose,
				keep: false
			}, {
				text: raw.slice(mark.index, mark.end),
				keep: true
			});
			prose = "";
		}
		from = mark.end;
	}
	runs.push({
		text: prose + raw.slice(from),
		keep: false
	});
	return runs.map(({ text, keep }, at) => {
		if (keep) return text;
		let tidied = text.replace(/(\r?\n)(\r?\n)(?:\r?\n)+/g, "$1$2");
		if (at === 0) tidied = tidied.trimStart();
		if (at === runs.length - 1) tidied = tidied.trimEnd();
		return tidied;
	}).join("");
}
/** `line` read as an opening fence, as the streamer reads one: a ``` after `indent` spaces or tabs, then the info string. Undefined for any other line. */
function openingFence(line) {
	const opening = /^[ \t]*```/.exec(line);
	if (!opening) return void 0;
	return {
		indent: opening[0].length - 3,
		info: fenceInfo(line.slice(opening[0].length))
	};
}
/**
* Finds the first block and decodes its body. A block that `decode` rejects
* with null stays in the prose as plain text: a slightly raw message beats a
* dropped one.
*/
function extractBlock(raw, find, decode) {
	const block = find(raw);
	if (!block) return {
		text: raw,
		value: null
	};
	const value = decode(block.body);
	if (value === null) return {
		text: raw,
		value: null
	};
	return {
		text: withoutBlock(raw, block),
		value
	};
}
//#endregion
//#region src/guards.ts
/**
* Type guards, parsing helpers, and object helpers shared by the validators.
* Internal: not re-exported from either entry.
*/
/**
* Whether `key` is an own property of `object`, so a lookup by an untrusted
* key can't land on an inherited member such as `constructor` or
* `__proto__`. Spelled out instead of `Object.hasOwn`, which the client entry
* can't assume: it runs in browsers older than Safari 15.4 and Chrome 93.
*/
function hasOwn(object, key) {
	return Object.prototype.hasOwnProperty.call(object, key);
}
/** A plain object: not null, not an array. */
function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
/** A string with at least one non-whitespace character. */
function hasText(value) {
	return typeof value === "string" && value.trim() !== "";
}
/** A string other than `""`. Whitespace counts. */
function isNonEmptyString(value) {
	return typeof value === "string" && value !== "";
}
/** A number other than NaN and the infinities. */
function isFiniteNumber(value) {
	return typeof value === "number" && Number.isFinite(value);
}
/** A non-negative safe integer: a message index, a count, a byte size. */
function isIndex(value) {
	return Number.isSafeInteger(value) && value >= 0;
}
/** A positive safe integer: image dimensions, byte caps. */
function isPositiveIndex(value) {
	return Number.isSafeInteger(value) && value > 0;
}
/** An id an agent may give a control or a view component: a letter, then
* letters, digits, `_` or `-`. */
const ID_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]*$/;
/** `text` as JSON. A text that doesn't parse is reported apart from one that
* parses to `null`. */
function parseJson(text) {
	try {
		return {
			ok: true,
			value: JSON.parse(text)
		};
	} catch {
		return { ok: false };
	}
}
/**
* A guard for one member of a string union. Taking a `Record` instead of a
* list makes the compiler demand every member, so the guard cannot fall
* behind the union it checks.
*/
function memberOf(members) {
	return (value) => typeof value === "string" && hasOwn(members, value);
}
/**
* Copies `props` without its `undefined`-valued keys, in the same order. Under
* `exactOptionalPropertyTypes` an optional field must be absent rather than
* `undefined`; this states that once instead of a conditional spread per field.
*/
function definedProps(props) {
	const out = {};
	for (const key of Object.keys(props)) if (props[key] !== void 0) out[key] = props[key];
	return out;
}
//#endregion
//#region src/question.ts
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
/** Upper bound on rendered option chips — the agent is asked for 2–6; this is
* a defensive ceiling so a runaway block can't flood the client. */
const MAX_OPTIONS = 8;
/** Defensive length ceilings against a runaway block, not a style rule: an option that explains itself in a sentence or two still renders, since cards wrap long labels. Over-length questions invalidate the block; over-length options are skipped. */
const MAX_QUESTION_LENGTH = 500;
const MAX_OPTION_LENGTH = 500;
const findBlock$4 = fencedBlockFinder(BLOCK_KINDS.question);
function parseQuestionBlock(raw) {
	const { text, value } = extractBlock(raw, findBlock$4, parseBlockBody);
	return {
		text,
		question: value
	};
}
function parseBlockBody(body) {
	const parsed = parseJson(body.trim());
	if (!parsed.ok || !isRecord(parsed.value)) return null;
	const obj = parsed.value;
	const items = validateQuestionList("questions" in obj ? obj.questions : [obj]);
	if (!items) return null;
	const [first, ...rest] = items;
	return rest.length > 0 || first.multi === true ? {
		...first,
		questions: items
	} : first;
}
/**
* A form's questions: a non-empty array, every entry a valid question. Any bad
* question spoils the list: dropping one silently would leave the agent
* waiting on an answer the user was never asked for. Shared with the wire
* decoder, so a question event obeys the rules its block did.
*/
function validateQuestionList(value) {
	if (!Array.isArray(value) || value.length === 0) return null;
	const items = [];
	for (const entry of value) {
		const item = validateQuestionItem(entry);
		if (!item) return null;
		items.push(item);
	}
	return items;
}
/**
* One question, trimmed and bounded: a non-empty question of at most
* {@link MAX_QUESTION_LENGTH}, at least one option, unique options after
* trimming, at most {@link MAX_OPTIONS}, and a boolean `multi` when set.
* Options with no label, blank and over-length ones are skipped. Shared with
* the wire decoder.
*
* An agent whose CLI has a question tool of its own often writes that tool's shape here, so it is read too: `{ label, description }` options give their label, and `multiple` (OpenCode) or `multiSelect` (Claude) stands in for `multi`.
*/
function validateQuestionItem(entry) {
	if (!isRecord(entry)) return null;
	const obj = entry;
	if (typeof obj.question !== "string") return null;
	const question = obj.question.trim();
	if (!question || question.length > MAX_QUESTION_LENGTH) return null;
	const multi = [
		obj.multi,
		obj.multiple,
		obj.multiSelect
	].find((flag) => flag !== void 0);
	if (multi !== void 0 && typeof multi !== "boolean") return null;
	if (!Array.isArray(obj.options)) return null;
	const options = [];
	const seen = /* @__PURE__ */ new Set();
	for (const opt of obj.options) {
		const label = isRecord(opt) ? opt.label : opt;
		if (typeof label !== "string") continue;
		const trimmed = label.trim();
		if (trimmed && trimmed.length <= MAX_OPTION_LENGTH && !seen.has(trimmed)) {
			seen.add(trimmed);
			options.push(trimmed);
		}
		if (options.length >= MAX_OPTIONS) break;
	}
	if (options.length < 1) return null;
	return multi === true ? {
		question,
		options,
		multi: true
	} : {
		question,
		options
	};
}
/** Text on one line: line breaks and runs of spaces become one space. */
function oneLine(text) {
	return text.replace(/\s+/g, " ").trim();
}
/**
* A form card's reply, as the next user turn: one numbered line per question,
* `1. Question → Answer`, several answers joined by `; `, and `(skipped)` for
* a question left unanswered. `answers[i]` holds question `i`'s picked labels
* and any typed text; blank ones are dropped.
*/
function formatQuestionAnswers(items, answers) {
	return items.map((item, index) => {
		const picked = (answers[index] ?? []).map(oneLine).filter(Boolean);
		return `${index + 1}. ${oneLine(item.question)} → ${picked.length > 0 ? picked.join("; ") : "(skipped)"}`;
	}).join("\n");
}
//#endregion
//#region src/controls.ts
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
/** Defensive ceilings — the agent is asked for less; a runaway block should
* degrade to plain text rather than flood the client. */
const MAX_CONTROLS = 12;
const MAX_SELECT_OPTIONS = 12;
const MAX_LABEL_LENGTH = 40;
const MAX_TITLE_LENGTH = 60;
/**
* Validates an unknown JSON value into the core ControlsSpec. Any violation
* returns null — malformed blocks are left in the message as plain text.
* Unknown fields (app extensions) are ignored, not rejected: extension
* validation belongs to the app validator layered on top.
*/
function validateControls(value) {
	if (!isRecord(value)) return null;
	const obj = value;
	let title;
	if (obj.title !== void 0) {
		if (typeof obj.title !== "string" || obj.title.length > MAX_TITLE_LENGTH) return null;
		const trimmed = obj.title.trim();
		if (trimmed) title = trimmed;
	}
	if (!Array.isArray(obj.controls)) return null;
	if (obj.controls.length < 1 || obj.controls.length > MAX_CONTROLS) return null;
	const controls = [];
	const ids = /* @__PURE__ */ new Set();
	for (const entry of obj.controls) {
		const control = validateControl(entry);
		if (!control || ids.has(control.id)) return null;
		ids.add(control.id);
		controls.push(control);
	}
	return {
		...title === void 0 ? {} : { title },
		controls
	};
}
function validateControl(value) {
	if (!isRecord(value)) return null;
	const obj = value;
	if (typeof obj.id !== "string" || !ID_PATTERN.test(obj.id)) return null;
	if (typeof obj.label !== "string") return null;
	const label = obj.label.trim();
	if (!label || label.length > MAX_LABEL_LENGTH) return null;
	switch (obj.type) {
		case "slider": {
			const { min, max, step, value: initial } = obj;
			if (!isFiniteNumber(min) || !isFiniteNumber(max) || min >= max) return null;
			if (step !== void 0 && (!isFiniteNumber(step) || step <= 0)) return null;
			let unit;
			if (obj.unit !== void 0) {
				if (typeof obj.unit !== "string") return null;
				const trimmed = obj.unit.trim();
				if (trimmed) unit = trimmed;
			}
			if (!isFiniteNumber(initial)) return null;
			const clamped = Math.min(max, Math.max(min, initial));
			return {
				id: obj.id,
				type: "slider",
				label,
				min,
				max,
				...definedProps({
					step,
					unit
				}),
				value: clamped
			};
		}
		case "color": {
			if (typeof obj.value !== "string") return null;
			const color = obj.value.trim();
			if (!color) return null;
			return {
				id: obj.id,
				type: "color",
				label,
				value: color
			};
		}
		case "select": {
			if (!Array.isArray(obj.options)) return null;
			const options = [];
			for (const opt of obj.options) {
				if (typeof opt !== "string") return null;
				const trimmed = opt.trim();
				if (!trimmed) return null;
				options.push(trimmed);
			}
			if (options.length < 2 || options.length > MAX_SELECT_OPTIONS) return null;
			if (typeof obj.value !== "string" || !options.includes(obj.value.trim())) return null;
			return {
				id: obj.id,
				type: "select",
				label,
				options,
				value: obj.value.trim()
			};
		}
		default: return null;
	}
}
/** Initial values keyed by control id — the panel's starting state. */
function initialControlValues(spec) {
	const values = {};
	for (const control of spec.controls) values[control.id] = control.value;
	return values;
}
/** Loose equality over value maps: `4` and `"4"` compare equal because range
* inputs report strings while specs carry numbers. */
function valuesEqual(a, b) {
	if (a === void 0 || b === void 0) return a === b;
	const aKeys = Object.keys(a);
	const bKeys = Object.keys(b);
	if (aKeys.length !== bKeys.length) return false;
	for (const key of aKeys) {
		if (!(key in b)) return false;
		if (String(a[key]) !== String(b[key])) return false;
	}
	return true;
}
const findBlock$3 = fencedBlockFinder(BLOCK_KINDS.controls);
function parseControlsBlock(raw, validate = validateControls) {
	const { text, value } = extractBlock(raw, findBlock$3, (body) => {
		const parsed = parseJson(body.trim());
		return parsed.ok ? validate(parsed.value) : null;
	});
	return {
		text,
		controls: value
	};
}
//#endregion
//#region src/view.ts
/**
* The ```agent-view``` grammar: a generative-UI view composed from a fixed
* component catalog, one JSON object per line.
*
* The catalog is the whole security and coherence story. The agent can only
* name components defined here; it picks semantics (variants, levels,
* statuses) and never pixels (no color/spacing/font props anywhere). Each
* entry pairs its zod schema with the prompt line that teaches it, so the
* validator and the prompt live one line apart and a test keeps VIEW_PROMPT
* covering every entry.
*
* Degradation rules mirror controls.ts: an invalid line is skipped and the
* rest of the view renders; a view with no valid root degrades to plain
* text. Component references form a tree — each id renders at most once, and
* repeat, cyclic, dangling, or too-deep references are pruned rather than
* failing the view.
*/
/** Client-local state variables: `$region`, `$granularity`. */
const BIND_RE = /^\$[a-zA-Z][a-zA-Z0-9_]*$/;
const id = z.string().regex(ID_PATTERN).max(40);
/** A child reference: the same shape as the id it points at. */
const ref = id;
const bind = z.string().regex(BIND_RE);
const children = z.array(ref).max(40);
const label = z.string().min(1).max(80);
const shortText = z.string().max(500);
const longText = z.string().max(2e4);
const cell = z.union([
	z.string().max(500),
	z.number(),
	z.boolean(),
	z.null()
]);
function component(type, shape) {
	return z.object({
		id,
		type: z.literal(type),
		...shape
	});
}
const button = component("Button", {
	label,
	variant: z.enum([
		"primary",
		"secondary",
		"ghost"
	]).optional(),
	/** Template sent as the next user turn; `{$var}` interpolates input state. */
	message: z.string().min(1).max(1e3).optional(),
	/** External link opened in a new tab. Web-only schemes: z.url() alone
	* admits javascript:/data:, and a click on those would execute
	* agent-authored code in the app origin. */
	href: z.string().url().max(2e3).regex(/^https?:\/\//i).optional()
}).refine((b) => b.message === void 0 !== (b.href === void 0), { message: "Button requires exactly one of message or href" });
/**
* Every component the agent may emit. `prompt` is the exact line VIEW_PROMPT
* teaches for the entry — keep it terse: shape, then when to use it.
*/
const VIEW_CATALOG = {
	Section: {
		schema: component("Section", {
			title: label.optional(),
			subtitle: shortText.optional(),
			children
		}),
		prompt: "Section {title?, subtitle?, children[]} — top-level report region with a heading"
	},
	Grid: {
		schema: component("Grid", {
			columns: z.number().int().min(2).max(4).optional(),
			children
		}),
		prompt: "Grid {columns? 2-4, children[]} — side-by-side cards/stats; collapses on phones"
	},
	Stack: {
		schema: component("Stack", {
			direction: z.enum(["row", "column"]).optional(),
			gap: z.enum([
				"s",
				"m",
				"l"
			]).optional(),
			children
		}),
		prompt: "Stack {direction?, gap?, children[]} — plain vertical (default) or horizontal group"
	},
	Card: {
		schema: component("Card", {
			title: label.optional(),
			children
		}),
		prompt: "Card {title?, children[]} — bordered grouping inside a Grid or Section"
	},
	Divider: {
		schema: component("Divider", {}),
		prompt: "Divider {} — horizontal rule"
	},
	Heading: {
		schema: component("Heading", {
			level: z.number().int().min(1).max(4),
			text: label
		}),
		prompt: "Heading {level 1-4, text}"
	},
	Text: {
		schema: component("Text", {
			value: longText,
			variant: z.enum([
				"body",
				"caption",
				"muted"
			]).optional()
		}),
		prompt: "Text {value, variant?: body|caption|muted} — one plain paragraph"
	},
	Markdown: {
		schema: component("Markdown", { value: longText }),
		prompt: "Markdown {value} — rich prose: links, lists, inline code"
	},
	Badge: {
		schema: component("Badge", {
			label,
			variant: z.enum([
				"neutral",
				"info",
				"success",
				"warn",
				"error"
			]).optional()
		}),
		prompt: "Badge {label, variant?: neutral|info|success|warn|error} — small status chip"
	},
	Callout: {
		schema: component("Callout", {
			variant: z.enum([
				"info",
				"success",
				"warn",
				"error"
			]),
			title: label.optional(),
			children
		}),
		prompt: "Callout {variant: info|success|warn|error, title?, children[]} — highlighted finding"
	},
	Stat: {
		schema: component("Stat", {
			label,
			value: z.string().min(1).max(40),
			delta: z.string().max(40).optional(),
			trend: z.enum([
				"up",
				"down",
				"flat"
			]).optional(),
			spark: z.array(z.number()).max(60).optional()
		}),
		prompt: "Stat {label, value, delta?, trend?: up|down|flat, spark?: number[]} — KPI tile"
	},
	Table: {
		schema: component("Table", {
			columns: z.array(z.object({
				key: z.string().min(1).max(40),
				label,
				align: z.enum([
					"left",
					"center",
					"right"
				]).optional(),
				format: z.enum([
					"number",
					"percent",
					"date"
				]).optional()
			})).min(1).max(12),
			rows: z.array(z.record(z.string(), cell)).max(200),
			sortable: z.boolean().optional()
		}),
		prompt: "Table {columns: {key,label,align?,format?: number|percent|date}[], rows, sortable?} — aggregate first, ≤200 rows"
	},
	Chart: {
		schema: component("Chart", {
			kind: z.enum([
				"line",
				"bar",
				"area",
				"pie",
				"scatter",
				"heatmap"
			]),
			series: z.array(z.object({
				label,
				points: z.array(z.object({
					x: z.union([z.string().max(40), z.number()]),
					y: z.number()
				})).max(300)
			})).min(1).max(8),
			xLabel: label.optional(),
			yLabel: label.optional()
		}),
		prompt: "Chart {kind: line|bar|area|pie|scatter|heatmap, series: {label, points:{x,y}[]}[], xLabel?, yLabel?} — downsample to ≤300 points"
	},
	Progress: {
		schema: component("Progress", {
			label: label.optional(),
			value: z.number(),
			max: z.number().positive().optional()
		}),
		prompt: "Progress {label?, value, max?} — completion bar"
	},
	Code: {
		schema: component("Code", {
			value: longText,
			language: z.string().max(24).optional(),
			filename: z.string().max(200).optional(),
			highlight: z.array(z.tuple([z.number().int().positive(), z.number().int().positive()])).max(20).optional()
		}),
		prompt: "Code {value, language?, filename?, highlight?: [from,to][]} — syntax-highlighted source"
	},
	Diff: {
		schema: component("Diff", {
			value: longText,
			filename: z.string().max(200).optional()
		}),
		prompt: "Diff {value (unified diff), filename?} — colored add/remove rendering"
	},
	Diagram: {
		schema: component("Diagram", { source: z.string().min(1).max(1e4) }),
		prompt: "Diagram {source} — Mermaid: flowcharts, sequence, architecture sketches"
	},
	Timeline: {
		schema: component("Timeline", { items: z.array(z.object({
			label,
			detail: shortText.optional(),
			status: z.enum([
				"done",
				"active",
				"pending",
				"failed"
			])
		})).min(1).max(50) }),
		prompt: "Timeline {items: {label, detail?, status: done|active|pending|failed}[]} — ordered narrative"
	},
	Tabs: {
		schema: component("Tabs", { items: z.array(z.object({
			label,
			children
		})).min(2).max(8) }),
		prompt: "Tabs {items: {label, children[]}[]} — switch between sub-sections locally"
	},
	Details: {
		schema: component("Details", {
			summary: label,
			children,
			open: z.boolean().optional()
		}),
		prompt: "Details {summary, children[], open?} — collapsible section for secondary depth"
	},
	Image: {
		schema: component("Image", {
			src: z.string().url().max(2e3),
			alt: shortText,
			caption: shortText.optional()
		}),
		prompt: "Image {src, alt, caption?}"
	},
	Input: {
		schema: component("Input", {
			bind,
			label,
			placeholder: shortText.optional(),
			value: shortText.optional()
		}),
		prompt: "Input {bind: $var, label, placeholder?, value?} — free text"
	},
	Select: {
		schema: component("Select", {
			bind,
			label,
			options: z.array(z.string().min(1).max(80)).min(2).max(24),
			value: z.string().max(80)
		}),
		prompt: "Select {bind: $var, label, options[], value}"
	},
	Slider: {
		schema: component("Slider", {
			bind,
			label,
			min: z.number(),
			max: z.number(),
			step: z.number().positive().optional(),
			value: z.number()
		}),
		prompt: "Slider {bind: $var, label, min, max, step?, value}"
	},
	Checkbox: {
		schema: component("Checkbox", {
			bind,
			label,
			checked: z.boolean().optional()
		}),
		prompt: "Checkbox {bind: $var, label, checked?}"
	},
	DateRange: {
		schema: component("DateRange", {
			bind,
			label,
			start: z.string().max(20).optional(),
			end: z.string().max(20).optional()
		}),
		prompt: "DateRange {bind: $var, label, start?, end?} — ISO dates"
	},
	Button: {
		schema: button,
		prompt: "Button {label, variant?: primary|secondary|ghost, message? | href?} — message templates send \"{$var}\"-interpolated text as the next user turn; href opens a link. Exactly one of the two."
	}
};
/** Defensive ceilings — beyond them a block degrades to plain text. */
const MAX_COMPONENTS = 100;
const MAX_DEPTH = 10;
const MAX_BLOCK_BYTES = 65536;
/** Input-side work bound: entries past this are never schema-validated, so a
* hostile frame cannot buy unbounded parse work. Generous headroom over the
* render cap keeps legitimate skipped-line noise from starving late ids. */
const MAX_VALIDATED_ENTRIES = MAX_COMPONENTS * 4;
/** Validates one component line against the catalog — the per-line half of
* {@link validateViewSpec}, exported for streamed `view_line` delivery where
* whole-graph validation cannot run yet. */
function validateViewComponent(value) {
	if (!isRecord(value)) return null;
	const { type } = value;
	if (typeof type !== "string") return null;
	if (!hasOwn(VIEW_CATALOG, type)) return null;
	const parsed = VIEW_CATALOG[type].schema.safeParse(value);
	return parsed.success ? parsed.data : null;
}
/** The ids a component renders as children, in slot order. */
function childRefs(c) {
	if ("children" in c) return c.children;
	if (c.type === "Tabs") return c.items.flatMap((item) => item.children);
	return [];
}
/** Returns a copy of the component keeping only child refs in `keep`, each
* once across all of its slots, in first-occurrence order. */
function withPrunedRefs(c, keep) {
	const seen = /* @__PURE__ */ new Set();
	const prune = (refs) => refs.filter((child) => {
		if (seen.has(child) || !keep(child)) return false;
		seen.add(child);
		return true;
	});
	if ("children" in c) return {
		...c,
		children: prune(c.children)
	};
	if (c.type === "Tabs") return {
		...c,
		items: c.items.map((item) => ({
			...item,
			children: prune(item.children)
		}))
	};
	return c;
}
/**
* Validates an unknown `{ components }` value into a ViewSpec. Invalid
* components are skipped, duplicate ids keep the first occurrence, and the
* reference graph is reduced to a tree: reachable from `root`, each id
* rendered at most once, repeat/cyclic/dangling/too-deep references pruned.
* Returns null when no valid `root` component exists.
*/
function validateViewSpec(value) {
	if (!isRecord(value)) return null;
	const raw = value.components;
	if (!Array.isArray(raw)) return null;
	const byId = /* @__PURE__ */ new Map();
	for (const entry of raw.slice(0, MAX_VALIDATED_ENTRIES)) {
		const parsed = validateViewComponent(entry);
		if (parsed && !byId.has(parsed.id)) byId.set(parsed.id, parsed);
	}
	const root = byId.get("root");
	if (!root) return null;
	const placed = /* @__PURE__ */ new Set(["root"]);
	const ordered = [];
	const visit = (component, depth) => {
		const keep = (child) => {
			if (depth >= MAX_DEPTH || placed.size >= MAX_COMPONENTS) return false;
			if (placed.has(child) || !byId.has(child)) return false;
			placed.add(child);
			return true;
		};
		const pruned = withPrunedRefs(component, keep);
		ordered.push(pruned);
		for (const child of childRefs(pruned)) visit(byId.get(child), depth + 1);
	};
	visit(root, 1);
	return { components: ordered };
}
const findBlock$2 = fencedBlockFinder(BLOCK_KINDS.view);
/**
* Extracts the first ```agent-view``` block: one JSON component per line.
* Malformed or unknown lines are skipped; a block with no valid root (or one
* over the size ceiling) is left in the prose as plain text, exactly like a
* malformed controls block.
*/
function parseViewBlock(raw) {
	const { text, value } = extractBlock(raw, findBlock$2, (body) => {
		if (utf8Length(body) > MAX_BLOCK_BYTES) return null;
		const components = [];
		for (const line of body.split(/\r?\n/)) {
			const trimmed = line.trim();
			if (!trimmed) continue;
			const parsed = parseJson(trimmed);
			if (parsed.ok) components.push(parsed.value);
		}
		return validateViewSpec({ components });
	});
	return {
		text,
		view: value
	};
}
/** The prompt section that teaches the view grammar. Injected alongside
* QUESTION_PROMPT via --append-system-prompt / developerInstructions; a test
* asserts every catalog entry appears here, so prompt and validator move
* together. */
const VIEW_PROMPT = [
	"- This conversation is in visualization mode: the user has explicitly asked for visual replies. Default to answering with a view, not only for formal reports — reach for one whenever the reply contains numbers, comparisons, trends, rankings, prices, options, steps, or entities with attributes. If you are about to write a paragraph carrying three or more figures, put them in components instead; even a single key number deserves a Stat or Callout. Plain prose alone is right only when there is genuinely nothing to structure (a yes/no, a pure opinion).",
	"- Lead with a sentence or two of prose when context helps, then end the message with the view block (at most one per message):",
	"  ```" + BLOCK_KINDS.view.name,
	"  {\"id\":\"root\",\"type\":\"Section\",\"title\":\"Weekly usage\",\"children\":[\"kpis\",\"detail\"]}",
	"  {\"id\":\"kpis\",\"type\":\"Grid\",\"children\":[\"s1\",\"s2\"]}",
	"  {\"id\":\"s1\",\"type\":\"Stat\",\"label\":\"Turns\",\"value\":\"482\",\"trend\":\"up\"}",
	"  {\"id\":\"s2\",\"type\":\"Stat\",\"label\":\"Errors\",\"value\":\"3\",\"trend\":\"down\"}",
	"  {\"id\":\"detail\",\"type\":\"Text\",\"value\":\"Traffic grew 12% week over week.\"}",
	"  ```",
	"- Rules: one JSON object per line, no wrapping array. The entry component MUST have id \"root\". Containers reference children by id; define every referenced id. Keep views under ~40 components. Aggregate data first — tables ≤200 rows, chart series ≤300 points.",
	"- Pick components for meaning, never styling — there are no color or layout-tuning props. Inputs write client-side $vars; a Button's message template (\"Rerun for {$region}\") sends the interpolated text as the user's next message. Use href Buttons for external links.",
	"- Never invent data to fill a view: visualize the real numbers you have, fetching or computing them first when tools allow. When the data genuinely isn't available, say so in prose or a Callout rather than charting placeholders.",
	"- Catalog:",
	...Object.entries(VIEW_CATALOG).map(([name, entry]) => `  - ${name}: ${entry.prompt.replace(`${name} `, "")}`)
].join("\n");
//#endregion
//#region src/plan.ts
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
/** Defensive ceiling on the plan body, in UTF-8 bytes. Plans are long-form documents, and a host may ask for one as a complete HTML page, so this matches the html block's ceiling; it only exists so a runaway generation can't flood clients through one event. */
const MAX_PLAN_BYTES = 262144;
/** Matches the first plan block. Both tags must sit on their own line
* (surrounding whitespace allowed) so an inline mention of the tag in prose
* is never mistaken for a block. Non-greedy: stops at the first closing tag. */
const findBlock$1 = splitPatternFinder(/(?:^|\n)[^\S\r\n]*<proposed_plan>[^\S\r\n]*\r?\n/g, /(?:([\s\S]*?)\r?\n)??[^\S\r\n]*<\/proposed_plan>[^\S\r\n]*\r?(?=\n|$)/y);
/** The first ATX heading in the plan markdown, used as the card title.
* Scans line by line so `# comment` lines inside fenced code blocks are never
* mistaken for headings; per CommonMark, only a closing marker of the same
* character and at least the opening's length ends a fence. */
function planTitle(planMarkdown) {
	let fence = null;
	for (const line of planMarkdown.split(/\r\n|\n|\r/)) {
		const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
		if (marker) {
			const rest = line.slice(line.indexOf(marker) + marker.length);
			if (!fence) {
				if (marker[0] === "~" || !rest.includes("`")) fence = {
					char: marker[0],
					length: marker.length
				};
			} else if (marker[0] === fence.char && marker.length >= fence.length && /^[ \t]*$/.test(rest)) fence = null;
			continue;
		}
		if (fence) continue;
		const heading = /^ {0,3}#{1,6}(?:[ \t]+(.*))?$/.exec(line)?.[1]?.replace(/(?:^[ \t]*|[ \t]+)#+[ \t]*$/, "").trim();
		if (heading && heading.length > 0) return heading;
	}
	return null;
}
/** A plan block's body as the plan it holds, or null when it is blank or over the ceiling. */
function decodePlan(body) {
	const planMarkdown = body.replace(/\r\n/g, "\n").trim();
	if (!planMarkdown || utf8Length(planMarkdown) > MAX_PLAN_BYTES) return null;
	return {
		planMarkdown,
		title: planTitle(planMarkdown)
	};
}
function parseProposedPlan(raw) {
	const { text, value } = extractBlock(raw, findBlock$1, decodePlan);
	return {
		text,
		plan: value
	};
}
/** A line, without its "\n", that holds a plan tag alone, by the line rules of the block match above: surrounding spaces and tabs allowed. */
const TAG_LINE = /^[^\S\r\n]*<(\/?)proposed_plan>[^\S\r\n]*\r?$/;
/**
* The plan tag `line` holds alone, given without its "\n": `open`, `close`, or undefined for any other line. The streamer and the completed-message reader both find a plan's boundaries with it, one LF-terminated line at a time, so only an LF starts a line (a lone CR or U+2028 doesn't, as in the block match).
*/
function planTag(line) {
	const tag = TAG_LINE.exec(line);
	if (!tag) return void 0;
	return tag[1] === "" ? "open" : "close";
}
//#endregion
//#region src/html.ts
/**
* The ```agent-html``` grammar: a freeform generated page, streamed raw and
* rendered in a sandboxed frame — the escape hatch for layouts and
* interactions the component catalog can't express.
*
* Unlike a view, the block body is not validated structure: it is an HTML
* document the client morphs into the frame as it streams and re-mounts
* whole once complete. The only vocabulary the protocol fixes is the
* postMessage bridge between the frame and its host, defined here so both
* sides (and the prompt that teaches the in-page `AgentBridge` API) cannot
* drift.
*
* Degradation matches views: an empty or oversized block stays in the prose
* as plain text.
*/
/** Byte ceiling for a block; larger ones degrade to prose. */
const MAX_HTML_BYTES = 262144;
/** Longest text a frame's `AgentBridge.send` may submit as the next user
* message — mirrors the view catalog's Button message cap. */
const HTML_SEND_MAX = 1e3;
/**
* Validates a frame-origin postMessage payload. The frame runs agent-authored
* code, so the host treats its messages as untrusted input: unknown types,
* non-finite heights, and over-long send texts are rejected.
*/
function parseHtmlFrameMessage(data) {
	if (!isRecord(data)) return null;
	const { type } = data;
	if (type === "agent-html:ready") return { type };
	if (type === "agent-html:height") {
		const { height } = data;
		if (!isFiniteNumber(height) || height < 0) return null;
		return {
			type,
			height
		};
	}
	if (type === "agent-html:send") {
		const { text } = data;
		if (typeof text !== "string" || text.length === 0 || text.length > 1e3) return null;
		return {
			type,
			text
		};
	}
	return null;
}
/** Finds the first agent-html fenced block. The closing fence must sit alone
* on its own line (optional surrounding whitespace) so backticks inside the
* document, a JS template literal or a ```js example line, cannot end the
* block early. */
const findBlock = fencedBlockFinder(BLOCK_KINDS.html);
/**
* Extracts the first ```agent-html``` block. An empty or oversized block is
* left in the prose as plain text, exactly like a rootless view block.
*/
function parseHtmlBlock(raw) {
	const { text, value } = extractBlock(raw, findBlock, (rawBody) => {
		const body = rawBody.replace(/\r\n/g, "\n");
		return utf8Length(body) > MAX_HTML_BYTES || body.trim().length === 0 ? null : body;
	});
	return {
		text,
		html: value
	};
}
//#endregion
export { BLOCK_KINDS as A, isTerminalEvent as B, isFiniteNumber as C, isRecord as D, isPositiveIndex as E, findLine as F, normalizeChatTitle as G, CHAT_TITLE_MAX_LENGTH as H, openingFence as I, truncateChatTitle as J, stripCodeFence as K, utf8Length as L, closingLine as M, fenceInfo as N, memberOf as O, findClosingLine as P, withoutBlocks as R, hasText as S, isNonEmptyString as T, CHAT_TITLE_RECENT_MESSAGE_LIMIT as U, threadTitleEvent as V, fallbackChatTitle as W, parseQuestionBlock as _, parseProposedPlan as a, definedProps as b, VIEW_PROMPT as c, validateViewSpec as d, initialControlValues as f, formatQuestionAnswers as g, valuesEqual as h, decodePlan as i, closedBody as j, parseJson as k, parseViewBlock as l, validateControls as m, parseHtmlBlock as n, planTag as o, parseControlsBlock as p, toChatTitleMessages as q, parseHtmlFrameMessage as r, VIEW_CATALOG as s, HTML_SEND_MAX as t, validateViewComponent as u, validateQuestionItem as v, isIndex as w, hasOwn as x, validateQuestionList as y, PROTOCOL_VERSION as z };

//# sourceMappingURL=html-BAEnj2mV.js.map