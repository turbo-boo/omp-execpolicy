/**
 * Transcript digest for the model judge.
 *
 * Shaped like the compact transcript Codex's Auto-review reviewer sees: the
 * user's messages, the agent's text, its tool calls, and what the tools
 * returned, one `source: text` line each. Lines are kept newest first within
 * two budgets, one for messages and one for tool output, so a long log cannot
 * push the user's words out. The user's answers to `ask` forms and approvals
 * from `/execpolicy approve` get trusted lines of their own.
 */

import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";

const MAX_ENTRIES = 60;
/** Codex keeps a message whole up to its per-entry budget, so a reply's context survives. */
const MAX_MESSAGE_CHARS = 4_000;
const MAX_MESSAGES_TOTAL = 32_000;
const MAX_CALL_CHARS = 1_000;
const MAX_OUTPUT_CHARS = 2_000;
const MAX_OUTPUTS_TOTAL = 10_000;
/** Codex records up to 10 recent denials per task for `/approve`. */
const MAX_DENIALS = 10;
const OMITTED = "context: earlier entries of the session are omitted";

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
	/** Set when the reviewer denied the call below `critical` risk, so `/execpolicy approve` can override it. */
	review?: boolean;
}

/** Custom session entry `/execpolicy approve` appends: one denied command, approved for one retry. */
export const APPROVAL_ENTRY_TYPE = "execpolicy-approval";

export interface ApprovalEntryData {
	/** The denied call this approval answers. */
	toolCallId: string;
	command: string;
}

/** The message telling the agent about an approval; the approval entry already reaches the judge. */
export const APPROVAL_NOTICE_TYPE = "execpolicy-approval-notice";

/** An `ask` call's form: its text as the user read it, and its password fields. */
interface AskForm {
	text: string;
	passwords: Set<string>;
}

/** One transcript line; `output` lines draw on the tool-output budget, the rest on the message budget. */
interface Line {
	text: string;
	output: boolean;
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

function message(text: string): Line {
	return { text, output: false };
}

function messageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		const record = asRecord(block);
		if (record?.type === "text" && typeof record.text === "string") parts.push(record.text);
	}
	return parts.join("\n");
}

/** The `bash` calls in an assistant message, by tool call id. */
function bashCalls(content: unknown): Array<{ id: string; command: string }> {
	const calls: Array<{ id: string; command: string }> = [];
	for (const block of Array.isArray(content) ? content : []) {
		const call = asRecord(block);
		const command = asString(asRecord(call?.arguments ?? call?.input)?.command);
		if (call?.type === "toolCall" && call.name === "bash" && typeof call.id === "string" && command) {
			calls.push({ id: call.id, command });
		}
	}
	return calls;
}

/** A tool call as the agent made it: a `bash` command, or the call's arguments. */
function callLine(call: Record<string, unknown>): Line | undefined {
	const name = asString(call.name);
	if (name === undefined) return undefined;
	// An `ask` form is shown with its answers, at the call's result.
	if (name === "ask") return message("agent called ask");
	const args = asRecord(call.arguments ?? call.input);
	const command = asString(args?.command);
	const detail = name === "bash" && command !== undefined ? command : args === undefined ? "" : JSON.stringify(args);
	return message(detail.length === 0 ? `agent called ${name}` : `agent called ${name}: ${clip(detail, MAX_CALL_CHARS)}`);
}

