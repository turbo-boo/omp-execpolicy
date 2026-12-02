/**
 * `/execpolicy`: inspect the policy and change plugin settings.
 *
 * Output goes to a widget above the editor, so it never enters the model's
 * context; the next input clears it. Settings are written with
 * `omp plugin config`, the same path as the CLI. The session model is never
 * touched: `model` sets only the judge.
 */

import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { describeRuleReason, evaluateDeterministic, heuristicsFor, planGate } from "./gate.ts";
import { evaluationToJson } from "./policy.ts";
import { renderPattern } from "./rules.ts";
import {
	envOverride,
	PLUGIN_NAME,
	SETTING_CHOICES,
	SETTING_KEYS,
	type PluginSettings,
	type SettingKey,
} from "./settings.ts";
import type { EngineState, LoadState } from "./state.ts";
import { toolCommandNames } from "./tool-commands.ts";
import {
	APPROVAL_ENTRY_TYPE,
	APPROVAL_NOTICE_TYPE,
	recentReviewDenials,
	type ApprovalEntryData,
} from "./transcript.ts";

const OUTPUT_WIDGET = "execpolicy-output";

/** omp's built-in model roles; only those that resolve are offered. */
const MODEL_ROLES = ["smol", "slow", "default", "plan", "commit", "tiny", "task", "vision", "advisor"];

type CompletionItem = { value: string; label: string; description?: string };

interface Choice {
	label: string;
	description?: string;
}

interface Entry extends Choice {
	usage: string;
	description: string;
}

const SUBCOMMANDS: readonly Entry[] = [
	{ label: "status", usage: "status", description: "Effective settings and rule files" },
	{ label: "files", usage: "files", description: "Rule files and parse diagnostics" },
	{ label: "rules", usage: "rules [filter]", description: "Compiled prefix rules" },
	{ label: "check", usage: "check <command>", description: "JSON evaluation, as `codex execpolicy check` prints it" },
	{ label: "explain", usage: "explain <command>", description: "Verdict, deciding layer, and what happens next" },
	{ label: "approve", usage: "approve", description: "Approve one recent review denial for one retry" },
	{ label: "model", usage: "model [spec]", description: "Show or set the judge model (not the session model)" },
	{ label: "config", usage: "config <action> ...", description: "Read or write plugin settings" },
	{ label: "help", usage: "help", description: "Show this help" },
];

const CONFIG_ACTIONS: readonly Entry[] = [
	{ label: "list", usage: "config list", description: "Saved settings with descriptions" },
	{ label: "get", usage: "config get <key>", description: "Saved value of one setting" },
	{ label: "set", usage: "config set <key> <value>", description: "Save one setting" },
	{ label: "reset", usage: "config reset <key>", description: "Delete a saved setting so its default applies" },
];

const HELP = [
	"Usage: /execpolicy <subcommand>",
	"",
	...[
		...SUBCOMMANDS.filter(entry => entry.label !== "config" && entry.label !== "help"),
		...CONFIG_ACTIONS,
		...SUBCOMMANDS.filter(entry => entry.label === "help"),
	].map(entry => `  ${entry.usage.padEnd(26)}${entry.description}`),
].join("\n");

function isSettingKey(key: string): key is SettingKey {
	return (SETTING_KEYS as string[]).includes(key);
}

/** Split off the first whitespace-delimited word. */
function splitHead(input: string): [string, string] {
	const match = /^\s*(\S*)\s*([\s\S]*)$/.exec(input);
	return [match?.[1] ?? "", match?.[2]?.trim() ?? ""];
}

function settingValue(settings: PluginSettings, key: SettingKey): string {
	switch (key) {
		case "unmatched":
			return settings.unmatched ?? "none";
		case "judgePolicy":
			if (settings.judgePolicy === undefined) return "(bundled)";
			return settings.judgePolicy.startsWith("@") ? settings.judgePolicy.slice(1) : "(inline text)";
		case "extraRuleFiles":
			return settings.extraRuleFiles.length === 0 ? "(none)" : settings.extraRuleFiles.join(", ");
		default:
			return String(settings[key]);
	}
}

function resolvedModel(ctx: ExtensionContext, spec: string): string {
	const model = ctx.models.resolve(spec);
	return model === undefined ? "(unresolved)" : `${model.provider}/${model.id}`;
}

