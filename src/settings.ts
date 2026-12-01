/**
 * Plugin settings.
 *
 * Each key is read from its `OMP_EXECPOLICY_*` environment variable first, then
 * from the persisted plugin settings (`omp plugin config`, `/settings`), then
 * from the default. A value that does not parse falls through to the next
 * source. No harness imports, so the pipeline can be tested without a session.
 */

import * as os from "node:os";
import * as path from "node:path";

/** Must match `name` in package.json, or persisted settings will not resolve. */
export const PLUGIN_NAME = "omp-execpolicy";

export interface PluginSettings {
	/** Judge `bash` calls at all. */
	enabled: boolean;
	/** `never` turns every `prompt` verdict into a block. */
	ask: "always" | "never";
	/** Verdict for commands no rule matched; `undefined` (spelled `none`) means no verdict. */
	unmatched: "allow" | "prompt" | undefined;
	/** Let the model reviewer answer `prompt` verdicts instead of the user. */
	judge: boolean;
	/** `provider/id`, bare id, or a role alias such as `@smol`. */
	judgeModel: string;
	judgeTimeoutMs: number;
	/** Extra attempts after an empty or malformed review. */
	judgeRetries: number;
	/** Reviews per command, run in parallel and combined into one verdict. */
	judgeVotes: number;
	/** What happens when the reviewer returns no usable verdict. */
	judgeOnError: "ask" | "allow";
	/** Inline policy text, `@<path>` for a policy file, or `undefined` for the bundled policy. */
	judgePolicy: string | undefined;
	/** Additional `.rules` files, loaded after the discovered ones. */
	extraRuleFiles: string[];
	/** Offer "don't ask again" approvals that append an allow rule. */
	amendRules: boolean;
	/** File those allow rules are appended to. It is always loaded. */
	amendFile: string;
}

export type SettingKey = keyof PluginSettings;

/** Environment variable for each setting. Mirrors `omp.settings` in package.json. */
export const SETTING_ENV: Readonly<Record<SettingKey, string>> = {
	enabled: "OMP_EXECPOLICY_ENABLED",
	ask: "OMP_EXECPOLICY_ASK",
	unmatched: "OMP_EXECPOLICY_UNMATCHED",
	judge: "OMP_EXECPOLICY_JUDGE",
	judgeModel: "OMP_EXECPOLICY_JUDGE_MODEL",
	judgeTimeoutMs: "OMP_EXECPOLICY_JUDGE_TIMEOUT_MS",
	judgeRetries: "OMP_EXECPOLICY_JUDGE_RETRIES",
	judgeVotes: "OMP_EXECPOLICY_JUDGE_VOTES",
	judgeOnError: "OMP_EXECPOLICY_JUDGE_ON_ERROR",
	judgePolicy: "OMP_EXECPOLICY_POLICY",
	extraRuleFiles: "OMP_EXECPOLICY_RULES",
	amendRules: "OMP_EXECPOLICY_AMEND",
	amendFile: "OMP_EXECPOLICY_AMEND_FILE",
};

export const SETTING_KEYS = Object.keys(SETTING_ENV) as SettingKey[];

const BOOLEAN_VALUES = ["true", "false"] as const;
const ASK_VALUES = ["always", "never"] as const;
const UNMATCHED_VALUES = ["allow", "prompt", "none"] as const;
const ON_ERROR_VALUES = ["ask", "allow"] as const;

/** The accepted spellings of every setting that takes a fixed set of values. */
export const SETTING_CHOICES: Readonly<Partial<Record<SettingKey, readonly string[]>>> = {
	enabled: BOOLEAN_VALUES,
	ask: ASK_VALUES,
	unmatched: UNMATCHED_VALUES,
	judge: BOOLEAN_VALUES,
	judgeOnError: ON_ERROR_VALUES,
	amendRules: BOOLEAN_VALUES,
};

const JUDGE_TIMEOUT_RANGE = { min: 1_000, max: 600_000 };
const JUDGE_RETRIES_RANGE = { min: 0, max: 3 };
const JUDGE_VOTES_RANGE = { min: 1, max: 7 };

