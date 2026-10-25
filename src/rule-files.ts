/**
 * Rule-file discovery and amendment.
 *
 * Rules live in `<config dir>/rules/*.rules`, the same layout omp searches for
 * its own resources, so an existing `~/.codex/rules/*.rules` works unchanged.
 * omp's prompt rules in those directories are `.md`/`.mdc` files and are not
 * read here.
 *
 * Directories are resolved with node builtins because a plugin cannot import
 * the harness's config helpers at runtime.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { PluginSettings } from "./settings.ts";

export interface RuleFile {
	path: string;
	content: string;
}

export interface RuleFileList {
	/** Paths in load order: discovered files, then `extraRuleFiles`, then the amendment file. */
	paths: string[];
	/** Rule directories that exist. */
	searchedDirs: string[];
}

export interface ResolvedRuleFiles {
	files: RuleFile[];
	searchedDirs: string[];
	/** Explicitly configured rule files that could not be read. */
	unreadable: { path: string; error: string }[];
}

/** Config directory names in omp's priority order, highest first. */
const CONFIG_DIR_NAMES = [".omp", ".claude", ".codex", ".gemini"] as const;

/**
 * Rule directories for `cwd`, in load order: project directories, then user
 * directories, each from lowest to highest priority. `agentDir` replaces
 * `~/.omp` so profiles and `PI_CODING_AGENT_DIR` are honoured.
 */
export function resolveRuleDirs(cwd: string, agentDir: string): string[] {
	const home = os.homedir();
	const lowestFirst = [...CONFIG_DIR_NAMES].reverse();
	const dirs = [
		...lowestFirst.map(name => path.resolve(cwd, name, "rules")),
		...lowestFirst.map(name => (name === ".omp" ? path.join(agentDir, "rules") : path.join(home, name, "rules"))),
	];
	return [...new Set(dirs)];
}

/** List rule files without reading them, so an unchanged set can skip the read. */
export function listRuleFiles(settings: PluginSettings, dirs: string[], cwd: string): RuleFileList {
	const searchedDirs = dirs.filter(dir => fs.existsSync(dir));
	const paths: string[] = [];
	for (const dir of searchedDirs) {
		let entries: string[];
		try {
			entries = fs.readdirSync(dir);
		} catch {
			continue;
		}
		for (const entry of entries.sort()) {
			if (entry.endsWith(".rules")) paths.push(path.join(dir, entry));
		}
	}
	for (const extra of settings.extraRuleFiles) {
		const resolved = path.resolve(cwd, extra);
		if (!paths.includes(resolved)) paths.push(resolved);
	}
	// "Don't ask again" rules must apply even when the amendment file sits
	// outside every discovered directory.
	const amendFile = path.resolve(cwd, settings.amendFile);
	if (!paths.includes(amendFile) && fs.existsSync(amendFile)) paths.push(amendFile);
	return { paths, searchedDirs };
}

/**
 * Read listed rule files. A configured extra that cannot be read is reported;
 * a discovered file that disappeared since listing is skipped.
 */
export function readRuleFiles(list: RuleFileList, settings: PluginSettings, cwd: string): ResolvedRuleFiles {
	const explicit = new Set(settings.extraRuleFiles.map(extra => path.resolve(cwd, extra)));
	const files: RuleFile[] = [];
	const unreadable: ResolvedRuleFiles["unreadable"] = [];
	for (const file of list.paths) {
		try {
			files.push({ path: file, content: fs.readFileSync(file, "utf8") });
		} catch (error) {
			if (explicit.has(file)) {
				unreadable.push({ path: file, error: error instanceof Error ? error.message : String(error) });
			}
		}
	}
	return { files, searchedDirs: list.searchedDirs, unreadable };
}

/** Append a rule line to the amendment file, creating it and its directory if needed. */
export function appendRule(file: string, line: string): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	let existing = "";
	try {
		existing = fs.readFileSync(file, "utf8");
	} catch {
		existing = "";
	}
	const normalized = line.trim();
	if (existing.split("\n").some(entry => entry.trim() === normalized)) return;
	const separator = existing.length === 0 || existing.endsWith("\n") ? "" : "\n";
	fs.appendFileSync(file, `${separator}${normalized}\n`);
}