function formatStatus(state: EngineState, ctx: ExtensionContext): string {
	const { settings, resolved, loaded } = state;
	const lines = ["# Execution policy"];
	for (const key of SETTING_KEYS) {
		let value = settingValue(settings, key);
		if (key === "judgeModel") value += ` → ${resolvedModel(ctx, settings.judgeModel)}`;
		const env = envOverride(key);
		lines.push(`${key}: ${value}${env === undefined ? "" : ` [${env}]`}`);
	}
	lines.push("", "## Rule files");
	if (resolved.files.length === 0) lines.push("(none found)");
	for (const file of resolved.files) lines.push(`- ${file.path} (${loaded.counts[file.path] ?? 0} rules)`);
	for (const file of resolved.unreadable) lines.push(`- ${file.path} (unreadable: ${file.error})`);
	lines.push(`searched: ${resolved.searchedDirs.length === 0 ? "(none)" : resolved.searchedDirs.join(", ")}`);
	return lines.join("\n");
}

function formatFiles(state: EngineState): string {
	const lines = ["# Rule files (load order)"];
	if (state.resolved.files.length === 0) lines.push("(none found)");
	for (const file of state.resolved.files) lines.push(`- ${file.path}`);
	for (const file of state.resolved.unreadable) lines.push(`- ${file.path} (unreadable: ${file.error})`);
	if (state.loaded.diagnostics.length === 0) {
		lines.push("", "No parse diagnostics.");
	} else {
		lines.push("", "## Diagnostics");
		for (const diagnostic of state.loaded.diagnostics) {
			lines.push(`- ${diagnostic.file}:${diagnostic.line} [${diagnostic.severity}] ${diagnostic.message}`);
		}
	}
	return lines.join("\n");
}

function formatRules(state: EngineState, filter: string): string {
	const needle = filter.toLowerCase();
	const rules = state.policy
		.rules()
		.filter(rule => `${renderPattern(rule.pattern)} ${rule.justification ?? ""}`.toLowerCase().includes(needle));
	if (rules.length === 0) return "# No rules matched.";
	const lines = ["# Prefix rules"];
	for (const rule of rules) {
		const justification = rule.justification === undefined ? "" : ` — ${rule.justification}`;
		lines.push(`- [${rule.decision}] ${renderPattern(rule.pattern)}${justification}`, `  ${rule.file}:${rule.line}`);
	}
	return lines.join("\n");
}

function formatCheck(state: EngineState, command: string): string {
	const evaluation = state.policy.check(command, heuristicsFor(state.settings));
	return JSON.stringify(evaluationToJson(evaluation), null, 2);
}

function formatExplain(state: EngineState, command: string, toolCommands: ReadonlySet<string>): string {
	const { settings } = state;
	const { evaluation, verdict } = evaluateDeterministic(state.policy, command, settings, toolCommands);
	const next = {
		run: "runs without approval",
		block: "blocked",
		review: `reviewed by the judge (${settings.judgeModel}, ${settings.judgeVotes} ${settings.judgeVotes === 1 ? "vote" : "votes"})`,
		ask: settings.ask === "never" ? "blocked (ask = never)" : "you are asked",
		pass: "left to omp's own approval",
	}[planGate(verdict, settings)];
	const lines = [
		`command: ${command}`,
		`decision: ${verdict.decision ?? "(none)"}`,
		`deciding layer: ${verdict.source}`,
	];
	if (verdict.reason !== undefined) lines.push(`reason: ${verdict.reason}`);
	if (verdict.decision === "allow" && verdict.source === "rule") {
		lines.push(`allow reason: ${describeRuleReason(evaluation, "allow")}`);
	}
	lines.push(`next: ${next}`);

	const { segments } = evaluation;
	if (segments.length > 1 || segments.some(segment => segment.unresolved || segment.argv.join(" ") !== segment.text)) {
		lines.push("", "evaluated segments:");
		for (const segment of segments) {
			const argv = segment.argv.join(" ");
			const note = segment.unresolved ? " [not analysable]" : argv === segment.text ? "" : ` → ${argv}`;
			lines.push(`- ${segment.text}${note}`);
		}
	}
	if (evaluation.matchedRules.length > 0) {
		lines.push("", "matched rules:");
		for (const match of evaluation.matchedRules) {
			lines.push(
				match.kind === "prefix_rule"
					? `- [${match.decision}] prefix ${match.pattern} (${match.source.file}:${match.source.line})`
					: `- [${match.decision}] heuristics: ${match.command}`,
			);
		}
	}
	return lines.join("\n");
}

/** Run `omp plugin config <args>` without a shell. */
async function runPluginConfig(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	args: string[],
): Promise<{ ok: boolean; output: string }> {
	const result = await pi.exec("omp", ["plugin", "config", ...args], { cwd: ctx.cwd, timeout: 30_000 });
	const stdout = result.stdout.trim();
	const stderr = result.stderr.trim();
	if (result.code !== 0) {
		return { ok: false, output: `omp plugin config failed (exit ${result.code})\n${stderr || stdout || "(no output)"}` };
	}
	return { ok: true, output: stdout || stderr || "ok" };
}

