/**
 * The check review (fork, owner 2026-12-09 — agent/check-review.ts): a
 * second model call reviews every graded question before the learner sees
 * it. Pins: the prompt carries the question as authored; the gate approves,
 * rejects (isError — the dock never mounts it), lets the third attempt out
 * after two rejections, lets a failed review out, and honors aborts; every
 * graded tool runs it after its own validation; the practice gate stays
 * closed on a rejection; the settings switch defaults to on; the German
 * wire text.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxToolCall, type FauxResponseStep } from "@earendil-works/pi-ai";
import {
	CHECK_REVIEW_SYSTEM_PROMPT,
	MAX_REVIEW_REJECTIONS,
	checkReviewPrompt,
	createCheckReviewGate,
	createModelCheckReviewer,
	reviewRejectedResult,
	type CheckReviewProblem,
	type CheckReviewer,
	type CheckSubject,
} from "../src/agent/check-review.ts";
import { probeExplainToolFor, probeQuizToolFor, teachExplainToolFor, teachQuizToolFor } from "../src/agent/tools.ts";
import { createPracticeGate, problemTool } from "../src/agent/tools/practice.ts";
import { germanText } from "../src/core/german.ts";
import { sanitizeUserSettings, BACKGROUND_MODEL_ROLES, ROLE_SLOT } from "../src/core/settings.ts";
import { checkReviewEnabled, resolveSettings } from "../src/core/settings-resolution.ts";
import { parseAgentSettingsBody } from "../src/server/settings-body.ts";
import { composeCheckReview } from "../components/settings/agent-section.tsx";
import { chatStore } from "../src/store/chats.ts";
import { PATHS } from "../config.ts";

fs.mkdirSync(path.join(PATHS.root, "data"), { recursive: true });
const createdChats: string[] = [];
after(() => {
	for (const id of createdChats) {
		try { fs.unlinkSync(path.join(PATHS.chats, `${id}.json`)); } catch { /* best effort */ }
	}
});
function chatWithTree(): string {
	const chat = chatStore.createChat("Check review");
	createdChats.push(chat.id);
	chatStore.saveTree(chat.id, { nodes: [{ id: "arith", title: "Adding small numbers" }], edges: [], version: 1 });
	return chat.id;
}

const quiz = {
	type: "check" as const,
	nodeId: "arith",
	question: "What is 2 + 2?",
	options: [{ label: "3", value: "a" }, { label: "4", value: "b" }],
	explanation: "Two and two make four.",
	correctAnswer: "b",
};
const explain = { type: "check" as const, nodeId: "arith", question: "Why is 2 + 2 = 4?", correctAnswer: "Counting on two from two gives four." };
const problem = { statement: "Compute 3 + 4.", mode: "recall" as const, modelSolution: "3 + 4 = 7." };
const flaw: CheckReviewProblem = { kind: "solution", detail: "Option a is the correct one, not b." };

/** A stub reviewer: answers from the queue (default: approve), records subjects. */
function stub(...answers: Array<CheckReviewProblem[] | Error>) {
	const seen: CheckSubject[] = [];
	const review: CheckReviewer = async (subject) => {
		seen.push(subject);
		const next = answers.shift() ?? [];
		if (next instanceof Error) throw next;
		return next;
	};
	return { seen, review };
}
function gateWith(...answers: Array<CheckReviewProblem[] | Error>) {
	const s = stub(...answers);
	const lines: string[] = [];
	return { ...s, lines, gate: createCheckReviewGate({ review: s.review, chatId: "c1", log: (l) => lines.push(l) }) };
}
const textOf = (r: { content: Array<{ type: string; text?: string }> }) => r.content.map((c) => c.text ?? "").join("");

