/**
 * omp-execpolicy: Codex-style judgment for every `bash` tool call.
 *
 * The `tool_call` handler runs the verdict pipeline in `gate.ts`, then blocks
 * the call, lets it run, asks the user, or hands it to the model reviewer.
 * omp's own approval gate runs after this one, so the plugin can only add
 * restrictions; see the README for making it the only gate.
 */

import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext, ToolCallEventResult } from "@oh-my-pi/pi-coding-agent";
import {
	AMENDMENT_JUSTIFICATION,
	evaluateDeterministic,
	formatBlockReason,
	formatPrompt,
	planAmendment,
	planGate,
	type DeterministicVerdict,
} from "./gate.ts";
import { judgeCommand } from "./judge.ts";
import type { Evaluation } from "./policy.ts";
import { appendRule } from "./rule-files.ts";
import { renderAllowAmendment } from "./rules.ts";
import { registerExecpolicyCommand } from "./slash-command.ts";
import type { EngineState } from "./state.ts";
import { Engine } from "./store.ts";
import { toolCommandNames } from "./tool-commands.ts";
import { BLOCK_ENTRY_TYPE, renderTranscript, type BlockEntryData } from "./transcript.ts";

// Labels and order follow Codex's exec-approval dialog, with "the agent" in
// place of "Codex". The cursor starts on the first option, as in Codex.
const APPROVE_ONCE = "Yes, proceed";
const AMEND_PREFIX = "Yes, and don't ask again for commands that start with";
const APPROVE_SESSION = "Yes, and don't ask again for this command in this session";
const DECLINE = "No, continue without running it";
const CANCEL = "No, and tell the agent what to do differently";

/** Codex's instruction to the agent after a review denial. */
const REJECTION_INSTRUCTIONS =
	"The agent must not attempt to achieve the same outcome via workaround, indirect execution, or policy circumvention. " +
	"Proceed only with a materially safer alternative, or if the user explicitly approves the action after being informed of the risk. " +
	"Otherwise, stop and request user input.";
/** As in the Codex CLI, this many review denials in a row stop the turn. */
const MAX_CONSECUTIVE_DENIALS = 3;

/** A `bash` call waiting on the gate. */
interface PendingCall {
	ctx: ExtensionContext;
	command: string;
	state: EngineState;
	evaluation: Evaluation;
}

type Outcome = ToolCallEventResult | undefined;

/** A block result whose reason is the non-empty `lines`. */
function block(...lines: (string | undefined)[]): ToolCallEventResult {
	return { block: true, reason: lines.filter(line => line !== undefined && line.length > 0).join("\n") };
}

function firstLine(text: string | undefined): string {
	if (text === undefined || text.length === 0) return "command denied by execution policy";
	const line = text.split("\n")[0]!;
	return line.length <= 160 ? line : `${line.slice(0, 157)}…`;
}

