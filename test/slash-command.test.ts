import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { registerExecpolicyCommand } from "../src/slash-command.ts";
import { buildPolicy } from "../src/policy.ts";
import { listRuleFiles, readRuleFiles, resolveRuleDirs } from "../src/rule-files.ts";
import { resolveSettings, type PluginSettings } from "../src/settings.ts";
import type { EngineState } from "../src/state.ts";

const RULES = `
prefix_rule(pattern = ["git", "status"], decision = "allow", justification = "read-only")
prefix_rule(pattern = ["git", "reset", "--hard"], decision = "forbidden", justification = "discards work")
prefix_rule(pattern = ["cp"], decision = "prompt")
`;

function settingsWith(overrides: Partial<PluginSettings> = {}): PluginSettings {
	return { ...resolveSettings({}, "/home/user/.omp/agent"), ...overrides };
}

/** Build a state the way the engine would, without touching the harness. */
function stateFor(content: string, overrides: Partial<PluginSettings> = {}): EngineState {
	const files = content.length === 0 ? [] : [{ path: "/repo/.omp/rules/test.rules", content }];
	const loaded = buildPolicy(files);
	return {
		settings: settingsWith(overrides),
		resolved: { files, searchedDirs: ["/repo/.omp/rules"], unreadable: [] },
		loaded,
		policy: loaded.policy,
		judgePolicy: undefined,
	};
}

/** Invoke the registered `/execpolicy` handler and return its output text. */
function harness(state: EngineState): (args: string) => Promise<string> {
	let handler: ((args: string, ctx: ExtensionCommandContext) => Promise<void>) | undefined;
	const pi = {
		pi: {},
		on() {},
		registerCommand(_name: string, options: { handler: typeof handler }) {
			handler = options.handler;
		},
	} as unknown as ExtensionAPI;
	registerExecpolicyCommand(pi, async () => state);
	return async args => {
		let output = "";
		const ctx = {
			cwd: "/repo",
			models: { resolve: () => ({ provider: "openai", id: "gpt-5-mini" }) },
			ui: {
				setWidget(_key: string, widget: string[] | undefined) {
					output = widget === undefined ? "" : widget.join("\n");
				},
			},
		} as unknown as ExtensionCommandContext;
		await handler!(args, ctx);
		return output;
	};
}

