import { A as BLOCK_KINDS, B as isTerminalEvent, C as isFiniteNumber, D as isRecord, E as isPositiveIndex, G as normalizeChatTitle, H as CHAT_TITLE_MAX_LENGTH, J as truncateChatTitle, O as memberOf, S as hasText, T as isNonEmptyString, U as CHAT_TITLE_RECENT_MESSAGE_LIMIT, V as threadTitleEvent, W as fallbackChatTitle, _ as parseQuestionBlock, a as parseProposedPlan, b as definedProps, c as VIEW_PROMPT, d as validateViewSpec, f as initialControlValues, g as formatQuestionAnswers, h as valuesEqual, l as parseViewBlock, m as validateControls, n as parseHtmlBlock, p as parseControlsBlock, q as toChatTitleMessages, r as parseHtmlFrameMessage, s as VIEW_CATALOG, t as HTML_SEND_MAX, u as validateViewComponent, v as validateQuestionItem, w as isIndex, x as hasOwn, y as validateQuestionList, z as PROTOCOL_VERSION } from "./html-BAEnj2mV.js";
//#region src/decode.ts
const isBackgroundAgentStatus = memberOf({
	pending: true,
	running: true,
	completed: true,
	failed: true,
	interrupted: true
});
const isMcpServerState = memberOf({
	connecting: true,
	connected: true,
	failed: true,
	"needs-auth": true,
	disabled: true
});
const isElicitationAction = memberOf({
	accept: true,
	decline: true,
	cancel: true
});
const isPendingKind = memberOf({
	steer: true,
	queue: true
});
const isAbortReason = memberOf({
	user: true,
	timeout: true
});
const isCompactionPhase = memberOf({
	started: true,
	finished: true,
	failed: true
});
const isCompactionTrigger = memberOf({
	manual: true,
	auto: true
});
const isBlockErrorReason = memberOf({ too_large: true });
const isBlockEndForm = memberOf({ text: true });
function toolFields({ summary, details, nestedToolNames }) {
	return definedProps({
		summary: typeof summary === "string" ? summary : void 0,
		details: isToolCallDetails(details) ? details : void 0,
		nestedToolNames: Array.isArray(nestedToolNames) && nestedToolNames.every(hasText) ? nestedToolNames : void 0
	});
}
const DECODERS = {
	session_started: ({ sessionId, protocolVersion }) => {
		if (typeof sessionId !== "string") return null;
		return {
			type: "session_started",
			sessionId,
			...typeof protocolVersion === "number" ? { protocolVersion } : {}
		};
	},
	assistant_text: ({ text }) => typeof text === "string" ? {
		type: "assistant_text",
		text
	} : null,
	assistant_text_delta: ({ index, delta }) => isIndex(index) && typeof delta === "string" ? {
		type: "assistant_text_delta",
		index,
		delta
	} : null,
	thinking_started: ({ index, startedAt }) => isIndex(index) && isFiniteNumber(startedAt) ? {
		type: "thinking_started",
		index,
		startedAt
	} : null,
	thinking: ({ text, startedAt, durationMs }) => typeof text === "string" ? {
		type: "thinking",
		text,
		...isFiniteNumber(startedAt) ? { startedAt } : {},
		...isFiniteNumber(durationMs) && durationMs >= 0 ? { durationMs } : {}
	} : null,
	thinking_delta: ({ index, delta }) => isIndex(index) && typeof delta === "string" ? {
		type: "thinking_delta",
		index,
		delta
	} : null,
	tool_use: ({ name, traceId, task, plan, ...rest }) => {
		if (typeof name !== "string") return null;
		return {
			type: "tool_use",
			name,
			...toolFields(rest),
			...definedProps({
				traceId: isPositiveIndex(traceId) ? traceId : void 0,
				task: decodeToolTask(task),
				plan: toolPlanItems(plan)
			})
		};
	},
	tool_update: ({ traceId, name, ...rest }) => isPositiveIndex(traceId) && hasText(name) ? {
		type: "tool_update",
		traceId,
		name,
		...toolFields(rest)
	} : null,
	question: (d) => {
		const first = validateQuestionItem(d);
		if (!first) return null;
		const questions = validateQuestionList(d.questions);
		return {
			type: "question",
			...first,
			...questions ? { questions } : {}
		};
	},
	plan: ({ planMarkdown, title }) => hasText(planMarkdown) ? {
		type: "plan",
		planMarkdown,
		title: typeof title === "string" ? title : null
	} : null,
	controls: (d) => {
		const spec = validateControls(d);
		return spec ? {
			type: "controls",
			spec
		} : null;
	},
	view: (d) => {
		const spec = validateViewSpec(d);
		return spec ? {
			type: "view",
			spec
		} : null;
	},
	view_line: ({ index, component }) => {
		if (!isIndex(index)) return null;
		const valid = validateViewComponent(component);
		return valid ? {
			type: "view_line",
			index,
			component: valid
		} : null;
	},
	html: ({ content }) => typeof content === "string" ? {
		type: "html",
		content
	} : null,
	html_delta: ({ index, delta }) => isIndex(index) && typeof delta === "string" ? {
		type: "html_delta",
		index,
		delta
	} : null,
	block_start: ({ id, name, index }) => isNonEmptyString(id) && isNonEmptyString(name) && isIndex(index) ? {
		type: "block_start",
		id,
		name,
		index
	} : null,
	block_delta: ({ id, delta }) => isNonEmptyString(id) && typeof delta === "string" ? {
		type: "block_delta",
		id,
		delta
	} : null,
	block: ({ id, name, content }) => isNonEmptyString(id) && isNonEmptyString(name) && typeof content === "string" ? {
		type: "block",
		id,
		name,
		content
	} : null,
	block_error: ({ id, reason }) => isNonEmptyString(id) && isBlockErrorReason(reason) ? {
		type: "block_error",
		id,
		reason
	} : null,
	block_end: ({ id, as }) => isNonEmptyString(id) && isBlockEndForm(as) ? {
		type: "block_end",
		id,
		as
	} : null,
	context_usage: ({ contextTokens, contextWindow, model }) => {
		if (!isIndex(contextTokens)) return null;
		return {
			type: "context_usage",
			contextTokens,
			...definedProps({
				contextWindow: isIndex(contextWindow) && contextWindow > 0 ? contextWindow : void 0,
				model: hasText(model) ? model : void 0
			})
		};
	},
	compaction: ({ id, phase, trigger, contextTokens, contextWindow, error }) => {
		if (!isNonEmptyString(id) || !isCompactionPhase(phase) || !isCompactionTrigger(trigger)) return null;
		return {
			type: "compaction",
			id,
			phase,
			trigger,
			...definedProps({
				contextTokens: isIndex(contextTokens) ? contextTokens : void 0,
				contextWindow: isIndex(contextWindow) && contextWindow > 0 ? contextWindow : void 0,
				error: hasText(error) ? error : void 0
			})
		};
	},
	thread_title: ({ title }) => hasText(title) ? {
		type: "thread_title",
		title
	} : null,
	background_agent_updated: ({ agent }) => {
		const valid = backgroundAgent(agent);
		return valid ? {
			type: "background_agent_updated",
			agent: valid
		} : null;
	},
	mcp_status: ({ servers }) => {
		const valid = listOf(servers, mcpServerStatus);
		return valid ? {
			type: "mcp_status",
			servers: valid
		} : null;
	},
	mcp_elicitation: ({ request }) => {
		const valid = mcpElicitation(request);
		return valid ? {
			type: "mcp_elicitation",
			request: valid
		} : null;
	},
	mcp_elicitation_resolved: ({ id, action }) => isNonEmptyString(id) && isElicitationAction(action) ? {
		type: "mcp_elicitation_resolved",
		id,
		action
	} : null,
	pending_messages: ({ revision, messages }) => {
		if (!isIndex(revision)) return null;
		const valid = listOf(messages, pendingMessage);
		return valid ? {
			type: "pending_messages",
			revision,
			messages: valid
		} : null;
	},
	user_message: ({ text, steerId, turnId, mode, ts, attachments: rawAttachments }) => {
		const attachments = attachmentRefs(rawAttachments);
		if (attachments === null || typeof text !== "string") return null;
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
			...attachments.length > 0 ? { attachments } : {}
		};
	},
	media: ({ attachments: rawAttachments, caption }) => {
		const attachments = listOf(rawAttachments, mediaAttachment);
		if (!attachments || attachments.length === 0) return null;
		if (caption !== void 0 && typeof caption !== "string") return null;
		return {
			type: "media",
			attachments,
			...caption !== void 0 && caption !== "" ? { caption } : {}
		};
	},
	stderr: ({ chunk }) => typeof chunk === "string" ? {
		type: "stderr",
		chunk
	} : null,
	done: ({ exitCode }) => ({
		type: "done",
		exitCode: typeof exitCode === "number" ? exitCode : -1
	}),
	aborted: ({ reason }) => ({
		type: "aborted",
		...isAbortReason(reason) ? { reason } : {}
	}),
	error: ({ message }) => ({
		type: "error",
		message: typeof message === "string" ? message : "unknown error"
	})
};
/**
* Validates a decoded SSE frame into the typed event union. Returns null for
* unknown event names and malformed payloads; clients skip those frames.
*/
function mapSseToChatEvent(ev) {
	if (typeof ev.event !== "string" || !hasOwn(DECODERS, ev.event)) return null;
	const decode = DECODERS[ev.event];
	return decode(typeof ev.data === "object" && ev.data !== null ? ev.data : {});
}
/** Every entry parsed, or null when the value isn't an array or any entry is
* malformed: a list is accepted whole or not at all. */
function listOf(value, parse) {
	if (!Array.isArray(value)) return null;
	const out = [];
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
function optionalFields(record) {
	let ok = true;
	const parse = (key, parser) => {
		const value = record[key];
		if (value === void 0 || value === null) return void 0;
		const parsed = parser(value);
		if (parsed !== null) return parsed;
		ok = false;
	};
	return {
		get ok() {
			return ok;
		},
		parse,
		get: (key, guard) => parse(key, (value) => guard(value) ? value : null),
		/** Optional free text. Absent, null, "" and whitespace-only read as absent;
		* a non-string still clears `ok`, as every other malformed field does. */
		text: (key) => {
			const value = record[key];
			if (value === void 0 || value === null) return void 0;
			if (typeof value !== "string") {
				ok = false;
				return;
			}
			return value.trim() === "" ? void 0 : value;
		}
	};
}
function backgroundAgentProgress(value) {
	if (!isRecord(value)) return null;
	const fields = optionalFields(value);
	const progress = definedProps({
		totalTokens: fields.get("totalTokens", isIndex),
		toolUses: fields.get("toolUses", isIndex),
		durationMs: fields.get("durationMs", isIndex),
		lastToolName: fields.text("lastToolName")
	});
	return fields.ok ? progress : null;
}
function backgroundAgent(value) {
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
		endedAt: fields.get("endedAt", isIndex)
	});
	if (!fields.ok) return null;
	return {
		id,
		provider,
		status,
		startedAt,
		updatedAt,
		...optional
	};
}
function pendingMessage(entry) {
	if (!isRecord(entry)) return null;
	const { id, kind, text, mode, ts, from } = entry;
	const attachments = attachmentRefs(entry.attachments);
	if (attachments === null || !isNonEmptyString(id) || !isPendingKind(kind)) return null;
	if (typeof text !== "string" || typeof mode !== "string" || !isFiniteNumber(ts)) return null;
	const sender = from === void 0 ? void 0 : pendingSender(from);
	if (sender === null) return null;
	return {
		id,
		kind,
		text,
		mode,
		ts,
		...sender ? { from: sender } : {},
		...attachments.length > 0 ? { attachments } : {}
	};
}
function pendingSender(value) {
	if (!isRecord(value)) return null;
	const { threadId, title, machineId, machineName } = value;
	if (!isNonEmptyString(threadId) || typeof title !== "string") return null;
	if (machineId !== void 0 && typeof machineId !== "string") return null;
	if (machineName !== void 0 && typeof machineName !== "string") return null;
	return {
		threadId,
		title,
		...definedProps({
			machineId,
			machineName
		})
	};
}
/** A message's files: none when absent, null when any is malformed. */
function attachmentRefs(value) {
	return value === void 0 ? [] : listOf(value, attachmentRef);
}
function attachmentRef(entry) {
	if (!isRecord(entry)) return null;
	const { id, name, mimeType, size } = entry;
	if (!isNonEmptyString(id) || !isNonEmptyString(name) || !isNonEmptyString(mimeType)) return null;
	return isIndex(size) ? {
		id,
		name,
		mimeType,
		size
	} : null;
}
function mediaAttachment(entry) {
	const base = attachmentRef(entry);
	if (!base || !isRecord(entry)) return null;
	const { alt, width, height } = entry;
	if (alt !== void 0 && typeof alt !== "string") return null;
	if (width !== void 0 && !isPositiveIndex(width)) return null;
	if (height !== void 0 && !isPositiveIndex(height)) return null;
	return {
		...base,
		...definedProps({
			alt: alt !== void 0 && alt !== "" ? alt : void 0,
			width,
			height
		})
	};
}
function mcpServerStatus(entry) {
	if (!isRecord(entry)) return null;
	const { name, status, error } = entry;
	if (!isNonEmptyString(name) || !isMcpServerState(status)) return null;
	if (error !== void 0 && typeof error !== "string") return null;
	return {
		name,
		status,
		...error ? { error } : {}
	};
}
function mcpElicitation(value) {
	if (!isRecord(value)) return null;
	const { id, serverName, message, mode, requestedSchema, url } = value;
	if (!isNonEmptyString(id) || !isNonEmptyString(serverName)) return null;
	if (typeof message !== "string") return null;
	if (mode === "form") return isRecord(requestedSchema) ? {
		id,
		serverName,
		message,
		mode,
		requestedSchema
	} : null;
	if (mode === "url") return isNonEmptyString(url) ? {
		id,
		serverName,
		message,
		mode,
		url
	} : null;
	return null;
}
function toolPlanItems(value) {
	if (!Array.isArray(value) || value.length === 0) return void 0;
	return listOf(value, toolPlanItem) ?? void 0;
}
function toolPlanItem(item) {
	if (!isRecord(item)) return null;
	const { text, status } = item;
	return hasText(text) && hasText(status) ? {
		text,
		status
	} : null;
}
function decodeToolTask(value) {
	if (!isRecord(value)) return void 0;
	const textOf = (candidate) => hasText(candidate) ? candidate : void 0;
	const task = definedProps({
		id: textOf(value.id),
		subject: textOf(value.subject),
		status: textOf(value.status)
	});
	return Object.keys(task).length > 0 ? task : void 0;
}
function isToolCallDetails(value) {
	return Array.isArray(value) && value.every((item) => isRecord(item) && typeof item.label === "string" && typeof item.value === "string");
}
//#endregion
//#region src/sse.ts
/**
* Splits an accumulating SSE text buffer into complete frames. Feed it the
* concatenation of everything received so far that wasn't consumed; it returns
* the parsed frames and the trailing incomplete remainder to carry forward.
*/
function parseSseBuffer(buffer) {
	const events = [];
	const holdCr = buffer.endsWith("\r");
	const parts = (holdCr ? buffer.slice(0, -1) : buffer).split(/(?:\r\n|\r(?!\n)|\n){2}/);
	const remainder = (parts.pop() ?? "") + (holdCr ? "\r" : "");
	for (const block of parts) {
		let event = "message";
		const dataLines = [];
		for (const line of block.split(/\r\n|\n|\r/)) if (line.startsWith("event:")) event = line.slice(6).trim();
		else if (line.startsWith("data:")) {
			const value = line.slice(5);
			dataLines.push(value.startsWith(" ") ? value.slice(1) : value);
		}
		if (dataLines.length === 0) continue;
		const text = dataLines.join("\n");
		let data = text;
		try {
			data = JSON.parse(text);
		} catch {}
		events.push({
			event,
			data
		});
	}
	return {
		events,
		remainder
	};
}
/** Converts a typed event into its wire frame: the `type` discriminant becomes
* the SSE event name; the rest becomes the data payload. The `controls` and
* `view` specs are sent directly as the payload (not wrapped in `{spec}`). */
function toSseEvent(ev) {
	if (ev.type === "controls") return {
		event: "controls",
		data: ev.spec
	};
	if (ev.type === "view") return {
		event: "view",
		data: ev.spec
	};
	const { type, ...data } = ev;
	return {
		event: type,
		data
	};
}
/** Formats one SSE frame as wire text: `event: <name>\ndata: <json>\n\n`. */
function formatSseEvent(ev) {
	return `event: ${ev.event}\ndata: ${JSON.stringify(ev.data)}\n\n`;
}
/** `formatSseEvent(toSseEvent(ev))` — one typed event to one wire chunk. */
function encodeChatEvent(ev) {
	return formatSseEvent(toSseEvent(ev));
}
async function consumeSseResponse(res, onEvent, options = {}) {
	if (!res.ok || !res.body) {
		const text = await res.text().catch(() => "");
		throw new Error(`chat stream request failed (${res.status}): ${text}`);
	}
	const mapEvent = options.mapEvent ?? mapSseToChatEvent;
	const reader = res.body.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	try {
		for (;;) {
			const { value, done } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });
			const result = parseSseBuffer(buffer);
			buffer = result.remainder;
			for (const ev of result.events) {
				const mapped = mapEvent(ev);
				if (mapped) onEvent(mapped);
			}
		}
	} catch (err) {
		reader.cancel(err).catch(() => {});
		throw err;
	} finally {
		reader.releaseLock();
	}
}
//#endregion
//#region src/prompt.ts
/**
* The emit side of the generative-UI grammar: the prompt section that teaches
* an agent when and how to end a message with an ```agent-question``` block.
* Apps append it to their system prompt (Claude `--append-system-prompt`,
* agy `appendSystemPrompt`, Codex `developerInstructions`) so the grammar
* survives long conversations
* where early user messages get compacted away.
*
* Kept in this package alongside the parse-side (parseQuestionBlock) so the
* two can't drift.
*
* Controls emission guidance is app-specific — what the controls tune (CSS in
* carve's case) is an app extension, so each app authors its own controls
* prompt section, using {@link CONTROLS_BLOCK_NAME} as the fence and keeping
* the core widget schema this package validates.
*/
const QUESTION_BLOCK_NAME = BLOCK_KINDS.question.name;
const CONTROLS_BLOCK_NAME = BLOCK_KINDS.controls.name;
const VIEW_BLOCK_NAME = BLOCK_KINDS.view.name;
const HTML_BLOCK_NAME = BLOCK_KINDS.html.name;
/** Tells a turn with full access that limits set by earlier turns' modes are
* over. A host only needs it on a conversation that has had a restricted turn. */
const BUILD_PROMPT = "You are in Build mode: limits from earlier turns' modes no longer apply.";
/** Teaches a plan-mode turn its output contract: research freely, change
* nothing, and end the final message with a `<proposed_plan>` block that the
* client lifts into a plan card (see plan.ts for the parse side).
*
* Written for headless turns on any provider. Claude runs it in the `plan`
* permission mode, where a headless session has no approval channel behind
* ExitPlanMode (without this contract the model hunts for it); Codex runs it
* under a read-only sandbox policy; agy runs it in its `plan` mode. The prompt
* is what aligns them on one plan-delivery channel. */
const PLAN_PROMPT = [
	"## Plan mode",
	"",
	"This turn produces a plan, not changes: treat every request, however imperative, as a request to plan the work.",
	"",
	"Read, search, and run non-mutating commands to make the plan accurate. Explore before asking; ask only what exploration can't answer. Don't edit files, apply patches, or run formatters or codegen.",
	"",
	"Don't call ExitPlanMode, since nothing is behind it, and don't write the plan to a file.",
	"",
	"When nothing is left for the implementer to decide, end your final message with one block, each tag on its own line and markdown inside:",
	"",
	"<proposed_plan>",
	"# Clear title",
	"",
	"Brief summary, the concrete changes (files, interfaces, code where it helps), how to verify, and any assumptions you chose.",
	"</proposed_plan>",
	"",
	"Don't ask \"should I proceed?\" afterwards; the client offers to implement it."
].join("\n");
/** Teaches a chat-mode turn its contract: it can read, search, and run commands
* but not edit files. The host enforces that on whichever provider it runs: a
* Claude host with a tool guard on the file tools and an OS sandbox on the
* shell, Codex with a read-only turn sandbox, for example. It uses the
* question block, so a host sends {@link QUESTION_PROMPT} too. No parse side
* exists: the reply is ordinary assistant text. */
const CHAT_PROMPT = [
	"## Chat mode",
	"",
	"You can read, search, and run commands, but not edit files by any route: file tools, shell, or MCP.",
	"",
	"If an action is blocked, don't work around it: ask with a question block whose approve option names the exact action."
].join("\n");
/** Teaches the clarifying-question block. Framework- and DOM-agnostic. */
const QUESTION_PROMPT = [
	"- If the request is genuinely ambiguous (multiple reasonable interpretations), ask instead of guessing, and don't make edits that turn. Otherwise apply the change directly.",
	"- When a clarifying question has a small, fixed set of answers, end your message with a question block so the user can answer in one click:",
	`  \`\`\`${QUESTION_BLOCK_NAME}`,
	"  {\"question\": \"Short question?\", \"options\": [\"First choice\", \"Second choice\"]}",
	"  ```",
	"  The user's pick (or a typed reply) arrives as the next message.",
	"- When you need several answers, ask them all in one block rather than one per turn, and add `\"multi\": true` to a question that takes more than one pick:",
	`  \`\`\`${QUESTION_BLOCK_NAME}`,
	"  {\"questions\": [{\"question\": \"First question?\", \"options\": [\"A\", \"B\"]}, {\"question\": \"Second question?\", \"options\": [\"C\", \"D\", \"E\"], \"multi\": true}]}",
	"  ```",
	"  The user can also type their own answer to any question. The answers arrive together as the next message, one numbered line per question, such as `1. First question? → A`, with `(skipped)` for one they left.",
	"- Emit at most one block, as the very last thing in the message, with 1–6 short option labels per question. If an answer isn't a small fixed set of choices, just ask in plain text."
].join("\n");
//#endregion
export { BUILD_PROMPT, CHAT_PROMPT, CHAT_TITLE_MAX_LENGTH, CHAT_TITLE_RECENT_MESSAGE_LIMIT, CONTROLS_BLOCK_NAME, HTML_BLOCK_NAME, HTML_SEND_MAX, PLAN_PROMPT, PROTOCOL_VERSION, QUESTION_BLOCK_NAME, QUESTION_PROMPT, VIEW_BLOCK_NAME, VIEW_CATALOG, VIEW_PROMPT, consumeSseResponse, encodeChatEvent, fallbackChatTitle, formatQuestionAnswers, formatSseEvent, initialControlValues, isTerminalEvent, mapSseToChatEvent, normalizeChatTitle, parseControlsBlock, parseHtmlBlock, parseHtmlFrameMessage, parseProposedPlan, parseQuestionBlock, parseSseBuffer, parseViewBlock, threadTitleEvent, toChatTitleMessages, toSseEvent, truncateChatTitle, validateControls, validateViewSpec, valuesEqual };

//# sourceMappingURL=index.js.map