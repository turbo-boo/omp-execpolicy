import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { registerExecpolicyCommand } from "../src/slash-command.ts";
import { resolveSettings } from "../src/settings.ts";
import type { EngineState } from "../src/state.ts";

type Model = { provider: string; id: string; name?: string };

interface HarnessOptions {
	judgeModel?: string;
	sessionModel?: Model;
	resolvedModels?: Record<string, Model>;
	execResult?: { stdout: string; stderr: string; code: number; killed: boolean };
}

function controlHarness(options: HarnessOptions = {}) {
	let handler: ((args: string, ctx: ExtensionCommandContext) => Promise<void>) | undefined;
	let getArgumentCompletions: ((prefix: string) => Array<{ value: string; label: string }> | null) | undefined;
	const eventHandlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
	let output = "";
	let execCall: { command: string; args: string[]; cwd?: string } | undefined;
	let judgeModel = options.judgeModel ?? "@smol";

	const pi = {
		on(event: string, callback: (event: unknown, ctx: ExtensionContext) => unknown) {
			eventHandlers.set(event, callback);
		},
		registerCommand(
			_name: string,
			command: { handler: typeof handler; getArgumentCompletions?: typeof getArgumentCompletions },
		) {
			handler = command.handler;
			getArgumentCompletions = command.getArgumentCompletions;
		},
		async exec(command: string, args: string[], execOptions?: { cwd?: string }) {
			execCall = { command, args, cwd: execOptions?.cwd };
			if (args.slice(0, 5).join(" ") === "plugin config set omp-execpolicy judgeModel") {
				judgeModel = args[5] ?? judgeModel;
			}
			return options.execResult ?? { stdout: "ok\n", stderr: "", code: 0, killed: false };
		},
	} as unknown as ExtensionAPI;

	const resolvedModels = options.resolvedModels ?? {};
	const available = [...new Map(Object.values(resolvedModels).map(model => [`${model.provider}/${model.id}`, model])).values()];
	const session = {
		cwd: "/repo",
		model: options.sessionModel,
		models: {
			list: () => available,
			resolve: (spec: string) => resolvedModels[spec],
		},
		ui: {
			setWidget(_key: string, widget: string[] | undefined) {
				output = widget === undefined ? "" : widget.join("\n");
			},
		},
	};
	const ctx = session as unknown as ExtensionCommandContext;

	const loadState = async () =>
		({
			settings: { ...resolveSettings({}, "/agent"), judgeModel },
			resolved: { files: [], searchedDirs: [], unreadable: [] },
			loaded: { counts: {}, diagnostics: [] },
			policy: {},
			judgePolicy: undefined,
		}) as unknown as EngineState;

	registerExecpolicyCommand(pi, loadState);
	eventHandlers.get("session_start")?.({}, ctx as unknown as ExtensionContext);

	return {
		async run(args: string) {
			await handler!(args, ctx);
			return output;
		},
		complete(prefix: string) {
			return getArgumentCompletions?.(prefix) ?? null;
		},
		values(prefix: string) {
			return getArgumentCompletions?.(prefix)?.map(item => item.value) ?? [];
		},
		setSessionModel(model: Model) {
			session.model = model;
		},
		get execCall() {
			return execCall;
		},
	};
}

describe("/execpolicy model", () => {
	it("shows the judge model, not the current conversation model", async () => {
		const h = controlHarness({
			judgeModel: "@smol",
			sessionModel: { provider: "anthropic", id: "claude-opus-session" },
			resolvedModels: { "@smol": { provider: "opencode-go", id: "mimo-judge" } },
		});
		const before = await h.run("model");
		assert.equal(before, "judge: @smol → opencode-go/mimo-judge");

		h.setSessionModel({ provider: "openai", id: "gpt-session" });
		assert.equal(await h.run("model"), before);
	});

	it("persists the judge model through omp plugin config", async () => {
		const h = controlHarness({ resolvedModels: { "@slow": { provider: "anthropic", id: "claude-judge" } } });
		assert.equal(await h.run("model @slow"), "judge: @slow → anthropic/claude-judge");
		assert.deepEqual(h.execCall, {
			command: "omp",
			args: ["plugin", "config", "set", "omp-execpolicy", "judgeModel", "@slow"],
			cwd: "/repo",
		});
	});

	it("rejects an unknown judge model without changing plugin config", async () => {
		const h = controlHarness();
		assert.equal(await h.run("model missing/model"), "judge model not found: missing/model");
		assert.equal(h.execCall, undefined);
	});
});