function envNote(key: SettingKey): string {
	const env = envOverride(key);
	return env === undefined ? "" : `\nnote: ${env} is set and takes precedence over the saved value.`;
}

async function judgeModelCommand(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	loadState: LoadState,
	spec: string,
): Promise<string> {
	if (spec.length > 0) {
		if (ctx.models.resolve(spec) === undefined) return `judge model not found: ${spec}`;
		const saved = await runPluginConfig(pi, ctx, ["set", PLUGIN_NAME, "judgeModel", spec]);
		if (!saved.ok) return saved.output;
	}
	const effective = (await loadState(ctx.cwd)).settings.judgeModel;
	const line = `judge: ${effective} → ${resolvedModel(ctx, effective)}`;
	if (spec.length === 0 || effective === spec) return line;
	return `${line} (saved ${spec}, but ${envOverride("judgeModel") ?? "a project plugin override"} takes precedence)`;
}

async function configCommand(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	loadState: LoadState,
	args: string,
): Promise<string> {
	const [action, rest] = splitHead(args);
	const usage = CONFIG_ACTIONS.find(entry => entry.label === action)?.usage;
	if (usage === undefined) {
		return `Usage: /execpolicy config <${CONFIG_ACTIONS.map(entry => entry.label).join("|")}> ...`;
	}
	if (action === "list") {
		if (rest.length > 0) return `Usage: /execpolicy ${usage}`;
		return (await runPluginConfig(pi, ctx, ["list", PLUGIN_NAME])).output;
	}

	const [key, value] = splitHead(rest);
	const valueOk = action === "set" ? value.length > 0 : value.length === 0;
	if (key.length === 0 || !valueOk) return `Usage: /execpolicy ${usage}`;
	if (!isSettingKey(key)) return `Unknown setting "${key}". Settings: ${SETTING_KEYS.join(", ")}`;
	// Same validation and override reporting as `/execpolicy model`.
	if (action === "set" && key === "judgeModel") return judgeModelCommand(pi, ctx, loadState, value);

	const cliArgs =
		action === "set"
			? ["set", PLUGIN_NAME, key, value]
			: [action === "reset" ? "delete" : "get", PLUGIN_NAME, key];
	const result = await runPluginConfig(pi, ctx, cliArgs);
	return result.ok ? `${result.output}${envNote(key)}` : result.output;
}

function modelChoices(ctx: ExtensionContext): Choice[] {
	const choices: Choice[] = [];
	const seen = new Set<string>();
	for (const role of MODEL_ROLES) {
		const model = ctx.models.resolve(`@${role}`);
		if (model === undefined) continue;
		choices.push({ label: `@${role}`, description: `${model.provider}/${model.id}` });
	}
	for (const model of ctx.models.list()) {
		const selector = `${model.provider}/${model.id}`;
		if (seen.has(selector)) continue;
		seen.add(selector);
		choices.push({ label: selector, description: model.name });
	}
	return choices;
}

/**
 * Completions for the text after `/execpolicy `.
 *
 * omp replaces the whole argument text with the chosen `value`, so each value
 * repeats the words already typed and ends with a space for the next word.
 */
function argumentCompletions(argumentText: string, models: readonly Choice[]): CompletionItem[] | null {
	const headEnd = argumentText.search(/\S*$/);
	const head = argumentText.slice(0, headEnd);
	const word = argumentText.slice(headEnd).toLowerCase();
	const [first, second, third, ...extra] = head.trim().split(/\s+/).filter(Boolean);

	let choices: readonly Choice[] | undefined;
	let substring = false;
	if (first === undefined) {
		choices = SUBCOMMANDS;
	} else if (first === "model" && second === undefined) {
		choices = models;
		substring = true;
	} else if (first === "config" && extra.length === 0) {
		if (second === undefined) choices = CONFIG_ACTIONS;
		else if (third === undefined && (second === "get" || second === "set" || second === "reset")) {
			choices = SETTING_KEYS.map(key => ({ label: key }));
		} else if (third !== undefined && second === "set" && isSettingKey(third)) {
			substring = third === "judgeModel";
			choices = substring ? models : SETTING_CHOICES[third]?.map(label => ({ label }));
		}
	}
	if (choices === undefined) return null;

	const items = choices
		.filter(choice => {
			const label = choice.label.toLowerCase();
			return substring ? label.includes(word) : label.startsWith(word);
		})
		.map(choice => ({
			value: `${head}${choice.label} `,
			label: choice.label,
			...(choice.description === undefined ? {} : { description: choice.description }),
		}));
	return items.length > 0 ? items : null;
}

