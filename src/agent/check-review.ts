/**
 * THE CHECK REVIEW (fork, owner 2026-12-09 — "dass ein Reviewer über einen
 * Check drüberschaut, bevor der abgeschickt wird"): a second model call
 * reviews every graded question — quiz, explain, probe, recall, the
 * practice problem — before the learner sees it.
 *
 * The seam: a question mounts in the dock only at its clean
 * tool_execution_end (core/view.ts toolPartOf), so the review runs inside
 * the tool's execute, after the authoring validation. A rejection is an
 * isError tool result, exactly like invalid input: the learner sees the
 * quiet "Retrying…" line and never the reason (it would give the answer
 * away); the tutor reads the reasons and poses a corrected question.
 *
 * Owner decisions (2026-12-09):
 * - checks: solution correct, unambiguous, gives nothing away (not "solvable
 *   from what was taught");
 * - the reviewer sees the question only (plus the plan node's title);
 * - after MAX_REVIEW_REJECTIONS rejections in one turn the next attempt
 *   goes out unreviewed; a failed review lets the question out unreviewed
 *   (no submit-agent retry — the learner waits);
 * - role checkReviewer (strong slot), thinking set per account in
 *   settings.json; switch agent.checkReview.enabled, absent = on.
 */
import { Type, type Static } from "typebox";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { PiEngine } from "./models.ts";
import { runSubagent } from "./subagents/pi-run.ts";
import { healEncodedArguments } from "../core/argument-heal.ts";
import { invalidInputResult, toToolResult } from "./tool-execute.ts";

// ─── what is reviewed ────────────────────────────────────────────────────────

/** One graded question as the reviewer sees it. */
export type CheckSubject =
	| {
			tool: "quiz" | "probe";
			question: string;
			details?: string;
			options: ReadonlyArray<{ label: string; value?: string }>;
			multiSelect?: boolean;
			explanation: string;
			correctAnswer: string | readonly string[];
			/** Teach only: predict | check. */
			type?: string;
			/** Teach only: the plan node's title. */
			node?: string;
	  }
	| {
			tool: "explain" | "recall";
			question: string;
			details?: string;
			correctAnswer: string;
			type?: string;
			node?: string;
	  }
	| { tool: "problem"; statement: string; mode: string; modelSolution: string };

export const CHECK_REVIEW_KINDS = ["solution", "ambiguous", "giveaway"] as const;
export type CheckReviewKind = (typeof CHECK_REVIEW_KINDS)[number];
export interface CheckReviewProblem {
	kind: CheckReviewKind;
	detail: string;
}

/** Reviews one question: [] = approved. Throws when the review itself
 *  failed (no model, provider error, never submitted). */
export type CheckReviewer = (subject: CheckSubject, signal?: AbortSignal) => Promise<CheckReviewProblem[]>;

// ─── the reviewer prompt (the owner-approved draft of 2026-12-09, spelled out) ─

export const CHECK_REVIEW_SYSTEM_PROMPT = `You review ONE graded question before the learner sees it. A tutor wrote it, together with the answer it
committed to. Check exactly three things:

1. SOLUTION: the committed answer and the explanation are factually and computationally correct. Recompute every
   calculation yourself; do not trust the tutor's arithmetic.
2. UNAMBIGUOUS: the question has one defensible reading. In multiple choice the marked option(s) are right and no
   other option is also right. A practice problem gives everything needed to solve it.
3. NO GIVEAWAY: the question and the options do not reveal the answer — e.g. the answer stated in the question or
   its details, or one option conspicuously longer, more precise or more hedged than the others.

Do not judge style, difficulty, wording or teaching choices. Notation or conventions you do not know are not errors.
WHEN IN DOUBT, APPROVE: a wrong rejection costs the learner time.

Complete the task by CALLING submit_verdict: { "ok": true } when there is no problem, otherwise { "ok": false,
"problems": [{ "kind": "solution" | "ambiguous" | "giveaway", "detail": <one or two concrete sentences: which
option, which step, what is wrong and what is right> }] }.`;

