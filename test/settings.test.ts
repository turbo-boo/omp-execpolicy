import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { SETTING_CHOICES, SETTING_ENV, SETTING_KEYS, resolveSettings } from "../src/settings.ts";

const AGENT_DIR = "/home/user/.omp/agent";

function withEnv(name: string, value: string, run: () => void): void {
	process.env[name] = value;
	try {
		run();
	} finally {
		delete process.env[name];
	}
}

describe("resolveSettings", () => {
	it("ships the reviewer-on, prompt-by-default posture", () => {
		const config = resolveSettings(undefined, AGENT_DIR);
		assert.equal(config.enabled, true);
		assert.equal(config.ask, "always");
		assert.equal(config.unmatched, "prompt");
		assert.equal(config.judge, true);
		assert.equal(config.judgeModel, "@smol");
		assert.equal(config.judgeRetries, 1);
		assert.equal(config.judgeVotes, 3);
		assert.equal(config.amendRules, false);
	});

	it("puts the default amendment file under the agent directory", () => {
		assert.equal(resolveSettings({}, "/profiles/work/agent").amendFile, "/profiles/work/agent/rules/default.rules");
		assert.equal(resolveSettings({ amendFile: "~/x.rules" }, AGENT_DIR).amendFile, path.join(os.homedir(), "x.rules"));
	});

	it("lets the environment override persisted values", () => {
		withEnv("OMP_EXECPOLICY_ASK", "always", () => {
			assert.equal(resolveSettings({ ask: "never" }, AGENT_DIR).ask, "always");
		});
		withEnv("OMP_EXECPOLICY_JUDGE_RETRIES", "3", () => {
			assert.equal(resolveSettings({ judgeRetries: 1 }, AGENT_DIR).judgeRetries, 3);
		});
	});

	it("falls through to the persisted value when the environment value does not parse", () => {
		withEnv("OMP_EXECPOLICY_JUDGE_TIMEOUT_MS", "soon", () => {
			assert.equal(resolveSettings({ judgeTimeoutMs: 30_000 }, AGENT_DIR).judgeTimeoutMs, 30_000);
		});
		withEnv("OMP_EXECPOLICY_JUDGE_RETRIES", "", () => {
			assert.equal(resolveSettings({ judgeRetries: 2 }, AGENT_DIR).judgeRetries, 2);
		});
	});

	it("ignores values outside the documented enums", () => {
		assert.equal(resolveSettings({ ask: "sometimes" }, AGENT_DIR).ask, "always");
		assert.equal(resolveSettings({ unmatched: "deny" }, AGENT_DIR).unmatched, "prompt");
		assert.equal(resolveSettings({ judgeOnError: "deny" }, AGENT_DIR).judgeOnError, "ask");
	});

	it("spells 'no verdict for unmatched commands' as none", () => {
		assert.equal(resolveSettings({ unmatched: "none" }, AGENT_DIR).unmatched, undefined);
		assert.equal(resolveSettings({ unmatched: "allow" }, AGENT_DIR).unmatched, "allow");
	});

	it("floors numbers and clamps them to the documented range", () => {
		assert.equal(resolveSettings({ judgeRetries: 0 }, AGENT_DIR).judgeRetries, 0);
		assert.equal(resolveSettings({ judgeRetries: 2.9 }, AGENT_DIR).judgeRetries, 2);
		assert.equal(resolveSettings({ judgeRetries: 99 }, AGENT_DIR).judgeRetries, 3);
		assert.equal(resolveSettings({ judgeTimeoutMs: 0 }, AGENT_DIR).judgeTimeoutMs, 1_000);
	});

	it("splits a comma-separated rule file list", () => {
		assert.deepEqual(resolveSettings({ extraRuleFiles: "a.rules, ~/b.rules," }, AGENT_DIR).extraRuleFiles, [
			"a.rules",
			path.join(os.homedir(), "b.rules"),
		]);
		withEnv("OMP_EXECPOLICY_RULES", "/x.rules,/y.rules", () => {
			assert.deepEqual(resolveSettings({}, AGENT_DIR).extraRuleFiles, ["/x.rules", "/y.rules"]);
		});
	});

	it("reads a one-line judge policy as a path and multi-line text as the policy", () => {
		assert.equal(resolveSettings({}, AGENT_DIR).judgePolicy, undefined);
		assert.equal(
			resolveSettings({ judgePolicy: "~/my-policy.md" }, AGENT_DIR).judgePolicy,
			`@${path.join(os.homedir(), "my-policy.md")}`,
		);
		assert.equal(resolveSettings({ judgePolicy: "line one\nline two" }, AGENT_DIR).judgePolicy, "line one\nline two");
	});
});

describe("plugin manifest", () => {
	const manifest = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
		name: string;
		omp: { settings: Record<string, { type: string; env: string; values?: string[] }> };
	};

	it("declares exactly the settings the resolver reads, with the same env vars and values", () => {
		const declared = manifest.omp.settings;
		assert.deepEqual(Object.keys(declared).sort(), [...SETTING_KEYS].sort());
		for (const key of SETTING_KEYS) {
			const schema = declared[key]!;
			assert.equal(schema.env, SETTING_ENV[key], key);
			const choices = SETTING_CHOICES[key];
			if (schema.type === "enum") assert.deepEqual(schema.values, choices, key);
			if (schema.type === "boolean") assert.deepEqual(choices, ["true", "false"], key);
		}
	});
});