type Parse<T> = (value: unknown) => T | undefined;

function nonEmptyString(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

const parseBoolean: Parse<boolean> = value => {
	if (typeof value === "boolean") return value;
	const text = nonEmptyString(value)?.toLowerCase();
	if (text === "true" || text === "1") return true;
	if (text === "false" || text === "0") return false;
	return undefined;
};

function parseEnum<T extends string>(allowed: readonly T[]): Parse<T> {
	return value => {
		const text = nonEmptyString(value);
		return text !== undefined && (allowed as readonly string[]).includes(text) ? (text as T) : undefined;
	};
}

function parseInteger(range: { min: number; max: number }): Parse<number> {
	return value => {
		const number = typeof value === "number" ? value : Number(nonEmptyString(value) ?? Number.NaN);
		if (!Number.isFinite(number)) return undefined;
		return Math.min(range.max, Math.max(range.min, Math.floor(number)));
	};
}

/** A list setting is an array of paths or one comma-separated string. */
const parsePathList: Parse<string[]> = value => {
	const entries = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : undefined;
	if (entries === undefined) return undefined;
	const paths = entries.map(nonEmptyString).filter((entry): entry is string => entry !== undefined);
	return paths.length > 0 ? paths.map(expandHome) : undefined;
};

const parsePath: Parse<string> = value => {
	const text = nonEmptyString(value);
	return text === undefined ? undefined : expandHome(text);
};

/**
 * Multi-line text is the policy itself; a single line is a path to a policy
 * file, marked with `@` so the engine knows to read (and watch) it.
 */
const parsePolicy: Parse<string> = value => {
	if (typeof value !== "string" || value.trim().length === 0) return undefined;
	return value.includes("\n") ? value : `@${expandHome(value.trim())}`;
};

function expandHome(target: string): string {
	if (target === "~") return os.homedir();
	if (target.startsWith("~/")) return path.join(os.homedir(), target.slice(2));
	return target;
}

/** The environment variable overriding `key`, when it is set to a non-empty value. */
export function envOverride(key: SettingKey): string | undefined {
	return nonEmptyString(process.env[SETTING_ENV[key]]) === undefined ? undefined : SETTING_ENV[key];
}

/**
 * Resolve the effective settings.
 *
 * `persisted` is the plugin's stored settings (global merged with project
 * overrides). `agentDir` is omp's agent directory, which holds the default
 * amendment file so that it lands in a directory rules are discovered from.
 */
export function resolveSettings(persisted: Record<string, unknown> | undefined, agentDir: string): PluginSettings {
	const stored = persisted ?? {};
	const read = <T>(key: SettingKey, parse: Parse<T>): T | undefined =>
		parse(process.env[SETTING_ENV[key]]) ?? parse(stored[key]);

	const unmatched = read("unmatched", parseEnum(UNMATCHED_VALUES)) ?? "prompt";
	return {
		enabled: read("enabled", parseBoolean) ?? true,
		ask: read("ask", parseEnum(ASK_VALUES)) ?? "always",
		unmatched: unmatched === "none" ? undefined : unmatched,
		judge: read("judge", parseBoolean) ?? true,
		judgeModel: read("judgeModel", nonEmptyString) ?? "@smol",
		judgeTimeoutMs: read("judgeTimeoutMs", parseInteger(JUDGE_TIMEOUT_RANGE)) ?? 15_000,
		judgeRetries: read("judgeRetries", parseInteger(JUDGE_RETRIES_RANGE)) ?? 1,
		judgeVotes: read("judgeVotes", parseInteger(JUDGE_VOTES_RANGE)) ?? 3,
		judgeOnError: read("judgeOnError", parseEnum(ON_ERROR_VALUES)) ?? "ask",
		judgePolicy: read("judgePolicy", parsePolicy),
		extraRuleFiles: read("extraRuleFiles", parsePathList) ?? [],
		amendRules: read("amendRules", parseBoolean) ?? false,
		amendFile: read("amendFile", parsePath) ?? path.join(agentDir, "rules", "default.rules"),
	};
}
