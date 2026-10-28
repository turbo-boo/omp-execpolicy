/**
 * Transcript digest for the model judge.
 *
 * Codex's Guardian reviewer sees a bounded transcript plus the planned action;
 * full session history is neither necessary nor affordable. This module renders
 * the trailing slice of the session into compact text: user turns, the agent's
 * short text, the commands already run, and the user's answers to `ask`
 * questions — enough to answer "did the user authorize this action?" without
 * dragging tool output into the prompt.
 */

import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";

const MAX_ENTRIES = 60;
const MAX_TEXT_CHARS = 600;
/** An `ask` question bounds what its answer approves, so more of it is kept. */
const MAX_ASK_CHARS = 2_000;
const MAX_MESSAGE_CHARS = 12_000;
const BASH_COMMAND_CHARS = 400;

/**
 * Custom session entry the plugin appends when it blocks a `bash` call, so a
 * later review of the same command knows it was blocked and why. omp persists
 * the assistant message only after `tool_call` handlers run, so this entry
 * precedes the call it describes and is rendered at the call's tool result.
 */
export const BLOCK_ENTRY_TYPE = "execpolicy-block";

export interface BlockEntryData {
	toolCallId: string;
	command: string;
	reason: string;
}

/** One question of an `ask` call, as its dialog showed it. */
interface AskQuestion {
	id: string | undefined;
	question: string;
	options: { label: string; description: string | undefined }[];
}

/** The response to one `ask` question, from the tool result's `details`. */
interface AskAnswer {
	id: string | undefined;
	question: string;
	options: string[];
	selected: string[];
	multi: boolean;
	customInput: string | undefined;
	note: string | undefined;
	timedOut: boolean;
}

function clip(value: string, limit: number): string {
	const collapsed = value.replace(/\s+/g, " ").trim();
	return collapsed.length <= limit ? collapsed : `${collapsed.slice(0, limit)}…`;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function asString(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function asStrings(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function messageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (block === null || typeof block !== "object") continue;
		const record = block as Record<string, unknown>;
		if (record.type === "text" && typeof record.text === "string") parts.push(record.text);
	}
	return parts.join("\n");
}

function assistantLine(content: unknown): string {
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (block === null || typeof block !== "object") continue;
		const record = block as Record<string, unknown>;
		if (record.type === "text" && typeof record.text === "string") parts.push(record.text);
		else if (record.type === "toolCall" && typeof record.name === "string") {
			const args = record.arguments ?? record.input;
			const command =
				args !== null && typeof args === "object" && typeof (args as Record<string, unknown>).command === "string"
					? ` ${JSON.stringify(clip((args as Record<string, unknown>).command as string, BASH_COMMAND_CHARS))}`
					: "";
			parts.push(`[calls ${record.name}${command}]`);
		}
	}
	return parts.join(" ");
}

/** Remember the questions of every `ask` call so its result can show them. */
function collectAskCalls(content: unknown, askCalls: Map<string, AskQuestion[]>): void {
	if (!Array.isArray(content)) return;
	for (const block of content) {
		const call = asRecord(block);
		if (call?.type !== "toolCall" || call.name !== "ask" || typeof call.id !== "string") continue;
		const questions = asRecord(call.arguments ?? call.input)?.questions;
		const parsed: AskQuestion[] = [];
		for (const item of Array.isArray(questions) ? questions : []) {
			const record = asRecord(item);
			const question = asString(record?.question);
			if (record === undefined || question === undefined) continue;
			const options = Array.isArray(record.options) ? record.options : [];
			parsed.push({
				id: asString(record.id),
				question,
				options: options.flatMap(option => {
					const label = asString(asRecord(option)?.label);
					return label === undefined ? [] : [{ label, description: asString(asRecord(option)?.description) }];
				}),
			});
		}
		askCalls.set(call.id, parsed);
	}
}

function askAnswer(value: unknown, fallbackId: string | undefined): AskAnswer | undefined {
	const record = asRecord(value);
	const question = asString(record?.question);
	if (record === undefined || question === undefined) return undefined;
	return {
		id: asString(record.id) ?? fallbackId,
		question,
		options: asStrings(record.options),
		selected: asStrings(record.selectedOptions),
		multi: record.multi === true,
		customInput: asString(record.customInput),
		note: asString(record.note),
		timedOut: record.timedOut === true,
	};
}

/** The question line: the call's text and option descriptions, else what `details` kept. */
function askedLine(answer: AskAnswer, asked: AskQuestion | undefined): string {
	const tag = answer.id === undefined ? "" : `[${answer.id}] `;
	const options =
		asked?.options.map(option =>
			option.description === undefined || option.description.length === 0
				? JSON.stringify(option.label)
				: `${JSON.stringify(option.label)} (${option.description})`,
		) ?? answer.options.map(label => JSON.stringify(label));
	const optionText = options.length === 0 ? "" : ` Options: ${options.join("; ")}`;
	return `agent asked the user: ${clip(`${tag}${asked?.question ?? answer.question}${optionText}`, MAX_ASK_CHARS)}`;
}

