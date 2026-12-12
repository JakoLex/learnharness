/**
 * THE PLAN REVIEW (fork, owner 2026-12-12 — "verbessere vor allem den Lehrer.
 * Vielleicht mit einem Reviewer, der schaut, ob wohl alles beigebracht worden
 * ist"): the Kapitel-3 session had "das ganze Kapitel 3 in Buchreihenfolge"
 * as its agreed scope, and the plan still left out 3.2.5 and 3.2.6 without a
 * word — the planning prompt's minimal tree pruned them, and a "that comes in
 * 3.2.5" was never kept.
 *
 * Two reviews on the role planReviewer (strong slot), both with the
 * project's bookshelf (search + read) so the reviewer looks up the material's
 * table of contents itself:
 *
 * - THE PLAN: inside plan_init's execute, before the map is saved, for the
 *   first plan and for a rewrite that drops nodes. Only coverage is judged:
 *   every part of the agreed scope has a node or is listed in `omitted` with a
 *   reason. A finding rejects the call (an error result: nothing is saved or
 *   shown) and the teacher adds the nodes or omits them openly. After
 *   MAX_PLAN_REJECTIONS rejections in one turn the next plan goes through
 *   unreviewed; a failed review lets the plan through.
 * - THE END CHECK: the coverage_review tool, which the teacher calls only after
 *   the learner said yes to it (the teacher asks once the last node is done).
 *   It compares the agreed scope with what the session actually taught and
 *   checked, node by node, and reports the gaps for the teacher to offer.
 */
import { Type, type Static } from "typebox";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { PiEngine } from "./models.ts";
import { runSubagent } from "./subagents/pi-run.ts";
import { healEncodedArguments } from "../core/argument-heal.ts";
import { invalidInputResult, toToolResult } from "./tool-execute.ts";
import type { PlanTree } from "../core/contracts.ts";
import type { LhMessage } from "../core/native-messages.ts";

// ─── what is reviewed ────────────────────────────────────────────────────────

/** A part of the material the teacher deliberately left off the map. */
export interface PlanOmission {
	section: string;
	reason: string;
}

/** What the learner and the tutor agreed the lesson covers. */
export interface PlanScope {
	/** The learner's first message. */
	request: string;
	/** The prober's handoff summary (it states the agreed scope). */
	agreedScope?: string;
	/** The scope questions asked before the probe, with his answers. */
	scopeAnswers: string[];
}

export interface PlanSubject {
	scope: PlanScope;
	nodes: ReadonlyArray<{ id: string; title: string }>;
	omitted: readonly PlanOmission[];
	/** Rewrites only: the nodes this rewrite drops, and what was done on them. */
	removed?: ReadonlyArray<{ id: string; title: string; begun: boolean; answeredChecks: number }>;
}

export interface LedgerCheck {
	tool: string;
	type?: string;
	/** correct | wrong | answered (free text, graded in prose) | skipped | open */
	outcome: "correct" | "wrong" | "answered" | "skipped" | "open";
	question: string;
}

export interface LedgerNode {
	id: string;
	title: string;
	begun: boolean;
	checks: LedgerCheck[];
}

export interface CoverageSubject {
	scope: PlanScope;
	nodes: readonly LedgerNode[];
	omitted: readonly PlanOmission[];
	/** The tutor's visible teaching text in order (no thinking, no tool output). */
	teaching: string;
}

export interface PlanReviewProblem {
	section: string;
	detail: string;
}

export const COVERAGE_GAP_KINDS = ["not_taught", "not_checked", "missed_unrepaired", "promised"] as const;
export type CoverageGapKind = (typeof COVERAGE_GAP_KINDS)[number];
export interface CoverageGap {
	kind: CoverageGapKind;
	section: string;
	detail: string;
}

/** Reviews one plan: [] = approved. Throws when the review itself failed. */
export type PlanReviewer = (subject: PlanSubject, signal?: AbortSignal) => Promise<PlanReviewProblem[]>;
/** Checks a finished lesson: [] = complete. Throws when the check itself failed. */
export type CoverageReviewer = (subject: CoverageSubject, signal?: AbortSignal) => Promise<CoverageGap[]>;

