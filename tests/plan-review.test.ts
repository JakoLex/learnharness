/**
 * The plan review (fork, owner 2026-12-12 — agent/plan-review.ts): the
 * Kapitel-3 plan left out 3.2.5 and 3.2.6 although "das ganze Kapitel 3" was
 * agreed. Pins: the transcript readers (scope, ledger, teaching text,
 * omissions); the gate approves, rejects (nothing saved), lets the third plan
 * through after two rejections and a failed review through; plan_init reviews
 * the first plan and rewrites that drop nodes — not additions, not invalid
 * maps; begin_node's end-check note on the last unstarted node;
 * coverage_review; the switch and role; the German wire texts.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	COVERAGE_NUDGE,
	COVERAGE_REVIEW_SYSTEM_PROMPT,
	MAX_PLAN_REJECTIONS,
	PLAN_REVIEW_SYSTEM_PROMPT,
	coverageLedger,
	coverageResultText,
	coverageReviewPrompt,
	createPlanReviewGate,
	latestOmissions,
	planReviewPrompt,
	planScope,
	teachingText,
	type CoverageGap,
	type CoverageReviewer,
	type CoverageSubject,
	type PlanReviewProblem,
	type PlanReviewer,
	type PlanSubject,
} from "../src/agent/plan-review.ts";
import { planTools } from "../src/agent/tools/plan.ts";
import { germanText } from "../src/core/german.ts";
import { sanitizeUserSettings, BACKGROUND_MODEL_ROLES, ROLE_SLOT } from "../src/core/settings.ts";
import { planReviewEnabled, resolveSettings } from "../src/core/settings-resolution.ts";
import { parseAgentSettingsBody } from "../src/server/settings-body.ts";
import { composePlanReview } from "../components/settings/agent-section.tsx";
import type { PlanTree } from "../src/core/contracts.ts";

// ─── a small transcript ─────────────────────────────────────────────────────

let n = 0;
const id = (p: string) => `${p}${++n}`;
const user = (text: string) => ({ id: id("u"), role: "user", content: text, timestamp: 0 });
const call = (name: string, args: unknown, callId = id("c")) => ({ id: id("a"), role: "assistant", content: [{ type: "toolCall", id: callId, name, arguments: args }], timestamp: 0 });
const said = (text: string) => ({ id: id("a"), role: "assistant", content: [{ type: "text", text }], timestamp: 0 });
const result = (callId: string, name: string, text: string, isError = false) => ({ id: id("r"), role: "toolResult", toolCallId: callId, toolName: name, content: [{ type: "text", text }], isError, timestamp: 0 });

const tree: PlanTree = {
	nodes: [{ id: "lagrange", title: "Lagrange-Gleichung" }, { id: "hamilton", title: "Hamilton-Funktion" }, { id: "phase", title: "Phasenraum" }],
	edges: [],
	version: 1,
} as PlanTree;

function lesson(): any[] {
	return [
		user("Bring mir Kapitel 3 von Arrigoni bei."),
		call("ask_user_question", { question: "Ganzes Kapitel oder nur den Rechenkern?" }, "ask1"),
		result("ask1", "ask_user_question", JSON.stringify({ kind: "ask", answers: [{ index: 1, label: "Ganze Kapitel 3, in Buchreihenfolge", letter: "A" }] })),
		call("probe_done", { assessment: JSON.stringify({ strands: [], summary: "Vereinbarter Umfang: das ganze Kapitel 3 in Buchreihenfolge." }) }, "pd1"),
		result("pd1", "probe_done", JSON.stringify({ ok: true })),
		call("plan_init", { mermaid: "graph TD\n x[X]", omitted: [{ section: "3.1", reason: "rejected" }] }, "pi1"),
		result("pi1", "plan_init", "Plan review: …", true),
		call("plan_init", { mermaid: "graph TD\n lagrange[L]", omitted: [{ section: "3.4 Raum-Zeit-Symmetrien", reason: "er hat es ausgeschlossen" }] }, "pi2"),
		result("pi2", "plan_init", JSON.stringify({ ok: true, nodeIds: ["lagrange"] })),
		call("begin_node", { nodeId: "lagrange" }, "bn1"),
		result("bn1", "begin_node", JSON.stringify({ ok: true })),
		said("Die Lagrange-Gleichung … Für geschwindigkeitsabhängige Kräfte gibt es eine Variante; die kommt erst in 3.2.5."),
		call("quiz", { type: "check", nodeId: "lagrange", question: "Was ist ∂L/∂ẋ?" }, "q1"),
		result("q1", "quiz", JSON.stringify({ kind: "quiz", correct: false })),
		call("quiz", { type: "check", nodeId: "lagrange", question: "rejected one" }, "q2"),
		result("q2", "quiz", "Check review: …", true),
		call("explain", { type: "check", nodeId: "hamilton", question: "Warum H = T + U?" }, "e1"),
		result("e1", "explain", JSON.stringify({ kind: "explain", text: "weil …" })),
		call("quiz", { type: "check", nodeId: "hamilton", question: "Skipped" }, "q3"),
		result("q3", "quiz", JSON.stringify({ kind: "quiz", deferred: true, opened: true })),
		call("quiz", { type: "check", nodeId: "hamilton", question: "Still open" }, "q4"),
	];
}

// ─── transcript readers ──────────────────────────────────────────────────────

describe("reading the transcript", () => {
	it("planScope: his first message, the scope answers before the handoff, the handoff summary", () => {
		const scope = planScope(lesson());
		assert.equal(scope.request, "Bring mir Kapitel 3 von Arrigoni bei.");
		assert.deepEqual(scope.scopeAnswers, ["Q: Ganzes Kapitel oder nur den Rechenkern?\nA: Ganze Kapitel 3, in Buchreihenfolge"]);
		assert.equal(scope.agreedScope, "Vereinbarter Umfang: das ganze Kapitel 3 in Buchreihenfolge.");
	});
	it("planScope: an object assessment works too; no handoff = no agreed scope", () => {
		const withObject = [user("x"), call("probe_done", { assessment: { summary: "Umfang: 4.1–4.3" } }, "p")];
		assert.equal(planScope(withObject as any).agreedScope, "Umfang: 4.1–4.3");
		assert.equal(planScope([user("y")] as any).agreedScope, undefined);
		const broken = [user("x"), call("probe_done", { assessment: '{"strands": [{"a": "unterminated}], "summary": "Umfang: \\"ganz\\" Kapitel 3"}' }, "p")];
		assert.equal(planScope(broken as any).agreedScope, 'Umfang: "ganz" Kapitel 3');
	});
	it("latestOmissions: from the latest SAVED plan, never a rejected one", () => {
		assert.deepEqual(latestOmissions(lesson()), [{ section: "3.4 Raum-Zeit-Symmetrien", reason: "er hat es ausgeschlossen" }]);
	});
	it("coverageLedger: started nodes and check outcomes; rejected calls never count", () => {
		const ledger = coverageLedger(tree, lesson());
		assert.deepEqual(ledger.map((n) => [n.id, n.begun, n.checks.map((c) => c.outcome)]), [
			["lagrange", true, ["wrong"]],
			["hamilton", true, ["answered", "skipped", "open"]],
			["phase", false, []],
		]);
	});
	it("coverageLedger: an answer with a drawing (more text parts and an image after the JSON) still counts", () => {
		const withDrawing = [
			call("quiz", { type: "check", nodeId: "phase", question: "q" }, "qd"),
			{ id: "r", role: "toolResult", toolCallId: "qd", toolName: "quiz", isError: false, timestamp: 0,
				content: [{ type: "text", text: JSON.stringify({ kind: "quiz", correct: true }) }, { type: "text", text: "Answer images:" }, { type: "image", data: "x", mimeType: "image/png" }] },
			call("explain", { type: "check", nodeId: "phase", question: "e" }, "ed"),
			{ id: "r2", role: "toolResult", toolCallId: "ed", toolName: "explain", isError: false, timestamp: 0,
				content: [{ type: "text", text: JSON.stringify({ kind: "explain", text: "(Answer in the drawing)" }) }, { type: "text", text: "Answer images:" }] },
		];
		assert.deepEqual(coverageLedger(tree, withDrawing as any).find((x) => x.id === "phase")!.checks.map((c) => c.outcome), ["correct", "answered"]);
	});
	it("teachingText: tutor text, node starts and checks after the handoff — not before", () => {
		const t = teachingText(tree, lesson());
		assert.match(t, /\[node started: Lagrange-Gleichung\]/);
		assert.match(t, /TUTOR: Die Lagrange-Gleichung … .*die kommt erst in 3\.2\.5\./);
		assert.match(t, /\[quiz check on Lagrange-Gleichung → wrong\] Was ist ∂L\/∂ẋ\?/);
		assert.doesNotMatch(t, /rejected one/);
		assert.doesNotMatch(t, /Bring mir Kapitel 3/, "his request lies before the handoff");
	});
	it("teachingText: over the cap, the middle is cut", () => {
		const long = [call("probe_done", {}, "p"), ...Array.from({ length: 50 }, (_, i) => said(`Absatz ${i} ${"x".repeat(200)}`))];
		const t = teachingText(tree, long as any, 3000);
		assert.ok(t.length < 3200);
		assert.match(t, /Absatz 0 /);
		assert.match(t, /Absatz 49 /);
		assert.match(t, /characters of the middle of the lesson cut/);
	});
});

describe("the reviewer prompts", () => {
	const subject: PlanSubject = {
		scope: { request: "Kapitel 3", agreedScope: "das ganze Kapitel 3", scopeAnswers: [] },
		nodes: [{ id: "lagrange", title: "Lagrange-Gleichung" }],
		omitted: [{ section: "3.4", reason: "ausgeschlossen" }],
	};
	it("the plan: scope, nodes, omissions; rewrites name the dropped nodes", () => {
		const p = planReviewPrompt(subject);
		assert.match(p, /THE AGREED SCOPE \(the prober's handoff\):\ndas ganze Kapitel 3/);
		assert.match(p, /THE PLAN'S NODES:\n- Lagrange-Gleichung \(lagrange\)/);
		assert.match(p, /OMITTED BY THE TUTOR:\n- 3\.4 — ausgeschlossen/);
		assert.doesNotMatch(p, /REWRITE/);
		const r = planReviewPrompt({ ...subject, removed: [{ id: "x", title: "X", begun: true, answeredChecks: 2 }] });
		assert.match(r, /THIS IS A REWRITE\. NODES IT DROPS:\n- X \(x\) — started, 2 answered check\(s\)/);
	});
	it("the end check: per node what happened, then the teaching", () => {
		const c: CoverageSubject = { scope: subject.scope, nodes: coverageLedger(tree, lesson()), omitted: [], teaching: "TUTOR: hallo" };
		const p = coverageReviewPrompt(c);
		assert.match(p, /- Phasenraum \(phase\) — NEVER STARTED\n {4}- \(no checks\)/);
		assert.match(p, /- quiz \(check\): wrong — Was ist/);
		assert.match(p, /THE TEACHING .*\nTUTOR: hallo$/);
	});
	it("the system prompts: coverage only, the lookup, the doubt rules, the submit tools", () => {
		for (const s of ["COVERAGE", "table of contents", "one by one", "its own method or result", "omitted", "REWRITE", "WHEN IN DOUBT, APPROVE", "submit_verdict"]) assert.ok(PLAN_REVIEW_SYSTEM_PROMPT.includes(s), s);
		for (const s of ["not_taught", "not_checked", "missed_unrepaired", "promised", "WHEN IN DOUBT, LEAVE IT OUT", "submit_gaps"]) assert.ok(COVERAGE_REVIEW_SYSTEM_PROMPT.includes(s), s);
	});
});

// ─── the gate ────────────────────────────────────────────────────────────────

const missing: PlanReviewProblem = { section: "3.2.5 Verallgemeinerte Potentiale", detail: "Teil von Kapitel 3, kein Knoten deckt es ab." };
function gateWith(...answers: Array<PlanReviewProblem[] | Error>) {
	const seen: PlanSubject[] = [];
	const reviewPlan: PlanReviewer = async (s) => {
		seen.push(s);
		const next = answers.shift() ?? [];
		if (next instanceof Error) throw next;
		return next;
	};
	let gaps: CoverageGap[] | Error = [];
	const reviewCoverage: CoverageReviewer = async () => {
		if (gaps instanceof Error) throw gaps;
		return gaps;
	};
	const lines: string[] = [];
	const gate = createPlanReviewGate({ reviewPlan, reviewCoverage, chatId: "c1", log: (l) => lines.push(l) });
	return { gate, seen, lines, setGaps: (g: CoverageGap[] | Error) => { gaps = g; } };
}
const plan: PlanSubject = { scope: { request: "r", scopeAnswers: [] }, nodes: [{ id: "a", title: "A" }], omitted: [] };
const textOf = (r: { content: Array<{ type: string; text?: string }> }) => r.content.map((c) => c.text ?? "").join("");

describe("the turn's gate", () => {
	it("approves: null and one log line", async () => {
		const { gate, lines } = gateWith([]);
		assert.equal(await gate.admit(plan), null);
		assert.match(lines[0]!, /^\[plan-review c1\] plan: approved \(1 nodes, 0 omitted, \d+\.\d s\)$/);
	});
	it("rejects: an isError result naming the missing parts", async () => {
		const { gate, lines } = gateWith([missing]);
		const r = await gate.admit(plan);
		assert.ok(r?.isError);
		assert.equal(textOf(r as never),
			"Plan review: this plan was NOT saved or shown to the learner. Parts of the agreed scope have no node:\n" +
			"- 3.2.5 Verallgemeinerte Potentiale: Teil von Kapitel 3, kein Knoten deckt es ab.\n" +
			"Add a node for each — or, where leaving one out is right for him (he already holds it, he excluded it), list it in `omitted` " +
			"with the reason and name it to him when you present the plan. Then call plan_init again.");
		assert.match(lines[0]!, /plan: rejected #1 — missing 3\.2\.5 Verallgemeinerte Potentiale/);
	});
	it(`after ${MAX_PLAN_REJECTIONS} rejections the next plan goes through unreviewed`, async () => {
		const { gate, seen, lines } = gateWith([missing], [missing], [missing]);
		assert.ok((await gate.admit(plan))?.isError);
		assert.ok((await gate.admit(plan))?.isError);
		assert.equal(await gate.admit(plan), null);
		assert.equal(seen.length, 2);
		assert.match(lines[2]!, /not reviewed \(2 rejections this turn\) — saved/);
	});
	it("a failed review lets the plan through; an abort throws", async () => {
		const { gate, lines } = gateWith(new Error("GPU busy"));
		assert.equal(await gate.admit(plan), null);
		assert.match(lines[0]!, /review failed \(GPU busy\) .* — saved unreviewed/);
		const ac = new AbortController();
		ac.abort();
		const aborted = gateWith(new Error("x"));
		await assert.rejects(aborted.gate.admit(plan, ac.signal), /Operation aborted/);
	});
	it("rewrites are logged as such", async () => {
		const { gate, lines } = gateWith([]);
		await gate.admit({ ...plan, removed: [{ id: "x", title: "X", begun: false, answeredChecks: 0 }] });
		assert.match(lines[0]!, /rewrite dropping 1 node\(s\): approved/);
	});
	it("the end check: complete, gaps, failure", async () => {
		const { gate, setGaps, lines } = gateWith();
		const subject: CoverageSubject = { scope: plan.scope, nodes: [], omitted: [], teaching: "" };
		assert.equal(await gate.coverage(subject), "Coverage check: nothing is missing — everything in the agreed scope was taught and checked. Tell him so.");
		setGaps([{ kind: "promised", section: "3.2.5", detail: "Angekündigt, nie gelehrt." }]);
		const text = await gate.coverage(subject);
		assert.match(text, /^Coverage check — not yet covered:\n- \[promised\] 3\.2\.5: Angekündigt, nie gelehrt\.\nTell him plainly/);
		setGaps(new Error("boom"));
		assert.match(await gate.coverage(subject), /^The coverage check could not run\./);
		assert.match(lines.at(-1)!, /coverage: failed \(boom\)/);
		assert.equal(coverageResultText([]), "Coverage check: nothing is missing — everything in the agreed scope was taught and checked. Tell him so.");
	});
});

// ─── plan_init, begin_node, coverage_review ──────────────────────────────────

function store(messages: any[] = [], initial?: PlanTree) {
	const record: any = { id: "chat1", messages, ...(initial ? { tree: initial } : {}) };
	return { record, chatStore: { getChat: () => record, saveTree: (_id: string, t: PlanTree) => { record.tree = t; } } as any };
}
const MAP = "graph TD\n  lagrange[Lagrange-Gleichung]\n  hamilton[Hamilton-Funktion]\n  lagrange --> hamilton";

describe("plan_init with the review", () => {
	it("the first plan is reviewed; a rejection saves nothing", async () => {
		const { gate, seen } = gateWith([missing]);
		const { record, chatStore } = store(lesson());
		const tools = planTools({ chatId: "chat1", chatStore, planReview: gate });
		const r = await tools.plan_init!.execute("t1", { mermaid: MAP, omitted: [{ section: "3.4", reason: "ausgeschlossen" }] });
		assert.ok(r.isError);
		assert.equal(record.tree, undefined, "nothing saved");
		assert.deepEqual(seen[0]!.nodes, [{ id: "lagrange", title: "Lagrange-Gleichung" }, { id: "hamilton", title: "Hamilton-Funktion" }]);
		assert.deepEqual(seen[0]!.omitted, [{ section: "3.4", reason: "ausgeschlossen" }]);
		assert.equal(seen[0]!.scope.agreedScope, "Vereinbarter Umfang: das ganze Kapitel 3 in Buchreihenfolge.");
		assert.equal(seen[0]!.removed, undefined);
	});
	it("an approved plan is saved as before", async () => {
		const { gate } = gateWith([]);
		const { record, chatStore } = store(lesson());
		const r = await planTools({ chatId: "chat1", chatStore, planReview: gate }).plan_init!.execute("t1", { mermaid: MAP });
		assert.ok(!r.isError);
		assert.deepEqual(record.tree.nodes.map((x: any) => x.id), ["lagrange", "hamilton"]);
		assert.match(textOf(r as never), /"ok":true/);
	});
	it("a rewrite that only adds nodes is not reviewed; one that drops nodes is, with what was done on them", async () => {
		const { gate, seen } = gateWith([], []);
		const { record, chatStore } = store(lesson(), tree);
		const tools = planTools({ chatId: "chat1", chatStore, planReview: gate });
		await tools.plan_init!.execute("t1", { mermaid: "graph TD\n lagrange[L]\n hamilton[H]\n phase[P]\n extra[E]" });
		assert.equal(seen.length, 0, "pure addition: no review");
		assert.equal(record.tree.nodes.length, 4);
		await tools.plan_init!.execute("t2", { mermaid: "graph TD\n lagrange[L]\n phase[P]" });
		assert.equal(seen.length, 1);
		assert.deepEqual(seen[0]!.removed, [
			{ id: "hamilton", title: "H", begun: true, answeredChecks: 1 },
			{ id: "extra", title: "E", begun: false, answeredChecks: 0 },
		]);
	});
	it("an invalid map is not reviewed — the parser's errors come back as before", async () => {
		const { gate, seen } = gateWith([missing]);
		const { chatStore } = store(lesson());
		const r = await planTools({ chatId: "chat1", chatStore, planReview: gate }).plan_init!.execute("t1", { mermaid: "graph TD\n A[x] --> A" });
		assert.equal(seen.length, 0);
		assert.match(textOf(r as never), /"ok":false/);
	});
	it("without the review, plan_init and begin_node behave as before and coverage_review is absent", async () => {
		const { record, chatStore } = store(lesson());
		const tools = planTools({ chatId: "chat1", chatStore });
		assert.equal(tools.coverage_review, undefined);
		await tools.plan_init!.execute("t1", { mermaid: MAP });
		assert.equal(record.tree.nodes.length, 2);
		const r = await tools.begin_node!.execute("t2", { nodeId: "hamilton" });
		assert.equal(textOf(r as never), '{"ok":true}');
	});
});

describe("begin_node's end-check note", () => {
	it("starting the last node nobody had started carries the note — not before, not on a revisit", async () => {
		const { gate } = gateWith();
		const { chatStore, record } = store([call("begin_node", { nodeId: "lagrange" }), call("quiz", { nodeId: "hamilton", type: "check" })], tree);
		const tools = planTools({ chatId: "chat1", chatStore, planReview: gate });
		const last = await tools.begin_node!.execute("t1", { nodeId: "phase" });
		assert.deepEqual(JSON.parse(textOf(last as never)), { ok: true, note: COVERAGE_NUDGE });
		const revisit = await tools.begin_node!.execute("t2", { nodeId: "lagrange" });
		assert.equal(textOf(revisit as never), '{"ok":true}');
		record.messages = [call("begin_node", { nodeId: "lagrange" })];
		const early = await tools.begin_node!.execute("t3", { nodeId: "hamilton" });
		assert.equal(textOf(early as never), '{"ok":true}', "phase is still unstarted");
	});
	it("the German note keeps the JSON valid", async () => {
		const wire = germanText(JSON.stringify({ ok: true, note: COVERAGE_NUDGE }));
		assert.match(JSON.parse(wire).note, /^Das ist der letzte Knoten der Karte/);
	});
});

describe("coverage_review", () => {
	it("hands the gate the scope, the ledger, the omissions and the teaching", async () => {
		let got: CoverageSubject | undefined;
		const gate = createPlanReviewGate({
			reviewPlan: async () => [],
			reviewCoverage: async (s) => { got = s; return [{ kind: "not_checked", section: "Phasenraum", detail: "Nie begonnen." }]; },
			log: () => {},
		});
		const { chatStore } = store(lesson(), tree);
		const r = await planTools({ chatId: "chat1", chatStore, planReview: gate }).coverage_review!.execute("t1", {});
		assert.ok(!r.isError);
		assert.match(textOf(r as never), /- \[not_checked\] Phasenraum: Nie begonnen\./);
		assert.equal(got!.scope.request, "Bring mir Kapitel 3 von Arrigoni bei.");
		assert.deepEqual(got!.omitted, [{ section: "3.4 Raum-Zeit-Symmetrien", reason: "er hat es ausgeschlossen" }]);
		assert.equal(got!.nodes.find((x) => x.id === "phase")!.begun, false);
		assert.match(got!.teaching, /kommt erst in 3\.2\.5/);
	});
	it("no plan yet: an error result", async () => {
		const { gate } = gateWith();
		const { chatStore } = store(lesson());
		const r = await planTools({ chatId: "chat1", chatStore, planReview: gate }).coverage_review!.execute("t1", {});
		assert.ok(r.isError);
		assert.equal(textOf(r as never), "There is no plan map yet — nothing to check.");
	});
});

// ─── switch, role, German ────────────────────────────────────────────────────

describe("settings and texts", () => {
	it("the switch defaults to on and round-trips", () => {
		assert.equal(planReviewEnabled(resolveSettings(null)), true);
		assert.equal(planReviewEnabled(resolveSettings(sanitizeUserSettings({ agent: { planReview: { enabled: false } } }))), false);
		assert.deepEqual(sanitizeUserSettings({ agent: { planReview: { enabled: "x" } } })?.agent?.planReview, undefined);
		assert.deepEqual(composePlanReview(undefined, false), { planReview: { enabled: false } });
		const body = parseAgentSettingsBody({ planReview: { enabled: false } });
		assert.ok(body.ok && body.settings.planReview?.enabled === false);
		assert.equal(parseAgentSettingsBody({ planReview: { enabled: 1 } }).ok, false);
	});
	it("the role: planReviewer, strong slot, listed for the per-role override", () => {
		assert.equal(ROLE_SLOT.planReviewer, "strong");
		assert.ok((BACKGROUND_MODEL_ROLES as readonly string[]).includes("planReviewer"));
	});
	it("German wire texts: the rejection frame and the end-check results", () => {
		const r = germanText(textOf(gateWithText([missing])));
		assert.match(r, /^Plan-Review: Dieser Plan wurde NICHT gespeichert/);
		assert.match(r, /- 3\.2\.5 Verallgemeinerte Potentiale: Teil von Kapitel 3/);
		assert.match(r, /Rufe dann plan_init erneut auf\.$/);
		assert.match(germanText(coverageResultText([])), /^Abdeckungsprüfung: Es fehlt nichts/);
		const gaps = germanText(coverageResultText([{ kind: "promised", section: "3.2.5", detail: "d" }]));
		assert.match(gaps, /^Abdeckungsprüfung — noch nicht abgedeckt:\n- \[promised\] 3\.2\.5: d\nSag ihm klar/);
	});
});

function gateWithText(problems: PlanReviewProblem[]) {
	const text = "Plan review: this plan was NOT saved or shown to the learner. Parts of the agreed scope have no node:\n" +
		problems.map((p) => `- ${p.section}: ${p.detail}`).join("\n") + "\n" +
		"Add a node for each — or, where leaving one out is right for him (he already holds it, he excluded it), list it in `omitted` " +
		"with the reason and name it to him when you present the plan. Then call plan_init again.";
	return { content: [{ type: "text", text }] };
}