function line(label: string, value: string | undefined): string {
	return value && value.trim() ? `${label}:\n${value.trim()}\n\n` : "";
}

/** The review prompt: the question exactly as authored, labeled. */
export function checkReviewPrompt(subject: CheckSubject): string {
	if (subject.tool === "problem") {
		return (
			`A PRACTICE PROBLEM (demand mode: ${subject.mode}). The learner sees the statement; the model solution stays hidden until the end.\n\n` +
			line("Problem statement", subject.statement) +
			line("Committed model solution", subject.modelSolution)
		).trim();
	}
	const role = subject.tool === "probe" || subject.tool === "recall"
		? "an assessment question (posed before teaching, to find what the learner already knows)"
		: subject.type === "predict"
			? "a prediction question (posed BEFORE the step is taught: the learner predicts)"
			: "a check question (posed after the step was taught)";
	const head = `A ${subject.tool === "quiz" || subject.tool === "probe" ? "MULTIPLE-CHOICE" : "FREE-TEXT"} question — ${role}.` +
		(subject.node ? ` Plan node: ${subject.node}.` : "") + "\n\n";
	if (subject.tool === "explain" || subject.tool === "recall") {
		return (
			head +
			line("Question", subject.question) +
			line("Details shown under the question", subject.details) +
			"The learner answers in his own words; he sees the committed answer after submitting.\n\n" +
			line("Committed correct answer", subject.correctAnswer)
		).trim();
	}
	// The discriminant is a literal UNION per member, which `===` does not
	// narrow — what is left here is the multiple-choice member.
	const choice = subject as Extract<CheckSubject, { tool: "quiz" | "probe" }>;
	const options = choice.options.map((o) => `- ${o.value ?? o.label}: ${o.label}`).join("\n");
	const correct = Array.isArray(choice.correctAnswer) ? choice.correctAnswer.join(", ") : String(choice.correctAnswer);
	return (
		head +
		line("Question", choice.question) +
		line("Details shown under the question", choice.details) +
		`Options (value: label)${choice.multiSelect ? " — MULTI-SELECT, the learner must pick exactly the correct set" : ""}:\n${options}\n\n` +
		line("Committed correct answer (value)", correct) +
		line("Explanation shown after answering", choice.explanation)
	).trim();
}

// ─── the reviewer call ───────────────────────────────────────────────────────

const reviewSchema = Type.Object({
	ok: Type.Boolean({ description: "true = no problem found; false = at least one problem below" }),
	problems: Type.Optional(
		Type.Array(
			Type.Object({
				kind: Type.Union([Type.Literal("solution"), Type.Literal("ambiguous"), Type.Literal("giveaway")]),
				detail: Type.String({ description: "One or two concrete sentences." }),
			}),
		),
	),
});
type ReviewInput = Static<typeof reviewSchema>;

/** The production reviewer: one submit-only agent run on the given engine.
 *  Foreground work (the learner waits), so it bypasses the worker-request
 *  admission like compaction does. No usage accounting: it runs on the
 *  same local models as the tutor (the turn's steps carry context
 *  compositions a side call would falsify). */
