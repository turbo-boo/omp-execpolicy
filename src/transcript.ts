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

/** An `ask` call's form: its text as the user read it, and its password fields. */
interface AskForm {
	text: string;
	passwords: Set<string>;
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

/** Value of attribute `name` in one HTML start tag. */
function attribute(tag: string, name: string): string | undefined {
	const match = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag);
	return match === null ? undefined : (match[1] ?? match[2] ?? match[3]);
}

/** Remember the form of every `ask` call so its result can show it. */
function collectAskCalls(content: unknown, askCalls: Map<string, AskForm>): void {
	if (!Array.isArray(content)) return;
	for (const block of content) {
		const call = asRecord(block);
		if (call?.type !== "toolCall" || call.name !== "ask" || typeof call.id !== "string") continue;
		const html = asString(asRecord(call.arguments ?? call.input)?.html);
		if (html === undefined) continue;
		const passwords = new Set<string>();
		for (const [tag] of html.matchAll(/<input\b[^>]*>/gi)) {
			const name = attribute(tag, "name");
			if (name !== undefined && attribute(tag, "type")?.toLowerCase() === "password") passwords.add(name);
		}
		// Dropping the markup keeps the labels, options, and context blocks the user read.
		const text = html.replace(/<!--[\s\S]*?-->/g, " ").replace(/<\/?[a-z][^>]*>/gi, " ");
		askCalls.set(call.id, { text, passwords });
	}
}

/** One field of `details.answers` as a `user answered:` line, with the notes left on its options. */
function answerLine(item: unknown, form: AskForm, notes: readonly unknown[]): string | undefined {
	const record = asRecord(item);
	const name = asString(record?.name);
	const question = asString(record?.question);
	const answer = asString(record?.answer);
	if (name === undefined || question === undefined || answer === undefined) return undefined;
	let shown = form.passwords.has(name)
		? "(password, not shown)"
		: answer.length === 0
			? "(no answer)"
			: JSON.stringify(clip(answer, MAX_TEXT_CHARS));
	for (const entry of notes) {
		const note = asRecord(entry);
		const option = asString(note?.option);
		const text = asString(note?.text);
		if (asString(note?.name) !== name || option === undefined || text === undefined) continue;
		shown += `; note on ${JSON.stringify(clip(option, MAX_TEXT_CHARS))}: ${JSON.stringify(clip(text, MAX_TEXT_CHARS))}`;
	}
	return `user answered: [${clip(name, MAX_TEXT_CHARS)}] ${clip(question, MAX_TEXT_CHARS)} → ${shown}`;
}

/**
 * The form of an `ask` call, then one line per field it submitted. Nothing
 * when the call fell outside the window: without the form an answer loses the
 * scope it approves, and password fields cannot be told apart.
 */
function askLines(details: unknown, form: AskForm | undefined): string[] {
	const record = asRecord(details);
	const answers = record?.answers;
	// No answers: the form had no named controls and was never shown.
	if (form === undefined || record === undefined || !Array.isArray(answers) || answers.length === 0) return [];
	const asked = `agent asked the user: ${clip(form.text, MAX_ASK_CHARS)}`;
	if (record.timedOut === true) {
		return [asked, "context: the form timed out unanswered; its preselected values were submitted"];
	}
	const notes = Array.isArray(record.notes) ? record.notes : [];
	return [asked, ...answers.flatMap(item => answerLine(item, form, notes) ?? [])];
}

/**
 * Render the tail of the session as `source: text` lines. Entries older than
 * the window are dropped; if that drops everything, the function keeps
 * shrinking until at least the most recent entry fits.
 *
 * Tool output stays out, except an `ask` result: it is the user's own answer,
 * rendered as the form's text and a `user answered:` line per field. A call this
 * plugin blocked gets a `context:` line at its tool result, built from the
 * plugin's own block entry rather than the result text, so command output
 * cannot pose as a block. Whitespace is collapsed inside every line, so no
 * text can start a line of its own and pose as a different source.
 */
export function renderTranscript(entries: readonly SessionEntry[]): string {
	const lines: string[] = [];
	const askCalls = new Map<string, AskForm>();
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
				else if (message.toolName === "ask" && message.isError !== true && message.toolCallId !== undefined) {
					lines.push(...askLines(message.details, askCalls.get(message.toolCallId)));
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