describe("checkReviewPrompt: the question as authored", () => {
	it("multiple choice: options with values, the committed value, the explanation, the node", () => {
		const p = checkReviewPrompt({ tool: "quiz", ...quiz, node: "Adding small numbers" });
		assert.match(p, /^A MULTIPLE-CHOICE question — a check question/);
		assert.match(p, /Plan node: Adding small numbers\./);
		assert.match(p, /- a: 3\n- b: 4/);
		assert.match(p, /Committed correct answer \(value\):\nb/);
		assert.match(p, /Explanation shown after answering:\nTwo and two make four\./);
	});
	it("multi-select and predictions are named", () => {
		const p = checkReviewPrompt({ tool: "quiz", ...quiz, type: "predict", multiSelect: true, correctAnswer: ["a", "b"] });
		assert.match(p, /a prediction question/);
		assert.match(p, /MULTI-SELECT/);
		assert.match(p, /\na, b\n/);
	});
	it("free text and the probe phase", () => {
		const p = checkReviewPrompt({ tool: "recall", question: "Define a limit.", correctAnswer: "…" });
		assert.match(p, /^A FREE-TEXT question — an assessment question/);
		assert.match(p, /Committed correct answer:\n…/);
	});
	it("practice problem: statement and hidden model solution", () => {
		const p = checkReviewPrompt({ tool: "problem", ...problem });
		assert.match(p, /A PRACTICE PROBLEM \(demand mode: recall\)/);
		assert.match(p, /Problem statement:\nCompute 3 \+ 4\./);
		assert.match(p, /Committed model solution:\n3 \+ 4 = 7\./);
	});
	it("the system prompt names the three checks and the doubt rule", () => {
		for (const s of ["SOLUTION", "UNAMBIGUOUS", "NO GIVEAWAY", "WHEN IN DOUBT, APPROVE", "submit_verdict"]) assert.ok(CHECK_REVIEW_SYSTEM_PROMPT.includes(s), s);
	});
});