function answerLine(answer: AskAnswer): string {
	const tag = answer.id === undefined ? "" : `[${answer.id}] `;
	const selected = answer.selected.map(label => JSON.stringify(label)).join(", ");
	if (answer.timedOut) {
		// The dialog picked this, not the user, so it must not read as an answer.
		return `context: ${clip(`${tag}the question timed out unanswered; ${selected} was auto-selected`, MAX_TEXT_CHARS)}`;
	}
	const parts: string[] = [];
	if (selected.length > 0) parts.push(`chose ${selected}`);
	if (answer.customInput !== undefined) parts.push(`wrote ${JSON.stringify(answer.customInput)}`);
	if (parts.length === 0) parts.push(answer.multi ? "chose nothing" : "cancelled without answering");
	if (answer.note !== undefined && answer.note.length > 0) parts.push(`note ${JSON.stringify(answer.note)}`);
	return `user answered: ${clip(`${tag}${parts.join("; ")}`, MAX_TEXT_CHARS)}`;
}

/**
 * Each question of an `ask` result followed by its answer. `details` holds one
 * question at the top level or several under `results`; single-question
 * details carry no id, so the call's only question supplies it.
 */
function askLines(details: unknown, questions: readonly AskQuestion[]): string[] {
	const record = asRecord(details);
	if (record === undefined) return [];
	if (record.chatRedirect === true) return ["user answered: declined to answer and chose to discuss it in chat"];
	const fallbackId = questions.length === 1 ? questions[0]?.id : undefined;
	const answers = (Array.isArray(record.results) ? record.results : [record]).flatMap(
		item => askAnswer(item, fallbackId) ?? [],
	);
	return answers.flatMap(answer => {
		const asked =
			questions.find(question => question.id !== undefined && question.id === answer.id) ??
			(questions.length === 1 ? questions[0] : undefined);
		return [askedLine(answer, asked), answerLine(answer)];
	});
}

/**
 * Render the tail of the session as `source: text` lines. Entries older than
 * the window are dropped; if that drops everything, the function keeps
 * shrinking until at least the most recent entry fits.
 *
 * Tool output stays out, except an `ask` result: it is the user's own answer,
 * rendered as `user answered:` after the question it answers. A call this
 * plugin blocked gets a `context:` line at its tool result, built from the
 * plugin's own block entry rather than the result text, so command output
 * cannot pose as a block. Whitespace is collapsed inside every line, so no
 * text can start a line of its own and pose as a different source.
 */
export function renderTranscript(entries: readonly SessionEntry[]): string {
	const lines: string[] = [];
	const askCalls = new Map<string, AskQuestion[]>();
	/** Rendered block lines by tool call id, waiting for that call's result. */
	const blocks = new Map<string, string>();
	for (const entry of entries.slice(-MAX_ENTRIES)) {
		if (entry.type === "message") {
			const message = entry.message as {
				role?: string;
				content?: unknown;
				toolName?: string;
				toolCallId?: string;
				details?: unknown;
				isError?: boolean;
			};
			if (message.role === "user") {
				const text = messageText(message.content);
				if (text.length > 0) lines.push(`user: ${clip(text, MAX_TEXT_CHARS)}`);
			} else if (message.role === "assistant") {
				collectAskCalls(message.content, askCalls);
				const text = assistantLine(message.content);
				if (text.length > 0) lines.push(`agent: ${clip(text, MAX_TEXT_CHARS)}`);
			} else if (message.role === "toolResult") {
				const block = message.toolCallId === undefined ? undefined : blocks.get(message.toolCallId);
				if (block !== undefined) lines.push(block);
				else if (message.toolName === "ask" && message.isError !== true) {
					const questions = message.toolCallId === undefined ? undefined : askCalls.get(message.toolCallId);
					lines.push(...askLines(message.details, questions ?? []));
				}
			}
		} else if (entry.type === "custom" && entry.customType === BLOCK_ENTRY_TYPE) {
			const block = asRecord(entry.data);
			const toolCallId = asString(block?.toolCallId);
			const command = asString(block?.command);
			const reason = asString(block?.reason);
			if (toolCallId === undefined || command === undefined || reason === undefined) continue;
			const text = `execpolicy blocked ${JSON.stringify(clip(command, BASH_COMMAND_CHARS))}: ${reason}`;
			blocks.set(toolCallId, `context: ${clip(text, MAX_TEXT_CHARS + BASH_COMMAND_CHARS)}`);
		} else if (entry.type === "custom_message" && entry.customType !== "execpolicy-judge") {
			const text = messageText(entry.content);
			if (text.length > 0) lines.push(`context: ${clip(text, MAX_TEXT_CHARS)}`);
		}
	}
	let rendered = lines.join("\n");
	if (rendered.length <= MAX_MESSAGE_CHARS) return rendered;
	rendered = rendered.slice(rendered.length - MAX_MESSAGE_CHARS);
	const firstBreak = rendered.indexOf("\n");
	return firstBreak === -1 ? rendered : rendered.slice(firstBreak + 1);
}
