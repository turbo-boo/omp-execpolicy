/**
 * Engine state: settings plus compiled rules, cached until an input changes.
 *
 * Every `bash` call asks for the state, so the check has to be cheap: the cache
 * key is the resolved settings plus the mtime and size of every rule file and
 * of the policy file. Files are read and parsed again only when the key
 * changes, which also picks up hand edits and "don't ask again" amendments.
 *
 * This is the only module that calls into the harness at runtime
 * (`getPluginSettings`).
 */

import * as fs from "node:fs";
import { getPluginSettings } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/loader";
import { buildPolicy } from "./policy.ts";
import { listRuleFiles, readRuleFiles, resolveRuleDirs } from "./rule-files.ts";
import { PLUGIN_NAME, resolveSettings } from "./settings.ts";
import type { EngineState } from "./state.ts";

function statKey(file: string): string {
	try {
		const stat = fs.statSync(file);
		return `${file}:${stat.mtimeMs}:${stat.size}`;
	} catch {
		return `${file}:-`;
	}
}

/** `judgePolicy` is inline text or `@<path>`; only a path is read from disk. */
function readPolicy(policy: string | undefined): string | undefined {
	if (policy === undefined || !policy.startsWith("@")) return policy;
	try {
		return fs.readFileSync(policy.slice(1), "utf8");
	} catch {
		return undefined;
	}
}

export class Engine {
	readonly #agentDir: string;
	#cache: { key: string; state: EngineState } | undefined;
	/** In-flight loads, so parallel tool calls for one directory share a read. */
	readonly #pending = new Map<string, Promise<EngineState>>();

	/** `agentDir` is omp's agent directory (`getAgentDir()`). */
	constructor(agentDir: string) {
		this.#agentDir = agentDir;
	}

	/** Drop the cache; the next {@link state} call reloads from disk. */
	invalidate(): void {
		this.#cache = undefined;
	}

	/** Settings and compiled policy for `cwd`. */
	state(cwd: string): Promise<EngineState> {
		let pending = this.#pending.get(cwd);
		if (pending === undefined) {
			pending = this.#load(cwd).finally(() => this.#pending.delete(cwd));
			this.#pending.set(cwd, pending);
		}
		return pending;
	}

	async #load(cwd: string): Promise<EngineState> {
		const settings = resolveSettings(await this.#readSettings(cwd), this.#agentDir);
		const list = listRuleFiles(settings, resolveRuleDirs(cwd, this.#agentDir), cwd);
		const policyFile = settings.judgePolicy?.startsWith("@") ? settings.judgePolicy.slice(1) : undefined;
		const key = JSON.stringify([
			cwd,
			settings,
			list.paths.map(statKey),
			policyFile === undefined ? null : statKey(policyFile),
		]);
		if (this.#cache?.key === key) return this.#cache.state;

		const resolved = readRuleFiles(list, settings, cwd);
		const loaded = buildPolicy(resolved.files);
		const state: EngineState = {
			settings,
			resolved,
			loaded,
			policy: loaded.policy,
			judgePolicy: readPolicy(settings.judgePolicy),
		};
		this.#cache = { key, state };
		return state;
	}

	async #readSettings(cwd: string): Promise<Record<string, unknown>> {
		try {
			return await getPluginSettings(PLUGIN_NAME, cwd);
		} catch {
			// An unreadable plugin lockfile must not disable judging: environment
			// overrides and defaults still apply.
			return {};
		}
	}
}