describe("the turn's gate", () => {
	it("approves: null (the question goes out) and one log line", async () => {
		const { gate, lines } = gateWith([]);
		assert.equal(await gate.admit({ tool: "quiz", ...quiz }), null);
		assert.match(lines[0]!, /^\[check-review c1\] quiz: approved \(\d+\.\d s\)$/);
	});
	it("rejects: an isError result with the findings — never the dock", async () => {
		const { gate, lines } = gateWith([flaw]);
		const r = await gate.admit({ tool: "quiz", ...quiz });
		assert.ok(r && r.isError);
		const text = textOf(r as never);
		assert.equal(text, "Check review: this question was NOT shown to the learner. The reviewer found:\n" +
			"- [solution] Option a is the correct one, not b.\n" +
			"Fix it and pose it again — the learner has not seen it, so it needs no mention.");
		assert.deepEqual((r as { details: unknown }).details, { tool: "quiz", review: [flaw] });
		assert.match(lines[0]!, /quiz: rejected #1 \[solution\]/);
	});
	it(`after ${MAX_REVIEW_REJECTIONS} rejections the next attempt goes out unreviewed, then reviewing resumes`, async () => {
		const { gate, seen, lines } = gateWith([flaw], [flaw], [flaw]);
		assert.ok((await gate.admit({ tool: "quiz", ...quiz }))?.isError);
		assert.ok((await gate.admit({ tool: "quiz", ...quiz }))?.isError);
		assert.equal(await gate.admit({ tool: "quiz", ...quiz }), null);
		assert.equal(seen.length, 2, "the third attempt is not reviewed");
		assert.match(lines[2]!, /not reviewed \(2 rejections this turn\)/);
		assert.ok((await gate.admit({ tool: "quiz", ...quiz }))?.isError, "the next question is reviewed again");
	});
	it("an approval resets the count", async () => {
		const { gate, seen } = gateWith([flaw], [], [flaw], [flaw]);
		await gate.admit({ tool: "quiz", ...quiz });
		await gate.admit({ tool: "quiz", ...quiz });
		await gate.admit({ tool: "quiz", ...quiz });
		assert.ok((await gate.admit({ tool: "quiz", ...quiz }))?.isError);
		assert.equal(seen.length, 4);
	});
	it("a failed review lets the question out unreviewed", async () => {
		const { gate, lines } = gateWith(new Error("provider down"));
		assert.equal(await gate.admit({ tool: "explain", ...explain }), null);
		assert.match(lines[0]!, /explain: review failed \(provider down\) after \d+\.\d s — posed unreviewed/);
	});
	it("an aborted turn throws pi's abort wording (the transcript stays silent)", async () => {
		const ac = new AbortController();
		const review: CheckReviewer = async () => { ac.abort(); throw new Error("aborted"); };
		const gate = createCheckReviewGate({ review, log: () => {} });
		await assert.rejects(gate.admit({ tool: "quiz", ...quiz }, ac.signal), /^Error: Operation aborted$/);
	});
	it("names a practice problem a problem", () => {
		assert.match(textOf(reviewRejectedResult("problem", [flaw]) as never), /^Check review: this problem was NOT shown/);
	});
});

describe("the graded tools run the review after their own validation", () => {
	it("teach quiz: the subject carries the node title; a rejection returns, an approval poses", async () => {
		const chatId = chatWithTree();
		const rejected = gateWith([flaw]);
		const r1 = await teachQuizToolFor({ chatId, chatStore, checkReview: rejected.gate }).execute("t1", quiz);
		assert.ok(r1.isError);
		assert.deepEqual(rejected.seen[0], { tool: "quiz", question: quiz.question, details: undefined, options: quiz.options, multiSelect: undefined,
			explanation: quiz.explanation, correctAnswer: "b", type: "check", node: "Adding small numbers" });
		const approved = gateWith([]);
		const r2 = await teachQuizToolFor({ chatId, chatStore, checkReview: approved.gate }).execute("t2", quiz);
		assert.equal(r2.isError, undefined);
		assert.equal(r2.terminate, true, "the question-posed placeholder");
	});
	it("invalid input is refused before any review", async () => {
		const chatId = chatWithTree();
		const g = gateWith([]);
		const r = await teachQuizToolFor({ chatId, chatStore, checkReview: g.gate }).execute("t", { ...quiz, nodeId: "nope" });
		assert.ok(r.isError);
		assert.equal(g.seen.length, 0);
	});
	it("teach explain, probe and recall", async () => {
		const chatId = chatWithTree();
		const g = gateWith([flaw], [flaw], [flaw]);
		assert.ok((await teachExplainToolFor({ chatId, chatStore, checkReview: g.gate }).execute("e", explain)).isError);
		const { type: _t, nodeId: _n, ...probeQuiz } = quiz;
		const fresh = gateWith([flaw], [flaw]);
		assert.ok((await probeQuizToolFor(fresh.gate).execute("p", probeQuiz)).isError);
		assert.ok((await probeExplainToolFor(fresh.gate).execute("r", { question: explain.question, correctAnswer: explain.correctAnswer })).isError);
		assert.deepEqual([g.seen[0]!.tool, fresh.seen[0]!.tool, fresh.seen[1]!.tool], ["explain", "probe", "recall"]);
		assert.equal((g.seen[0] as { node?: string }).node, "Adding small numbers");
	});
	it("without a gate (switch off) nothing is reviewed", async () => {
		const chatId = chatWithTree();
		const r = await teachQuizToolFor({ chatId, chatStore }).execute("t", quiz);
		assert.equal(r.terminate, true);
	});
});

describe("practice: the gate stays closed on a rejection", () => {
	const ctx = (chatId: string) => ({ chatId, chatStore });
	it("rejected: no active problem; approved: active", async () => {
		const chatId = chatWithTree();
		const gate = createPracticeGate(ctx(chatId));
		const g = gateWith([flaw], []);
		const tool = problemTool(gate, undefined, g.gate);
		assert.ok((await tool.execute("p1", problem)).isError);
		assert.equal(gate.problemActive, false);
		assert.deepEqual(g.seen[0], { tool: "problem", ...problem });
		const ok = await tool.execute("p2", problem);
		assert.equal(ok.isError, undefined);
		assert.equal(gate.problemActive, true);
	});
	it("an already active problem is refused without a review", async () => {
		const g = gateWith([]);
		const tool = problemTool({ problemActive: true }, undefined, g.gate);
		const r = await tool.execute("p", problem);
		assert.ok(r.isError);
		assert.match(textOf(r as never), /a problem is already active/);
		assert.equal(g.seen.length, 0);
	});
});

describe("the model reviewer (faux engine)", () => {
	const scripted = (steps: FauxResponseStep[]) => {
		const faux = createFauxCore({ tokenSize: { min: 64, max: 64 } });
		faux.setResponses(steps);
		return { faux, engine: { model: faux.getModel(), streamFn: faux.streamSimple } as never };
	};
	it("approval and findings come back as submitted", async () => {
		const ok = scripted([fauxAssistantMessage([fauxToolCall("submit_verdict", { ok: true }, { id: "v1" })], { stopReason: "toolUse" })]);
		assert.deepEqual(await createModelCheckReviewer({ engine: () => ok.engine })({ tool: "quiz", ...quiz }), []);
		const bad = scripted([fauxAssistantMessage([fauxToolCall("submit_verdict",
			{ ok: false, problems: [{ kind: "ambiguous", detail: "Both  options\nfit." }] }, { id: "v2" })], { stopReason: "toolUse" })]);
		assert.deepEqual(await createModelCheckReviewer({ engine: () => bad.engine })({ tool: "quiz", ...quiz }),
			[{ kind: "ambiguous", detail: "Both options fit." }]);
		assert.equal(bad.faux.state.callCount, 1, "a clean submit ends the run");
	});
	it("ok:false without problems goes back to the model once", async () => {
		const run = scripted([
			fauxAssistantMessage([fauxToolCall("submit_verdict", { ok: false }, { id: "v1" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("submit_verdict", { ok: true }, { id: "v2" })], { stopReason: "toolUse" }),
		]);
		assert.deepEqual(await createModelCheckReviewer({ engine: () => run.engine })({ tool: "quiz", ...quiz }), []);
		assert.equal(run.faux.state.callCount, 2);
	});
	it("no engine or no submission throws (the gate then lets the question out)", async () => {
		await assert.rejects(createModelCheckReviewer({ engine: () => undefined })({ tool: "quiz", ...quiz }), /no model configured/);
		const silent = scripted([fauxAssistantMessage("I think it is fine.")]);
		await assert.rejects(createModelCheckReviewer({ engine: () => silent.engine })({ tool: "quiz", ...quiz }), /never submitted/);
	});
});

describe("settings: the switch and the role", () => {
	it("checkReviewer is a background role on the strong slot", () => {
		assert.ok((BACKGROUND_MODEL_ROLES as readonly string[]).includes("checkReviewer"));
		assert.equal(ROLE_SLOT.checkReviewer, "strong");
	});
	it("absent = on; a stored false switches it off; a bad shape drops back to on", () => {
		assert.equal(checkReviewEnabled(resolveSettings(null)), true);
		assert.equal(checkReviewEnabled(resolveSettings(sanitizeUserSettings({ version: 1, agent: { checkReview: { enabled: false } } }))), false);
		assert.equal(checkReviewEnabled(resolveSettings(sanitizeUserSettings({ version: 1, agent: { checkReview: { enabled: "no" } } }))), true);
	});
	it("the write side validates the shape", () => {
		assert.deepEqual(parseAgentSettingsBody({ checkReview: { enabled: false } }), { ok: true, settings: { checkReview: { enabled: false } } });
		assert.equal(parseAgentSettingsBody({ checkReview: { enabled: 1 } }).ok, false);
		assert.equal(parseAgentSettingsBody({ checkReview: true }).ok, false);
	});
	it("the UI compose writes the switch explicitly", () => {
		assert.deepEqual(composeCheckReview({ tutorLanguage: "de" }, false), { tutorLanguage: "de", checkReview: { enabled: false } });
	});
});

describe("German turns", () => {
	it("head and tail turn German, the reviewer's findings stay as written", () => {
		const text = textOf(reviewRejectedResult("quiz", [flaw]) as never);
		assert.equal(germanText(text), "Check-Review: Diese Frage wurde dem Lernenden NICHT gezeigt. Der Reviewer hat gefunden:\n" +
			"- [solution] Option a is the correct one, not b.\n" +
			"Korrigiere sie und stelle sie erneut — der Lernende hat sie nicht gesehen, sie braucht also keine Erwähnung.");
		assert.match(germanText(textOf(reviewRejectedResult("problem", [flaw]) as never)), /^Check-Review: Diese Aufgabe wurde/);
	});
});