// ─── reading the transcript ──────────────────────────────────────────────────

type Block = { type?: string; text?: string; name?: string; id?: string; arguments?: unknown };
type Msg = { role?: string; content?: unknown; toolCallId?: string; toolName?: string; isError?: boolean };

function blocks(m: Msg): Block[] {
	return Array.isArray(m.content) ? (m.content as Block[]) : [];
}

function textOf(m: Msg): string {
	if (typeof m.content === "string") return m.content;
	return blocks(m).filter((b) => b.type === "text" && typeof b.text === "string").map((b) => b.text!).join("\n");
}

/** A tool result's own payload: its FIRST text part. Answers with a drawing
 *  carry more parts after it ("Answer images:" and the images), so joining
 *  them would break the JSON. */
function firstText(m: Msg): string {
	if (typeof m.content === "string") return m.content;
	return blocks(m).find((b) => b.type === "text" && typeof b.text === "string")?.text ?? "";
}

function toolCalls(messages: readonly LhMessage[], name?: string): Array<{ call: Block; index: number }> {
	const out: Array<{ call: Block; index: number }> = [];
	(messages as readonly Msg[]).forEach((m, index) => {
		if (m.role !== "assistant") return;
		for (const b of blocks(m)) if (b.type === "toolCall" && (!name || b.name === name)) out.push({ call: b, index });
	});
	return out;
}

function resultsById(messages: readonly LhMessage[]): Map<string, Msg> {
	const out = new Map<string, Msg>();
	for (const m of messages as readonly Msg[]) if (m.role === "toolResult" && typeof m.toolCallId === "string") out.set(m.toolCallId, m);
	return out;
}

function parseJson(text: string): Record<string, unknown> | null {
	try {
		const v = JSON.parse(text) as unknown;
		return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
	} catch {
		return null;
	}
}

function clip(text: string, max: number): string {
	const t = text.replace(/\s+\n/g, "\n").trim();
	return t.length <= max ? t : `${t.slice(0, max)} […]`;
}

/** The agreed scope as the transcript records it: his first message, the
 *  scope questions before the probe (with his answers) and the prober's
 *  handoff summary. */