export function createModelCheckReviewer(opts: { engine: () => PiEngine | undefined; chatId?: string }): CheckReviewer {
	return async (subject, signal) => {
		const engine = opts.engine();
		if (!engine) throw new Error("no model configured for the checkReviewer role");
		let submitted: ReviewInput | undefined;
		const submit: AgentTool<typeof reviewSchema> = {
			name: "submit_verdict",
			label: "submit_verdict",
			description: "Submit your review of the question. Call exactly once.",
			parameters: reviewSchema,
			prepareArguments: (args) => healEncodedArguments(args, reviewSchema) as never,
			execute: async (_id, input) => {
				if (!input.ok && !(input.problems?.length)) {
					return invalidInputResult("submit_verdict", ['"ok": false needs at least one entry in "problems"']);
				}
				submitted = input;
				return toToolResult({ received: true });
			},
		};
		await runSubagent([submit], {
			role: "checkReviewer",
			engine,
			systemPrompt: CHECK_REVIEW_SYSTEM_PROMPT,
			prompt: checkReviewPrompt(subject),
			maxTurns: 3,
			abortSignal: signal,
			chatId: opts.chatId,
			bypassWorkerRequestAdmission: true,
			shouldStop: (_m, results) => results.some((r) => r.toolName === "submit_verdict" && !r.isError),
		});
		if (!submitted) throw new Error("the reviewer never submitted a review");
		return submitted.ok ? [] : (submitted.problems ?? []).map((p) => ({ kind: p.kind, detail: p.detail.replace(/\s+/g, " ").trim() }));
	};
}

// ─── the turn's gate ─────────────────────────────────────────────────────────

/** Rejections per turn after which the next question goes out unreviewed
 *  (owner: "2 Runden, dann raus"). */
export const MAX_REVIEW_REJECTIONS = 2;

export const REVIEW_REJECTED_HEAD = "Check review: this {noun} was NOT shown to the learner. The reviewer found:";
export const REVIEW_REJECTED_TAIL = "Fix it and pose it again — the learner has not seen it, so it needs no mention.";

/** The rejection the tutor reads (an isError result: the dock never mounts
 *  it; the transcript shows "Retrying…"). */
export function reviewRejectedResult(tool: string, problems: readonly CheckReviewProblem[]): AgentToolResult<{ tool: string; review: CheckReviewProblem[] }> {
	const noun = tool === "problem" ? "problem" : "question";
	return {
		content: [{
			type: "text",
			text: `${REVIEW_REJECTED_HEAD.replace("{noun}", noun)}\n${problems.map((p) => `- [${p.kind}] ${p.detail}`).join("\n")}\n${REVIEW_REJECTED_TAIL}`,
		}],
		isError: true,
		details: { tool, review: [...problems] },
	};
}

/** One turn's review state (the agent and its tools are built per turn, so
 *  the rejection count never leaks across turns). */
export interface CheckReviewGate {
	/** null = the question may go out; else the rejection result. Throws
	 *  "Operation aborted" when the turn was aborted during the review. */
	admit(subject: CheckSubject, signal?: AbortSignal): Promise<AgentToolResult<unknown> | null>;
}

export function createCheckReviewGate(opts: {
	review: CheckReviewer;
	chatId?: string;
	log?: (line: string) => void;
	now?: () => number;
}): CheckReviewGate {
	const log = opts.log ?? ((l: string) => console.info(l));
	const now = opts.now ?? (() => Date.now());
	const tag = `[check-review ${opts.chatId ?? "-"}]`;
	let rejections = 0;
	return {
		async admit(subject, signal) {
			if (rejections >= MAX_REVIEW_REJECTIONS) {
				log(`${tag} ${subject.tool}: not reviewed (${rejections} rejections this turn) — posed`);
				rejections = 0;
				return null;
			}
			const started = now();
			const secs = () => `${((now() - started) / 1000).toFixed(1)} s`;
			let problems: CheckReviewProblem[];
			try {
				problems = await opts.review(subject, signal);
			} catch (err) {
				if (signal?.aborted) throw new Error("Operation aborted");
				log(`${tag} ${subject.tool}: review failed (${err instanceof Error ? err.message : String(err)}) after ${secs()} — posed unreviewed`);
				return null;
			}
			if (signal?.aborted) throw new Error("Operation aborted");
			if (problems.length === 0) {
				log(`${tag} ${subject.tool}: approved (${secs()})`);
				rejections = 0;
				return null;
			}
			rejections++;
			log(`${tag} ${subject.tool}: rejected #${rejections} [${problems.map((p) => p.kind).join(", ")}] (${secs()})`);
			return reviewRejectedResult(subject.tool, problems);
		},
	};
}
