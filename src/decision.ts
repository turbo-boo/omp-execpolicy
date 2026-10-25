/**
 * Verdicts shared by every layer, as in Codex's `codex_execpolicy::Decision`.
 */
export type Decision = "allow" | "prompt" | "forbidden";

const DECISION_RANK: Record<Decision, number> = { allow: 0, prompt: 1, forbidden: 2 };

/** The strictest decision in `decisions`, or `undefined` when the set is empty. */
export function strictestDecision(decisions: Iterable<Decision>): Decision | undefined {
	let strictest: Decision | undefined;
	for (const decision of decisions) {
		if (strictest === undefined || DECISION_RANK[decision] > DECISION_RANK[strictest]) strictest = decision;
	}
	return strictest;
}

export function isDecision(value: unknown): value is Decision {
	return value === "allow" || value === "prompt" || value === "forbidden";
}