/** The agent's text and each of its tool calls, in the order the message holds them. */
function assistantLines(content: unknown): Line[] {
	if (!Array.isArray(content)) return [];
	const lines: Line[] = [];
	let text: string[] = [];
	const flush = (): void => {
		const joined = text.join("\n").trim();
		if (joined.length > 0) lines.push(message(`agent: ${clip(joined, MAX_MESSAGE_CHARS)}`));
		text = [];
	};
	for (const block of content) {
		const record = asRecord(block);
		if (record?.type === "text" && typeof record.text === "string") text.push(record.text);
		else if (record?.type === "toolCall") {
			flush();
			const line = callLine(record);
			if (line !== undefined) lines.push(line);
		}
	}
	flush();
	return lines;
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
			: JSON.stringify(clip(answer, MAX_MESSAGE_CHARS));
	for (const entry of notes) {
		const note = asRecord(entry);
		const option = asString(note?.option);
		const text = asString(note?.text);
		if (asString(note?.name) !== name || option === undefined || text === undefined) continue;
		shown += `; note on ${JSON.stringify(clip(option, MAX_MESSAGE_CHARS))}: ${JSON.stringify(clip(text, MAX_MESSAGE_CHARS))}`;
	}
	return `user answered: [${clip(name, MAX_MESSAGE_CHARS)}] ${clip(question, MAX_MESSAGE_CHARS)} → ${shown}`;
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
	const asked = `agent asked the user: ${clip(form.text, MAX_MESSAGE_CHARS)}`;
	if (record.timedOut === true) {
		return [asked, "context: the form timed out unanswered; its preselected values were submitted"];
	}
	const notes = Array.isArray(record.notes) ? record.notes : [];
	return [asked, ...answers.flatMap(item => answerLine(item, form, notes) ?? [])];
}

/** Keep lines newest first while each budget lasts, and say so when anything was left out. */
function selectLines(lines: readonly Line[], truncatedWindow: boolean): string {
	const kept: string[] = [];
	let messages = MAX_MESSAGES_TOTAL;
	let outputs = MAX_OUTPUTS_TOTAL;
	let omitted = truncatedWindow;
	for (let index = lines.length - 1; index >= 0; index--) {
		const line = lines[index]!;
		const cost = line.text.length + 1;
		if (line.output ? cost > outputs : cost > messages) {
			omitted = true;
			// Once a message is dropped, older ones stay out too, so no gap hides between kept ones.
			if (!line.output) messages = 0;
			continue;
		}
		if (line.output) outputs -= cost;
		else messages -= cost;
		kept.push(line.text);
	}
	if (kept.length > 0 && omitted) kept.push(OMITTED);
	return kept.reverse().join("\n");
}

/**
 * Render the tail of the session as `source: text` lines for the judge.
 *
 * A call this plugin blocked gets a `context:` line at its tool result, built
 * from the plugin's own block entry rather than the result text, so command
 * output cannot pose as a block. An approval from `/execpolicy approve` holds
 * for one retry: once a later call of that command has a result, it is gone.
 * Whitespace is collapsed inside every line, so no text can start a line of
 * its own and pose as a different source.
 */
export function renderTranscript(entries: readonly SessionEntry[]): string {
	const lines: Line[] = [];
	const askCalls = new Map<string, AskForm>();
	/** Rendered block lines by tool call id, waiting for that call's result. */
	const blocks = new Map<string, string>();
	/** `bash` commands by tool call id, to tell when an approval has been used. */
	const commands = new Map<string, string>();
	/** Approval lines not yet used, by the command they approve. */
	const approvals = new Map<string, Line>();
	const used = new Set<Line>();
	for (const entry of entries.slice(-MAX_ENTRIES)) {
		if (entry.type === "message") {
			const record = entry.message as {
				role?: string;
				content?: unknown;
				toolName?: string;
				toolCallId?: string;
				details?: unknown;
				isError?: boolean;
			};
			if (record.role === "user") {
				const text = messageText(record.content).trim();
				if (text.length > 0) lines.push(message(`user: ${clip(text, MAX_MESSAGE_CHARS)}`));
			} else if (record.role === "assistant") {
				collectAskCalls(record.content, askCalls);
				for (const call of bashCalls(record.content)) commands.set(call.id, call.command);
				lines.push(...assistantLines(record.content));
			} else if (record.role === "toolResult") {
				const id = record.toolCallId;
				const command = id === undefined ? undefined : commands.get(id);
				const approval = command === undefined ? undefined : approvals.get(command);
				if (command !== undefined && approval !== undefined) {
					used.add(approval);
					approvals.delete(command);
				}
				const block = id === undefined ? undefined : blocks.get(id);
				const asked =
					record.toolName === "ask" && record.isError !== true && id !== undefined
						? askLines(record.details, askCalls.get(id))
						: [];
				if (block !== undefined) lines.push(message(block));
				else if (asked.length > 0) lines.push(...asked.map(message));
				else {
					const text = messageText(record.content).trim();
					const kind = record.isError === true ? "error" : "result";
					if (text.length > 0) {
						lines.push({ text: `tool ${record.toolName ?? "unknown"} ${kind}: ${clip(text, MAX_OUTPUT_CHARS)}`, output: true });
					}
				}
			}
		} else if (entry.type === "custom" && entry.customType === BLOCK_ENTRY_TYPE) {
			const data = asRecord(entry.data);
			const toolCallId = asString(data?.toolCallId);
			const command = asString(data?.command);
			const reason = asString(data?.reason);
			if (toolCallId === undefined || command === undefined || reason === undefined) continue;
			const text = `execpolicy blocked ${JSON.stringify(clip(command, MAX_CALL_CHARS))}: ${reason}`;
			blocks.set(toolCallId, `context: ${clip(text, MAX_MESSAGE_CHARS)}`);
		} else if (entry.type === "custom" && entry.customType === APPROVAL_ENTRY_TYPE) {
			const command = asString(asRecord(entry.data)?.command);
			if (command === undefined) continue;
			const line = message(`user approved a denied command: ${JSON.stringify(clip(command, MAX_CALL_CHARS))}`);
			lines.push(line);
			approvals.set(command, line);
		} else if (
			entry.type === "custom_message" &&
			entry.customType !== "execpolicy-judge" &&
			entry.customType !== APPROVAL_NOTICE_TYPE
		) {
			const text = messageText(entry.content).trim();
			if (text.length > 0) lines.push(message(`context: ${clip(text, MAX_MESSAGE_CHARS)}`));
		}
	}
	return selectLines(
		lines.filter(line => !used.has(line)),
		entries.length > MAX_ENTRIES,
	);
}