describe("/execpolicy config", () => {
	it("delegates writes to omp plugin config without a shell", async () => {
		const h = controlHarness({ execResult: { stdout: "✓ Set judgeRetries\n", stderr: "", code: 0, killed: false } });
		assert.equal(await h.run("config set judgeRetries 2"), "✓ Set judgeRetries");
		assert.deepEqual(h.execCall, {
			command: "omp",
			args: ["plugin", "config", "set", "omp-execpolicy", "judgeRetries", "2"],
			cwd: "/repo",
		});
	});

	it("keeps the rest of the line as the value", async () => {
		const h = controlHarness();
		await h.run("config set judgePolicy ~/policies/team policy.md");
		assert.deepEqual(h.execCall?.args.slice(4), ["judgePolicy", "~/policies/team policy.md"]);
	});

	it("maps reset to the plugin config delete command", async () => {
		const h = controlHarness();
		await h.run("config reset judgeRetries");
		assert.deepEqual(h.execCall?.args, ["plugin", "config", "delete", "omp-execpolicy", "judgeRetries"]);
	});

	it("rejects an unknown key before writing anything", async () => {
		const h = controlHarness();
		assert.match(await h.run("config set judgemodel @slow"), /^Unknown setting "judgemodel"/);
		assert.equal(h.execCall, undefined);
	});

	it("validates a judge model set through config like /execpolicy model", async () => {
		const h = controlHarness();
		assert.equal(await h.run("config set judgeModel missing/model"), "judge model not found: missing/model");
		assert.equal(h.execCall, undefined);
	});

	it("warns when an environment variable overrides the saved value", async () => {
		process.env.OMP_EXECPOLICY_JUDGE_RETRIES = "3";
		try {
			assert.match(await controlHarness().run("config set judgeRetries 2"), /OMP_EXECPOLICY_JUDGE_RETRIES is set/);
		} finally {
			delete process.env.OMP_EXECPOLICY_JUDGE_RETRIES;
		}
	});

	it("surfaces plugin config failures", async () => {
		const h = controlHarness({ execResult: { stdout: "", stderr: "Invalid value\n", code: 1, killed: false } });
		const output = await h.run("config set ask sometimes");
		assert.match(output, /exit 1/);
		assert.match(output, /Invalid value/);
	});

	it("prints usage for a missing value or action", async () => {
		const h = controlHarness();
		assert.equal(await h.run("config set ask"), "Usage: /execpolicy config set <key> <value>");
		assert.match(await h.run("config"), /^Usage: \/execpolicy config <list\|get\|set\|reset>/);
		assert.equal(h.execCall, undefined);
	});
});

describe("/execpolicy autocomplete", () => {
	const h = controlHarness({
		resolvedModels: {
			"@smol": { provider: "opencode-go", id: "mimo-judge" },
			"@slow": { provider: "anthropic", id: "claude-judge" },
		},
	});

	it("keeps earlier words, because the editor replaces the whole argument text", () => {
		assert.deepEqual(h.values("config s"), ["config set "]);
		assert.deepEqual(h.values("config set judgeR"), ["config set judgeRetries "]);
		assert.deepEqual(h.values("config  set  judgeR"), ["config  set  judgeRetries "]);
		assert.deepEqual(h.values("model @sm"), ["model @smol "]);
	});

	it("offers subcommands", () => {
		assert.deepEqual(h.values("mo"), ["model "]);
		assert.ok(h.values("").includes("config "));
	});

	it("offers judge model roles and models by substring", () => {
		const values = h.values("model ");
		for (const value of ["model @smol ", "model @slow ", "model opencode-go/mimo-judge ", "model anthropic/claude-judge "]) {
			assert.ok(values.includes(value), value);
		}
		assert.deepEqual(h.values("model claude"), ["model anthropic/claude-judge "]);
	});

	it("offers config actions, keys, and the values a key accepts", () => {
		assert.deepEqual(h.values("config "), ["config list ", "config get ", "config set ", "config reset "]);
		assert.deepEqual(h.values("config get judgeOn"), ["config get judgeOnError "]);
		assert.deepEqual(h.values("config set unmatched "), [
			"config set unmatched allow ",
			"config set unmatched prompt ",
			"config set unmatched none ",
		]);
		assert.deepEqual(h.values("config set judge "), ["config set judge true ", "config set judge false "]);
		assert.ok(h.values("config set judgeModel ").includes("config set judgeModel @slow "));
	});

	it("offers nothing where no fixed set of words applies", () => {
		assert.equal(h.complete("check "), null);
		assert.equal(h.complete("config set judgePolicy "), null);
		assert.equal(h.complete("config list x"), null);
		assert.equal(h.complete("zz"), null);
	});
});