export function planScope(messages: readonly LhMessage[]): PlanScope {
	const msgs = messages as readonly Msg[];
	const first = msgs.find((m) => m.role === "user");
	const results = resultsById(messages);
	const handoffs = toolCalls(messages, "probe_done");
	const handoff = [...handoffs].reverse().find(({ call }) => {
		const r = call.id ? results.get(call.id) : undefined;
		return !r?.isError;
	});
	const until = handoff?.index ?? msgs.length;
	const scopeAnswers: string[] = [];
	for (const { call, index } of toolCalls(messages, "ask_user_question")) {
		if (index > until || scopeAnswers.length >= 8) continue;
		const r = call.id ? results.get(call.id) : undefined;
		if (!r || r.isError) continue;
		const answer = parseJson(firstText(r));
		const picked = Array.isArray(answer?.answers)
			? (answer!.answers as Array<{ label?: unknown }>).map((a) => (typeof a.label === "string" ? a.label : "")).filter(Boolean).join("; ")
			: "";
		const free = typeof answer?.text === "string" ? answer.text : "";
		const question = typeof (call.arguments as { question?: unknown } | undefined)?.question === "string"
			? (call.arguments as { question: string }).question : "";
		const said = [picked, free].filter(Boolean).join(" — ");
		if (question && said) scopeAnswers.push(`Q: ${clip(question, 1200)}\nA: ${clip(said, 600)}`);
	}
	let agreedScope: string | undefined;
	if (handoff) {
		const raw = (handoff.call.arguments as { assessment?: unknown } | undefined)?.assessment;
		const assessment = typeof raw === "string" ? parseJson(raw) : (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null);
		// A string assessment that is not valid JSON (seen in the Kapitel-3
		// session) still carries its summary: read it out of the text.
		const loose = typeof raw === "string" && !assessment ? /"summary"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(raw)?.[1]?.replace(/\\"/g, '"') : undefined;
		const summary = assessment?.summary ?? loose;
		agreedScope = typeof summary === "string" && summary.trim() ? clip(summary, 3000) : undefined;
	}
	return {
		request: clip(first ? textOf(first) : "", 3000),
		...(agreedScope ? { agreedScope } : {}),
		scopeAnswers,
	};
}

/** The omissions of the latest SAVED plan (plan_init calls that were not
 *  rejected). */
export function latestOmissions(messages: readonly LhMessage[]): PlanOmission[] {
	const results = resultsById(messages);
	for (const { call } of toolCalls(messages, "plan_init").reverse()) {
		const r = call.id ? results.get(call.id) : undefined;
		if (!r || r.isError) continue;
		if (parseJson(firstText(r))?.ok === false) continue;
		return omissionsOf(call.arguments);
	}
	return [];
}

export function omissionsOf(args: unknown): PlanOmission[] {
	const raw = (args as { omitted?: unknown } | undefined)?.omitted;
	if (!Array.isArray(raw)) return [];
	return raw
		.map((o) => ({ section: String((o as { section?: unknown })?.section ?? "").trim(), reason: String((o as { reason?: unknown })?.reason ?? "").trim() }))
		.filter((o) => o.section);
}

function checkOutcome(result: Msg | undefined): LedgerCheck["outcome"] | null {
	if (!result) return "open";
	if (result.isError) return null; // rejected / invalid: never posed
	const body = parseJson(firstText(result));
	if (!body) return "open"; // the synthetic "question posed" placeholder
	if (body.deferred === true || body.skipped === true) return "skipped";
	if (body.correct === true) return "correct";
	if (body.correct === false) return "wrong";
	return "answered";
}

/** Per plan node: was it started (begin_node), and which checks did it get
 *  with which outcome. Reads the whole record (compaction keeps the disk
 *  history), so early nodes count too. */
export function coverageLedger(tree: PlanTree, messages: readonly LhMessage[]): LedgerNode[] {
	const results = resultsById(messages);
	const nodes = new Map<string, LedgerNode>(tree.nodes.map((n) => [n.id, { id: n.id, title: n.title, begun: false, checks: [] }]));
	for (const { call } of toolCalls(messages)) {
		const args = (call.arguments ?? {}) as { nodeId?: unknown; type?: unknown; question?: unknown };
		const node = typeof args.nodeId === "string" ? nodes.get(args.nodeId) : undefined;
		if (!node) continue;
		if (call.name === "begin_node") {
			node.begun = true;
			continue;
		}
		if (call.name !== "quiz" && call.name !== "explain") continue;
		node.begun = true;
		const outcome = checkOutcome(call.id ? results.get(call.id) : undefined);
		if (outcome === null) continue;
		node.checks.push({
			tool: call.name,
			...(typeof args.type === "string" ? { type: args.type } : {}),
			outcome,
			question: clip(typeof args.question === "string" ? args.question : "", 300),
		});
	}
	return [...nodes.values()];
}

/** How many answered checks a node holds (correct, wrong or answered). */
export function answeredChecks(node: LedgerNode): number {
	return node.checks.filter((c) => c.outcome === "correct" || c.outcome === "wrong" || c.outcome === "answered").length;
}

/** The tutor's visible teaching after the handoff, in order: his text, the
 *  node starts, the checks with their outcomes. Thinking and tool output stay
 *  out. Over `max` characters the middle is cut (the start holds the plan and
 *  early promises, the end the latest state). */
export function teachingText(tree: PlanTree, messages: readonly LhMessage[], max = 160_000): string {
	const msgs = messages as readonly Msg[];
	const results = resultsById(messages);
	const titles = new Map(tree.nodes.map((n) => [n.id, n.title]));
	const handoff = toolCalls(messages, "probe_done").map((c) => c.index).at(-1) ?? -1;
	const lines: string[] = [];
	msgs.forEach((m, index) => {
		if (index <= handoff) return;
		if (m.role === "user") {
			const t = textOf(m).trim();
			if (t) lines.push(`LEARNER: ${clip(t, 1500)}`);
			return;
		}
		if (m.role !== "assistant") return;
		for (const b of blocks(m)) {
			if (b.type === "text" && b.text?.trim()) lines.push(`TUTOR: ${b.text.trim()}`);
			if (b.type !== "toolCall") continue;
			const args = (b.arguments ?? {}) as { nodeId?: unknown; question?: unknown; type?: unknown };
			const title = typeof args.nodeId === "string" ? titles.get(args.nodeId) ?? args.nodeId : "";
			if (b.name === "begin_node") lines.push(`[node started: ${title}]`);
			else if (b.name === "quiz" || b.name === "explain") {
				const outcome = checkOutcome(b.id ? results.get(b.id) : undefined);
				if (outcome !== null) lines.push(`[${b.name} ${typeof args.type === "string" ? args.type : ""} on ${title} → ${outcome}] ${clip(typeof args.question === "string" ? args.question : "", 400)}`);
			}
		}
	});
	const text = lines.join("\n\n");
	if (text.length <= max) return text;
	const head = Math.floor(max * 0.35);
	return `${text.slice(0, head)}\n\n[… ${text.length - max} characters of the middle of the lesson cut …]\n\n${text.slice(text.length - (max - head))}`;
}

// ─── the reviewer prompts ───────────────────────────────────────────────────

const LOOKUP = `When the scope names material on the bookshelf (a book, its chapters or sections), look up its table of contents
with search_books / read_book_page and work from the real numbered sections inside the scope — down to the numbered
subsections. When nothing on the shelf matches, work from the scope as stated and your knowledge of the subject.`;

export const PLAN_REVIEW_SYSTEM_PROMPT = `You review a tutor's lesson plan (a map of nodes) before the learner sees it. Check exactly one thing:

COVERAGE — every part of the material the learner and the tutor agreed to cover has a node in the plan, or is listed
in "omitted" with a reason.

${LOOKUP}

- Go through the in-scope sections one by one and, for each, find the node that teaches its main content. A node may
  cover several sections, and its title need not match the book's wording: judge by content. A section whose main
  content is its own method or result (not just a remark inside another section) needs a node that teaches it; a
  broader node counts only when its content clearly includes that method or result.
- A part listed in "omitted" counts as covered, whatever its reason — the learner sees that list and decides.
- For a REWRITE you also get the nodes it drops: each dropped node's content must still be covered by another node,
  be listed in "omitted", or have been taught already (started, with answered checks).
- When the agreed scope is open-ended (a goal or a question, no fixed material), approve.

Do not judge order, granularity, node count, depth or teaching choices. WHEN IN DOUBT, APPROVE: a wrong rejection
costs the learner time.

Complete the task by CALLING submit_verdict: { "ok": true } when every part is covered, otherwise { "ok": false,
"missing": [{ "section": <the part, e.g. "3.2.5 Verallgemeinerte Potentiale">, "detail": <one sentence: why it is in
the agreed scope and that no node covers it> }] }.`;

export const COVERAGE_REVIEW_SYSTEM_PROMPT = `A lesson has reached the end of its plan. Check whether everything the learner and the tutor agreed to cover was
actually taught and checked. You get the agreed scope, the plan with what happened on each node (started? which
checks, with which outcome), the parts the tutor deliberately left out ("omitted", with reasons — the learner saw
those), and the tutor's visible teaching text in order.

${LOOKUP}

Report a gap for:
- not_taught: a part of the agreed scope that no node covered and the teaching never dealt with (not in "omitted");
- not_checked: a plan node that was never started, or that has no answered check;
- missed_unrepaired: a check he got wrong where the teaching never came back to it (no repair, no later right answer
  on that node);
- promised: something the tutor announced for later ("that comes in 3.2.5", "we will see this later") and never did.

Do not judge teaching quality, depth or style. Report only what the record shows; WHEN IN DOUBT, LEAVE IT OUT.

Complete the task by CALLING submit_gaps: { "gaps": [] } when nothing is missing, otherwise { "gaps": [{ "kind":
"not_taught" | "not_checked" | "missed_unrepaired" | "promised", "section": <the part or node>, "detail": <one sentence>
}] }.`;

function scopeText(scope: PlanScope): string {
	return (
		`THE LEARNER'S REQUEST:\n${scope.request || "(none recorded)"}\n\n` +
		(scope.scopeAnswers.length ? `SCOPE QUESTIONS AND HIS ANSWERS:\n${scope.scopeAnswers.join("\n\n")}\n\n` : "") +
		(scope.agreedScope ? `THE AGREED SCOPE (the prober's handoff):\n${scope.agreedScope}\n\n` : "")
	);
}

function omittedText(omitted: readonly PlanOmission[]): string {
	return `OMITTED BY THE TUTOR:\n${omitted.length ? omitted.map((o) => `- ${o.section} — ${o.reason || "(no reason given)"}`).join("\n") : "(nothing)"}\n\n`;
}

export function planReviewPrompt(subject: PlanSubject): string {
	const nodes = subject.nodes.map((n) => `- ${n.title} (${n.id})`).join("\n");
	const removed = subject.removed?.length
		? `THIS IS A REWRITE. NODES IT DROPS:\n${subject.removed.map((n) => `- ${n.title} (${n.id}) — ${n.begun ? `started, ${n.answeredChecks} answered check(s)` : "never started"}`).join("\n")}\n\n`
		: "";
	return (scopeText(subject.scope) + `THE PLAN'S NODES:\n${nodes}\n\n` + omittedText(subject.omitted) + removed).trim();
}

export function coverageReviewPrompt(subject: CoverageSubject): string {
	const nodes = subject.nodes.map((n) => {
		const checks = n.checks.length
			? n.checks.map((c) => `    - ${c.tool}${c.type ? ` (${c.type})` : ""}: ${c.outcome} — ${c.question}`).join("\n")
			: "    - (no checks)";
		return `- ${n.title} (${n.id}) — ${n.begun ? "started" : "NEVER STARTED"}\n${checks}`;
	}).join("\n");
	return (
		scopeText(subject.scope) +
		`THE PLAN, NODE BY NODE:\n${nodes}\n\n` +
		omittedText(subject.omitted) +
		`THE TEACHING (tutor's visible text, the node starts and the checks, in order):\n${subject.teaching || "(empty)"}`
	).trim();
}

// ─── the reviewer calls ──────────────────────────────────────────────────────

const planVerdictSchema = Type.Object({
	ok: Type.Boolean({ description: "true = every part of the agreed scope is covered; false = parts are missing (listed below)" }),
	missing: Type.Optional(
		Type.Array(
			Type.Object({
				section: Type.String({ description: "The part of the material, e.g. its section number and title." }),
				detail: Type.String({ description: "One sentence." }),
			}),
		),
	),
});
type PlanVerdict = Static<typeof planVerdictSchema>;

const gapsSchema = Type.Object({
	gaps: Type.Array(
		Type.Object({
			kind: Type.Union([Type.Literal("not_taught"), Type.Literal("not_checked"), Type.Literal("missed_unrepaired"), Type.Literal("promised")]),
			section: Type.String({ description: "The part of the material or the plan node." }),
			detail: Type.String({ description: "One sentence." }),
		}),
		{ description: "Empty when nothing is missing." },
	),
});
type GapsInput = Static<typeof gapsSchema>;

export interface ReviewerOptions {
	engine: () => PiEngine | undefined;
	/** The project's bookshelf tools (search_books, read_book_page) — absent
	 *  when the project has no ready book or the books switch is off. */
	books?: () => AgentTool<any>[];
	chatId?: string;
}

/** The production plan reviewer: one agent run with the shelf readers and a
 *  submit tool. Foreground work (the learner waits), so it bypasses the
 *  worker-request admission like the check review. */
export function createModelPlanReviewer(opts: ReviewerOptions): PlanReviewer {
	return async (subject, signal) => {
		const engine = opts.engine();
		if (!engine) throw new Error("no model configured for the planReviewer role");
		let submitted: PlanVerdict | undefined;
		const submit: AgentTool<typeof planVerdictSchema> = {
			name: "submit_verdict",
			label: "submit_verdict",
			description: "Submit your review of the plan's coverage. Call exactly once, at the end.",
			parameters: planVerdictSchema,
			prepareArguments: (args) => healEncodedArguments(args, planVerdictSchema) as never,
			execute: async (_id, input) => {
				if (!input.ok && !(input.missing?.length)) {
					return invalidInputResult("submit_verdict", ['"ok": false needs at least one entry in "missing"']);
				}
				submitted = input;
				return toToolResult({ received: true });
			},
		};
		await runSubagent([...(opts.books?.() ?? []), submit], {
			role: "planReviewer",
			engine,
			systemPrompt: PLAN_REVIEW_SYSTEM_PROMPT,
			prompt: planReviewPrompt(subject),
			maxTurns: 12,
			abortSignal: signal,
			chatId: opts.chatId,
			bypassWorkerRequestAdmission: true,
			shouldStop: (_m, results) => results.some((r) => r.toolName === "submit_verdict" && !r.isError),
		});
		if (!submitted) throw new Error("the reviewer never submitted a verdict");
		return submitted.ok ? [] : (submitted.missing ?? []).map((p) => ({ section: p.section.trim(), detail: p.detail.replace(/\s+/g, " ").trim() }));
	};
}

/** The production end check: the same run shape with its own submit tool. */
export function createModelCoverageReviewer(opts: ReviewerOptions): CoverageReviewer {
	return async (subject, signal) => {
		const engine = opts.engine();
		if (!engine) throw new Error("no model configured for the planReviewer role");
		let submitted: GapsInput | undefined;
		const submit: AgentTool<typeof gapsSchema> = {
			name: "submit_gaps",
			label: "submit_gaps",
			description: "Submit the gaps you found (an empty list when nothing is missing). Call exactly once, at the end.",
			parameters: gapsSchema,
			prepareArguments: (args) => healEncodedArguments(args, gapsSchema) as never,
			execute: async (_id, input) => {
				submitted = input;
				return toToolResult({ received: true });
			},
		};
		await runSubagent([...(opts.books?.() ?? []), submit], {
			role: "planReviewer",
			engine,
			systemPrompt: COVERAGE_REVIEW_SYSTEM_PROMPT,
			prompt: coverageReviewPrompt(subject),
			maxTurns: 12,
			abortSignal: signal,
			chatId: opts.chatId,
			bypassWorkerRequestAdmission: true,
			shouldStop: (_m, results) => results.some((r) => r.toolName === "submit_gaps" && !r.isError),
		});
		if (!submitted) throw new Error("the reviewer never submitted its gaps");
		return submitted.gaps.map((g) => ({ kind: g.kind, section: g.section.trim(), detail: g.detail.replace(/\s+/g, " ").trim() }));
	};
}

// ─── the turn's gate and the texts the teacher reads ─────────────────────────

/** Rejections per turn after which the next plan goes through unreviewed. */
export const MAX_PLAN_REJECTIONS = 2;

export const PLAN_REJECTED_HEAD = "Plan review: this plan was NOT saved or shown to the learner. Parts of the agreed scope have no node:";
export const PLAN_REJECTED_TAIL =
	"Add a node for each — or, where leaving one out is right for him (he already holds it, he excluded it), list it in `omitted` " +
	"with the reason and name it to him when you present the plan. Then call plan_init again.";

export function planRejectedResult(problems: readonly PlanReviewProblem[]): AgentToolResult<{ review: PlanReviewProblem[] }> {
	return {
		content: [{ type: "text", text: `${PLAN_REJECTED_HEAD}\n${problems.map((p) => `- ${p.section}: ${p.detail}`).join("\n")}\n${PLAN_REJECTED_TAIL}` }],
		isError: true,
		details: { review: [...problems] },
	};
}

/** begin_node's note when it starts the last node nobody had started yet. */
export const COVERAGE_NUDGE =
	"This is the last node on the map you had not started yet. Once it is taught and checked, ask him with ask_user_question " +
	"whether you should check that everything in the agreed scope was covered; call coverage_review only if he says yes.";

export const COVERAGE_FAILED = "The coverage check could not run. Tell him, and offer to go through the agreed scope with him yourself.";
export const COVERAGE_COMPLETE = "Coverage check: nothing is missing — everything in the agreed scope was taught and checked. Tell him so.";
export const COVERAGE_GAPS_HEAD = "Coverage check — not yet covered:";
export const COVERAGE_GAPS_TAIL =
	"Tell him plainly what is missing and ask him with ask_user_question whether to go on with it. If he says yes, add the " +
	"missing parts to the map (plan_init) and teach them like any node.";

export function coverageResultText(gaps: readonly CoverageGap[]): string {
	if (gaps.length === 0) return COVERAGE_COMPLETE;
	return `${COVERAGE_GAPS_HEAD}\n${gaps.map((g) => `- [${g.kind}] ${g.section}: ${g.detail}`).join("\n")}\n${COVERAGE_GAPS_TAIL}`;
}

/** One turn's plan-review state, plus the end check (the agent and its tools
 *  are built per turn, so the rejection count never leaks across turns). */
export interface PlanReviewGate {
	/** null = the plan may be saved; else the rejection result. Throws
	 *  "Operation aborted" when the turn was aborted during the review. */
	admit(subject: PlanSubject, signal?: AbortSignal): Promise<AgentToolResult<unknown> | null>;
	/** The end check's text for the teacher (never throws except on abort). */
	coverage(subject: CoverageSubject, signal?: AbortSignal): Promise<string>;
}

export function createPlanReviewGate(opts: {
	reviewPlan: PlanReviewer;
	reviewCoverage: CoverageReviewer;
	chatId?: string;
	log?: (line: string) => void;
	now?: () => number;
}): PlanReviewGate {
	const log = opts.log ?? ((l: string) => console.info(l));
	const now = opts.now ?? (() => Date.now());
	const tag = `[plan-review ${opts.chatId ?? "-"}]`;
	let rejections = 0;
	return {
		async admit(subject, signal) {
			const what = subject.removed?.length ? `rewrite dropping ${subject.removed.length} node(s)` : "plan";
			if (rejections >= MAX_PLAN_REJECTIONS) {
				log(`${tag} ${what}: not reviewed (${rejections} rejections this turn) — saved`);
				rejections = 0;
				return null;
			}
			const started = now();
			const secs = () => `${((now() - started) / 1000).toFixed(1)} s`;
			let problems: PlanReviewProblem[];
			try {
				problems = await opts.reviewPlan(subject, signal);
			} catch (err) {
				if (signal?.aborted) throw new Error("Operation aborted");
				log(`${tag} ${what}: review failed (${err instanceof Error ? err.message : String(err)}) after ${secs()} — saved unreviewed`);
				return null;
			}
			if (signal?.aborted) throw new Error("Operation aborted");
			if (problems.length === 0) {
				log(`${tag} ${what}: approved (${subject.nodes.length} nodes, ${subject.omitted.length} omitted, ${secs()})`);
				rejections = 0;
				return null;
			}
			rejections++;
			log(`${tag} ${what}: rejected #${rejections} — missing ${problems.map((p) => p.section).join("; ")} (${secs()})`);
			return planRejectedResult(problems);
		},
		async coverage(subject, signal) {
			const started = now();
			const secs = () => `${((now() - started) / 1000).toFixed(1)} s`;
			try {
				const gaps = await opts.reviewCoverage(subject, signal);
				if (signal?.aborted) throw new Error("Operation aborted");
				log(`${tag} coverage: ${gaps.length ? `${gaps.length} gap(s) [${gaps.map((g) => g.kind).join(", ")}]` : "complete"} (${secs()})`);
				return coverageResultText(gaps);
			} catch (err) {
				if (signal?.aborted) throw new Error("Operation aborted");
				log(`${tag} coverage: failed (${err instanceof Error ? err.message : String(err)}) after ${secs()}`);
				return COVERAGE_FAILED;
			}
		},
	};
}