/**
 * Commands the reviewer denied in this session that `/execpolicy approve` can
 * offer, newest first: the latest denial of each command, unless it was
 * already approved.
 */
export function recentReviewDenials(entries: readonly SessionEntry[]): BlockEntryData[] {
	const approved = new Set<string>();
	const commands = new Set<string>();
	const denials: BlockEntryData[] = [];
	for (let index = entries.length - 1; index >= 0 && denials.length < MAX_DENIALS; index--) {
		const entry = entries[index]!;
		if (entry.type !== "custom") continue;
		const data = asRecord(entry.data);
		const toolCallId = asString(data?.toolCallId);
		const command = asString(data?.command);
		if (toolCallId === undefined || command === undefined) continue;
		if (entry.customType === APPROVAL_ENTRY_TYPE) approved.add(toolCallId);
		else if (entry.customType === BLOCK_ENTRY_TYPE && data?.review === true) {
			if (approved.has(toolCallId) || commands.has(command)) continue;
			commands.add(command);
			denials.push({ toolCallId, command, reason: asString(data.reason) ?? "", review: true });
		}
	}
	return denials;
}

/**
 * Id of the `/execpolicy approve` entry for `command` that no retry has used:
 * no call of `command` made after it has a result yet.
 */
export function pendingApproval(entries: readonly SessionEntry[], command: string): string | undefined {
	let pending: string | undefined;
	const retries = new Set<string>();
	for (const entry of entries) {
		if (entry.type === "custom" && entry.customType === APPROVAL_ENTRY_TYPE) {
			if (asString(asRecord(entry.data)?.command) === command) pending = entry.id;
		} else if (pending !== undefined && entry.type === "message") {
			const record = entry.message as { role?: string; content?: unknown; toolCallId?: string };
			if (record.role === "assistant") {
				for (const call of bashCalls(record.content)) if (call.command === command) retries.add(call.id);
			} else if (record.role === "toolResult" && record.toolCallId !== undefined && retries.has(record.toolCallId)) {
				pending = undefined;
			}
		}
	}
	return pending;
}

/**
 * Id of the newest entry that can carry the user's authorization: a user
 * message, an `ask` result, or an `/execpolicy approve` entry.
 */
export function latestUserEvidence(entries: readonly SessionEntry[]): string | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index]!;
		if (entry.type === "custom" && entry.customType === APPROVAL_ENTRY_TYPE) return entry.id;
		if (entry.type !== "message") continue;
		const record = entry.message as { role?: string; toolName?: string };
		if (record.role === "user" || (record.role === "toolResult" && record.toolName === "ask")) return entry.id;
	}
	return undefined;
}
