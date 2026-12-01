/**
 * omp tool commands: tools omp runs as commands inside `bash`, such as
 * `retain …` or `lsp …`. A line made only of them starts no program, and omp
 * puts each command through its tool's own approval, as for a direct call.
 */

import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { splitTopLevel, tokenizePiece } from "./command.ts";

/** omp's mount rule; hosts that predate tool commands do not export it. */
type MountRule = (tool: { name: string; loadMode: string }) => boolean;

/**
 * Enabled built-in tools omp mounts as commands. Extension tools are left out:
 * whether they mount depends on a load mode they declare, which is not visible here.
 */
export function toolCommandNames(pi: ExtensionAPI): ReadonlySet<string> {
	const harness = pi.pi;
	if (!("isMountableAsToolCommand" in harness) || typeof harness.isMountableAsToolCommand !== "function") {
		return new Set();
	}
	// Exported by omp ≥ 19 with this signature; the dev types predate it.
	const mountable = harness.isMountableAsToolCommand as MountRule;
	return new Set(
		pi.getActiveTools().filter(
			name =>
				Object.hasOwn(harness.BUILTIN_TOOLS, name) &&
				mountable({ name, loadMode: harness.defaultLoadModeForToolName(name) }),
		),
	);
}

/**
 * Whether every command of `command` is one of `names`, joined only by `;`,
 * `&&`, `||`, `|`, `|&` and newlines, with no redirection, expansion,
 * substitution, grouping, backgrounding, comment or assignment prefix. This is
 * omp's own test for such a line, stricter where that is simpler.
 */
export function isToolCommandLine(command: string, names: ReadonlySet<string>): boolean {
	if (names.size === 0 || /[<>`$\r]/.test(command)) return false;
	let quote: "'" | '"' | undefined;
	for (let index = 0; index < command.length; index++) {
		const char = command[index]!;
		if (quote !== undefined) {
			if (char === quote) quote = undefined;
			else if (char === "\\" && quote === '"') index += 1;
		} else if (char === "'" || char === '"') quote = char;
		else if (char === "\\") index += 1;
		else if (char === "(" || char === ")") return false;
		else if (char === "&" && command[index + 1] !== "&" && !/[&|]/.test(command[index - 1] ?? "")) return false;
		else if (char === "#" && /^$|[\s;&|]/.test(command[index - 1] ?? "")) return false;
	}
	if (quote !== undefined) return false;
	const pieces = splitTopLevel(command);
	return pieces.length > 0 && pieces.every(piece => names.has(tokenizePiece(piece).argv[0] ?? ""));
}
