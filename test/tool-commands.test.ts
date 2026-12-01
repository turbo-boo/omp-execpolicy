import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isToolCommandLine } from "../src/tool-commands.ts";

const NAMES = new Set(["retain", "recall", "lsp"]);

describe("isToolCommandLine", () => {
	it("accepts tool commands joined by list operators, whatever their quoted arguments hold", () => {
		for (const command of [
			`retain --items '{"content":"XIG02(242503f01221): keep it awake {usb}","context":"a & b; c | d # e"}'`,
			"recall --query 'sleep' && lsp diagnostics src/a.ts",
			"retain --items x; recall --query y || lsp status",
			"retain a |& recall b",
			"retain a\nrecall b",
			"retain a#b",
		]) {
			assert.equal(isToolCommandLine(command, NAMES), true, command);
		}
	});

	it("rejects other programs, redirection, expansion, grouping, backgrounding, and comments", () => {
		for (const command of [
			"retain x && rm -rf ~",
			"retain x | sh",
			"retain x > out.txt",
			"retain $(cat secret)",
			"retain `id`",
			'retain "$HOME"',
			"retain x & rm -rf ~",
			"(retain x)",
			"{ retain x; }",
			"FOO=1 retain x",
			"! retain x",
			"retain x # note",
			"retain 'unterminated",
			"",
		]) {
			assert.equal(isToolCommandLine(command, NAMES), false, command);
		}
	});
});