describe("/execpolicy status", () => {
	it("reports every effective setting and the rule files", async () => {
		const output = await harness(stateFor(RULES, { judgeModel: "@fast" }))("status");
		assert.match(output, /^# Execution policy/);
		assert.match(output, /^enabled: true$/m);
		assert.match(output, /^unmatched: prompt$/m);
		assert.match(output, /^judgeModel: @fast → openai\/gpt-5-mini$/m);
		assert.match(output, /^amendFile: \/home\/user\/\.omp\/agent\/rules\/default\.rules$/m);
		assert.match(output, /\/repo\/\.omp\/rules\/test\.rules \(3 rules\)/);
		assert.match(output, /searched: \/repo\/\.omp\/rules/);
	});

	it("is the default subcommand and spells an absent unmatched verdict as none", async () => {
		const output = await harness(stateFor("", { unmatched: undefined }))("");
		assert.match(output, /^unmatched: none$/m);
		assert.match(output, /\(none found\)/);
	});

	it("names the environment variable that overrides a setting", async () => {
		process.env.OMP_EXECPOLICY_JUDGE = "false";
		try {
			assert.match(await harness(stateFor(RULES))("status"), /^judge: false \[OMP_EXECPOLICY_JUDGE\]$/m);
		} finally {
			delete process.env.OMP_EXECPOLICY_JUDGE;
		}
	});
});

describe("/execpolicy files", () => {
	it("lists discovered files and reports clean diagnostics", async () => {
		const output = await harness(stateFor(RULES))("files");
		assert.match(output, /\/repo\/\.omp\/rules\/test\.rules/);
		assert.match(output, /No parse diagnostics\./);
	});

	it("surfaces parse diagnostics with a line number", async () => {
		const output = await harness(stateFor('prefix_rule(\n  pattern = ["ls"],\n  decision = "nope",\n)'))("files");
		assert.match(output, /test\.rules:1 \[error\]/);
		assert.match(output, /"allow", "prompt", or "forbidden"/);
	});
});

describe("/execpolicy rules", () => {
	it("lists every compiled rule with its decision and source", async () => {
		const output = await harness(stateFor(RULES))("rules");
		assert.match(output, /- \[allow\] git status — read-only/);
		assert.match(output, /- \[forbidden\] git reset --hard — discards work/);
		assert.match(output, /\/repo\/\.omp\/rules\/test\.rules:4/);
	});

	it("filters by pattern or justification", async () => {
		const output = await harness(stateFor(RULES))("rules discards");
		assert.match(output, /git reset --hard/);
		assert.doesNotMatch(output, /git status/);
	});

	it("reports an empty match set", async () => {
		assert.match(await harness(stateFor(RULES))("rules nothing-matches"), /# No rules matched\./);
	});
});

describe("/execpolicy check", () => {
	it("prints the Codex CLI JSON shape", async () => {
		const output = await harness(stateFor(RULES))("check git reset --hard");
		const json = JSON.parse(output) as {
			decision: string;
			matchedRules: { prefixRuleMatch: { matchedPrefix: string[]; decision: string } }[];
		};
		assert.equal(json.decision, "forbidden");
		assert.deepEqual(json.matchedRules[0]!.prefixRuleMatch.matchedPrefix, ["git", "reset", "--hard"]);
		assert.equal(json.matchedRules[0]!.prefixRuleMatch.decision, "forbidden");
	});

	it("omits the decision when nothing matches", async () => {
		const json = JSON.parse(await harness(stateFor(RULES))("check cargo build")) as Record<string, unknown>;
		assert.deepEqual(json.matchedRules, []);
		assert.equal("decision" in json, false);
	});

	it("prints usage when no command is given", async () => {
		assert.equal(await harness(stateFor(RULES))("check"), "Usage: /execpolicy check <command>");
	});
});

describe("/execpolicy explain", () => {
	it("names the deciding layer, the reason, and that the command is blocked", async () => {
		const output = await harness(stateFor(RULES))("explain git reset --hard");
		assert.match(output, /decision: forbidden/);
		assert.match(output, /deciding layer: rule/);
		assert.match(output, /discards work/);
		assert.match(output, /next: blocked/);
	});

	it("shows the dangerous-command fallback with its segments", async () => {
		const output = await harness(stateFor(RULES))("explain sudo rm -rf /tmp/x");
		assert.match(output, /decision: prompt/);
		assert.match(output, /deciding layer: heuristics/);
		assert.match(output, /forced rm/);
		assert.match(output, /- sudo rm -rf \/tmp\/x → rm -rf \/tmp\/x/);
	});

	it("says who answers a command no layer decided", async () => {
		const reviewed = await harness(stateFor(RULES, { unmatched: undefined }))("explain cargo build");
		assert.match(reviewed, /decision: \(none\)/);
		assert.match(reviewed, /next: reviewed by the judge \(@smol, 3 votes\)/);
		const passed = await harness(stateFor(RULES, { unmatched: undefined, judge: false }))("explain cargo build");
		assert.match(passed, /next: left to omp's own approval/);
	});

	it("applies the unmatched verdict when configured", async () => {
		const output = await harness(stateFor(RULES, { unmatched: "allow" }))("explain cargo build");
		assert.match(output, /decision: allow/);
		assert.match(output, /deciding layer: unmatched/);
		assert.match(output, /next: runs without approval/);
	});
});

describe("/execpolicy dispatch", () => {
	it("rejects unknown subcommands with help", async () => {
		assert.match(await harness(stateFor(RULES))("nope"), /Unknown subcommand "nope"[\s\S]*Usage: \/execpolicy/);
	});
});

describe("rule-file discovery", () => {
	it("orders project directories before user directories, agent dir last", () => {
		const dirs = resolveRuleDirs("/repo", "/home/user/.omp/agent");
		assert.equal(dirs[0], "/repo/.gemini/rules");
		assert.equal(dirs[3], "/repo/.omp/rules");
		assert.equal(dirs.at(-1), "/home/user/.omp/agent/rules");
		assert.equal(new Set(dirs).size, dirs.length);
	});

	it("loads .rules files, explicit extras, and an amendment file outside the searched directories", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "execpolicy-"));
		try {
			const dir = path.join(root, "rules");
			fs.mkdirSync(dir);
			fs.writeFileSync(path.join(dir, "a.rules"), RULES);
			fs.writeFileSync(path.join(dir, "notes.md"), "not a rule file");
			fs.writeFileSync(path.join(root, "extra.rules"), RULES);
			fs.writeFileSync(path.join(root, "amend.rules"), RULES);
			const settings = settingsWith({
				extraRuleFiles: ["extra.rules", "missing.rules"],
				amendFile: path.join(root, "amend.rules"),
			});
			const resolved = readRuleFiles(listRuleFiles(settings, [dir, path.join(root, "absent")], root), settings, root);
			assert.deepEqual(resolved.searchedDirs, [dir]);
			assert.deepEqual(
				resolved.files.map(file => path.relative(root, file.path)),
				["rules/a.rules", "extra.rules", "amend.rules"],
			);
			assert.deepEqual(resolved.unreadable.map(file => path.relative(root, file.path)), ["missing.rules"]);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});