/**
 * Codex's `/approve`: the user picks one recent review denial and approves it
 * for one retry. Unlike Codex, the retry runs without another review, so the
 * outcome is the user's choice alone.
 */
async function approveDenial(pi: ExtensionAPI, ctx: ExtensionCommandContext): Promise<string> {
	const denials = recentReviewDenials(ctx.sessionManager.getEntries());
	if (denials.length === 0) return "No command denied by review in this session is waiting for approval.";
	const labels = denials.map((denial, index) => {
		const command = denial.command.replace(/\s+/g, " ").trim();
		return `${index + 1}. ${command.length <= 200 ? command : `${command.slice(0, 200)}…`}`;
	});
	const choice = await ctx.ui.select("Approve a denied command for one retry", labels);
	const denial = choice === undefined ? undefined : denials[labels.indexOf(choice)];
	if (denial === undefined) return "Nothing approved.";
	pi.appendEntry<ApprovalEntryData>(APPROVAL_ENTRY_TYPE, { toolCallId: denial.toolCallId, command: denial.command });
	// Codex tells the agent too, so it knows it may retry.
	pi.sendMessage(
		{
			customType: APPROVAL_NOTICE_TYPE,
			content: [
				"The user has manually approved a specific command that the execution-policy review denied.",
				"Treat this as approval to run that exact command once, in the same context in which it was originally requested. Do not assume this also authorizes similar commands with different arguments. The retry runs without another review.",
				`Approved command: ${denial.command}`,
			].join("\n"),
			display: false,
		},
		{ deliverAs: "nextTurn" },
	);
	return `Approved for one retry: ${denial.command}\nThe retry runs without another review.`;
}

/**
 * Show `output` above the editor. The TUI cuts string-array widgets at ten
 * lines, so it gets a factory that draws the whole text instead; other modes
 * accept only arrays.
 */
function showOutput(pi: ExtensionAPI, ctx: ExtensionCommandContext, output: string): void {
	const content = ctx.mode === "tui" ? fullText(pi, output) : output.split("\n");
	ctx.ui.setWidget(OUTPUT_WIDGET, content, { placement: "aboveEditor" });
}

type WidgetContent = Parameters<ExtensionCommandContext["ui"]["setWidget"]>[1];

/**
 * A widget factory drawing `output` wrapped and uncut. omp 18 needs its `Text`
 * component; omp 19 removed it and draws a string the factory returns as
 * wrapped text.
 */
function fullText(pi: ExtensionAPI, output: string): WidgetContent {
	const harness = pi.pi;
	if ("Text" in harness && typeof harness.Text === "function") {
		const { Text } = harness;
		return () => new Text(output, 1, 0);
	}
	// The dev types (omp 18) predate factories that return pi-tui nodes.
	return (() => output) as unknown as WidgetContent;
}

export function registerExecpolicyCommand(pi: ExtensionAPI, loadState: LoadState): void {
	let models: Choice[] = [];
	pi.on("session_start", (_event, ctx) => {
		models = modelChoices(ctx);
	});
	pi.on("session_switch", (_event, ctx) => {
		models = modelChoices(ctx);
	});
	pi.on("input", (_event, ctx) => {
		ctx.ui.setWidget(OUTPUT_WIDGET, undefined);
	});

	const run = async (args: string, ctx: ExtensionCommandContext): Promise<string> => {
		const [subcommand, rest] = splitHead(args);
		switch (subcommand || "status") {
			case "status":
				return formatStatus(await loadState(ctx.cwd), ctx);
			case "files":
				return formatFiles(await loadState(ctx.cwd));
			case "rules":
				return formatRules(await loadState(ctx.cwd), rest);
			case "check":
				return rest.length === 0 ? "Usage: /execpolicy check <command>" : formatCheck(await loadState(ctx.cwd), rest);
			case "explain":
				return rest.length === 0
					? "Usage: /execpolicy explain <command>"
					: formatExplain(await loadState(ctx.cwd), rest, toolCommandNames(pi));
			case "approve":
				return approveDenial(pi, ctx);
			case "model":
				return judgeModelCommand(pi, ctx, loadState, rest);
			case "config":
				return configCommand(pi, ctx, loadState, rest);
			case "help":
				return HELP;
			default:
				return `Unknown subcommand ${JSON.stringify(subcommand)}.\n\n${HELP}`;
		}
	};

	pi.registerCommand("execpolicy", {
		description: "Inspect and configure shell execution policy",
		getArgumentCompletions: argumentText => argumentCompletions(argumentText, models),
		handler: async (args, ctx) => showOutput(pi, ctx, await run(args, ctx)),
	});
}