export default function execPolicyExtension(pi: ExtensionAPI): void {
	// `pi.pi` is the loaded harness namespace; no import to resolve at runtime.
	const engine = new Engine(pi.pi.getAgentDir());
	/** Commands approved with "don't ask again for this command in this session". */
	const sessionApprovals = new Set<string>();
	/** Blocks the reviewer produced; `/execpolicy approve` offers these. */
	const reviewDenials = new WeakSet<ToolCallEventResult>();
	/** Review denials in a row in this turn; any other review outcome resets it. */
	let consecutiveDenials = 0;

	registerExecpolicyCommand(pi, cwd => engine.state(cwd));

	pi.on("session_start", () => {
		sessionApprovals.clear();
		consecutiveDenials = 0;
		engine.invalidate();
	});

	pi.on("agent_start", () => {
		consecutiveDenials = 0;
	});

	pi.on("tool_call", async (event, ctx): Promise<Outcome> => {
		if (event.toolName !== "bash") return;
		const input = event.input as { command?: unknown };
		const command = typeof input.command === "string" ? input.command : "";
		if (command.trim().length === 0) return;

		const outcome = await gate(command, ctx);
		if (outcome?.block === true) {
			// A later review reads this back, so a retry after the user's approval
			// is judged knowing what was blocked and why.
			pi.appendEntry<BlockEntryData>(BLOCK_ENTRY_TYPE, {
				toolCallId: event.toolCallId,
				command,
				reason: outcome.reason ?? "",
				...(reviewDenials.has(outcome) ? { review: true } : {}),
			});
		}
		return outcome;
	});

	async function gate(command: string, ctx: ExtensionContext): Promise<Outcome> {
		let state: EngineState;
		try {
			state = await engine.state(ctx.cwd);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			pi.logger.warn("execpolicy: failed to load rules", { error: message });
			return block(`Blocked: execpolicy could not load its rules (${message}).`);
		}
		if (!state.settings.enabled) return;

		const { evaluation, verdict } = evaluateDeterministic(state.policy, command, state.settings, toolCommandNames(pi));
		const call: PendingCall = { ctx, command, state, evaluation };
		switch (planGate(verdict, state.settings)) {
			case "block":
				ctx.ui.notify(`execpolicy: blocked — ${firstLine(verdict.reason)}`, "warning");
				return { block: true, reason: formatBlockReason(verdict) };
			case "run":
			case "pass":
				return;
			case "ask":
				return sessionApprovals.has(command) ? undefined : await askUser(call, verdict);
			case "review":
				return sessionApprovals.has(command) ? undefined : await review(call, verdict);
		}
	}

	/** Show the approval dialog for a `prompt` verdict. */
	async function askUser(call: PendingCall, verdict: DeterministicVerdict): Promise<Outcome> {
		const { ctx, command, state, evaluation } = call;
		const { settings } = state;
		if (settings.ask === "never") {
			// As in Codex, a prompt verdict is refused when prompting is disabled.
			return block("Blocked by execution policy (prompting is disabled).", verdict.reason);
		}
		if (!ctx.hasUI) {
			return block(
				"Blocked by execution policy: this command requires approval, but no interactive UI is available.",
				verdict.reason,
				"Add an allow rule, or approve it from an interactive session.",
			);
		}

		const amendment = settings.amendRules
			? planAmendment(state.policy, evaluation, settings, verdict.source)
			: undefined;
		const amendLabel = amendment === undefined ? undefined : `${AMEND_PREFIX} \`${amendment.join(" ")}\``;
		const labels = [APPROVE_ONCE, ...(amendLabel === undefined ? [] : [amendLabel]), APPROVE_SESSION, DECLINE, CANCEL];
		const prompt = formatPrompt(command, verdict);
		const choice = await ctx.ui.select(
			prompt.title,
			labels.map(label => ({ label })),
			{ initialIndex: 0, helpText: prompt.body },
		);

		if (choice === APPROVE_ONCE) return;
		if (choice === APPROVE_SESSION) {
			sessionApprovals.add(command);
			return;
		}
		if (amendment !== undefined && choice === amendLabel) {
			const file = path.resolve(ctx.cwd, settings.amendFile);
			try {
				appendRule(file, renderAllowAmendment(amendment, AMENDMENT_JUSTIFICATION));
				engine.invalidate();
				ctx.ui.notify(`execpolicy: allow rule appended to ${file}`, "info");
			} catch (error) {
				// The user approved the command; only remembering it failed.
				const message = error instanceof Error ? error.message : String(error);
				ctx.ui.notify(`execpolicy: could not write allow rule to ${file}: ${message}`, "warning");
			}
			return;
		}

		pi.logger.debug("execpolicy: command denied by user", { command, cancelled: choice === CANCEL });
		// As in Codex: decline means "continue without it", cancel means "find a
		// different approach". Esc counts as decline.
		return choice === CANCEL
			? block(
					"The user cancelled this command and wants a different approach.",
					"Do not retry it; ask the user what to do differently.",
					verdict.reason,
				)
			: block("The user declined this command.", verdict.reason);
	}

	/** Let the model reviewer answer in place of the user. */
	async function review(call: PendingCall, verdict: DeterministicVerdict): Promise<Outcome> {
		const { ctx, command, state } = call;
		const { settings } = state;
		const model = ctx.models.resolve(settings.judgeModel);
		if (model === undefined) {
			pi.logger.warn("execpolicy: judge model not resolved", { spec: settings.judgeModel });
			return reviewUnavailable(call, verdict, `judge model ${settings.judgeModel} is not available`);
		}

		const sessionId = ctx.sessionManager.getSessionId();
		const result = await judgeCommand(
			{
				command,
				cwd: ctx.cwd,
				transcript: renderTranscript(ctx.sessionManager.getEntries()),
				...(state.judgePolicy === undefined ? {} : { policy: state.judgePolicy }),
				signal: AbortSignal.timeout(settings.judgeTimeoutMs),
			},
			{ model, apiKey: ctx.modelRegistry.resolver(model, sessionId), sessionId, retries: settings.judgeRetries },
		);
		if (!result.ok) {
			pi.logger.warn("execpolicy: review failed", { kind: result.kind, error: result.error });
			consecutiveDenials = 0;
			return reviewUnavailable(call, verdict, result.error);
		}

		const { outcome, riskLevel, userAuthorization, rationale } = result.verdict;
		if (outcome === "allow") {
			// Codex does not announce reviewer-approved commands either.
			pi.logger.debug("execpolicy: review allowed command", { command, riskLevel, userAuthorization });
			consecutiveDenials = 0;
			return;
		}
		consecutiveDenials += 1;
		const stop = consecutiveDenials >= MAX_CONSECUTIVE_DENIALS;
		ctx.ui.notify(
			stop
				? `execpolicy: ${consecutiveDenials} commands in a row were denied by review, so the turn is stopped. /execpolicy approve allows one of them once.`
				: `execpolicy: review denied (${riskLevel} risk). /execpolicy approve allows it once.`,
			"warning",
		);
		const denial = block(
			"Blocked by execution-policy review.",
			`Risk: ${riskLevel}; user authorization: ${userAuthorization}.`,
			rationale.length > 0 ? `Reason: ${rationale}` : undefined,
			REJECTION_INSTRUCTIONS,
		);
		reviewDenials.add(denial);
		if (stop) {
			consecutiveDenials = 0;
			ctx.abort();
		}
		return denial;
	}

	/**
	 * The reviewer gave no usable verdict. `judgeOnError = "allow"` runs the
	 * command; otherwise the user is asked, and with nobody to ask it is refused.
	 */
	async function reviewUnavailable(call: PendingCall, verdict: DeterministicVerdict, error: string): Promise<Outcome> {
		const { settings } = call.state;
		if (settings.judgeOnError === "allow") return;
		if (settings.ask === "never" || !call.ctx.hasUI) {
			return block(
				`Blocked by execution policy: the command could not be reviewed (${error}) and nobody can be asked to approve it.`,
			);
		}
		return askUser(call, {
			...verdict,
			decision: "prompt",
			reason: [verdict.reason, `Automatic review was unavailable (${error}).`].filter(Boolean).join("\n"),
		});
	}
}
