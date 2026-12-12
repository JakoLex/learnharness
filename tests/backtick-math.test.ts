import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { closeBacktickMath, closeBacktickMathDeep } from "../src/core/backtick-math.ts";
import { toLlmMessages } from "../src/core/native-messages.ts";

describe("closeBacktickMath — repairs inline math closed with a backtick", () => {
	it("the 2026-12-12 slip: the formula closes at the backtick, the later formula stays", () => {
		const slip = "Hauptträgheitsmomente: $\\Theta_1 = \\Theta_2 \\neq \\Theta_3`. Das ist der Fall für einen Kreisel, der um seine Symmetrieachse ($x_3$) rotiert";
		assert.equal(
			closeBacktickMath(slip),
			"Hauptträgheitsmomente: $\\Theta_1 = \\Theta_2 \\neq \\Theta_3$. Das ist der Fall für einen Kreisel, der um seine Symmetrieachse ($x_3$) rotiert",
		);
	});

	it("repairs several slips on one line and at the end of a line", () => {
		assert.equal(closeBacktickMath("Mit $md^2` und $\\phi = \\omega_0 t`, fertig"), "Mit $md^2$ und $\\phi = \\omega_0 t$, fertig");
		assert.equal(closeBacktickMath("Also $\\ddot{s} = g\\sin\\alpha`"), "Also $\\ddot{s} = g\\sin\\alpha$");
		assert.equal(closeBacktickMath("a $x^2`\nb $y_1`)"), "a $x^2$\nb $y_1$)");
	});

	it("leaves correct math, code and plain dollars alone", () => {
		const untouched = [
			"Richtig — $\\frac{1}{24}mL^2\\omega^2$. Gut.",
			"Run `echo $HOME` now",
			"Use `$x_1` in code",
			"It costs $5 and `pip install x` does it",
			"Pay $5`, then",
			"An escaped \\$x_1` stays",
			"$$x_1`$$ display",
			"double ``code $x_1` here`` span",
			"$ x_1` has a space after the dollar",
			"$x_1 ` has a space before the backtick",
			"$x_1`` two backticks",
			"$x_1`y letter after the backtick",
			"no dollar here `x`",
		];
		for (const text of untouched) assert.equal(closeBacktickMath(text), text, text);
	});

	it("skips fenced code blocks", () => {
		const text = "```sh\necho $PATH_1` x\n```\nThen $a^2` done";
		assert.equal(closeBacktickMath(text), "```sh\necho $PATH_1` x\n```\nThen $a^2$ done");
	});

	it("returns the same string when nothing changed (cache-stable, cheap)", () => {
		const text = "Plain $x$ text with `code`.";
		assert.equal(closeBacktickMath(text), text);
	});

	it("deep: walks tool arguments and keeps unchanged references", () => {
		const args = { question: "Wie groß ist $T_{rot}`?", options: [{ label: "$\\frac{1}{2}I\\omega^2`" }, { label: "nichts" }], n: 3 };
		const fixed = closeBacktickMathDeep(args);
		assert.notEqual(fixed, args);
		assert.equal(fixed.question, "Wie groß ist $T_{rot}$?");
		assert.equal(fixed.options[0]!.label, "$\\frac{1}{2}I\\omega^2$");
		assert.equal(fixed.options[1], args.options[1]);
		const clean = { question: "ok $x$", options: ["a"] };
		assert.equal(closeBacktickMathDeep(clean), clean);
	});
});

describe("toLlmMessages — the model reads its slips repaired, the record keeps them", () => {
	const assistant = (content: AssistantMessage["content"]): AgentMessage => ({
		role: "assistant", content, api: "openai-completions", provider: "faux", model: "m",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop", timestamp: 1,
	} as AgentMessage);

	it("repairs assistant text and tool arguments, not learner text", () => {
		const learner: AgentMessage = { role: "user", content: "Ich schreibe $x_1` selbst", timestamp: 0 };
		const answer = assistant([
			{ type: "thinking", thinking: "Use $a^2` here" },
			{ type: "text", text: "Also $\\Theta_3`. Weiter." },
			{ type: "toolCall", id: "c1", name: "quiz", arguments: { question: "Was ist $T_{rot}`?" } },
		]);
		const before = JSON.stringify([learner, answer]);
		const wire = toLlmMessages([learner, answer]);
		assert.equal(JSON.stringify([learner, answer]), before, "the record is not mutated");
		const userWire = wire.find((m) => m.role === "user")!;
		assert.match(JSON.stringify(userWire.content), /\$x_1`/);
		const out = wire.find((m) => m.role === "assistant") as AssistantMessage;
		assert.deepEqual(out.content[0], { type: "thinking", thinking: "Use $a^2` here" });
		assert.deepEqual(out.content[1], { type: "text", text: "Also $\\Theta_3$. Weiter." });
		assert.deepEqual((out.content[2] as { arguments: unknown }).arguments, { question: "Was ist $T_{rot}$?" });
	});

	it("passes a clean assistant message through unchanged", () => {
		const answer = assistant([{ type: "text", text: "Fine $x$." }]);
		const out = toLlmMessages([answer]).find((m) => m.role === "assistant") as AssistantMessage;
		assert.equal(out.content, (answer as AssistantMessage).content);
	});
});
