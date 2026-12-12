import { Type } from "typebox";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { serverExecute } from "../tool-execute.ts";
import type { BeginNodeResult, PlanToolResult, PlanTree } from "../../core/contracts.ts";
import { derivePlanStatusesLh } from "../../core/contracts.ts";
import type { ChatStore } from "../../core/ports.ts";
import { createTree, PlanTreeError } from "../../core/plan-tree.ts";
import { parseMermaidPlan } from "./mermaid-plan.ts";
import {
	answeredChecks,
	COVERAGE_NUDGE,
	coverageLedger,
	latestOmissions,
	omissionsOf,
	planScope,
	teachingText,
	type PlanReviewGate,
	type PlanSubject,
} from "../plan-review.ts";

/** The binding-id reminder riding plan_init's slim content (owner,
 *  2026-10-09): plan_init is the exact moment the node ids become
 *  load-bearing — every later quiz/explain call must reference one. The
 *  field-drop incidents (tools_fails_2) showed the turn's tail is where
 *  discipline slips; the reminder lands right there. */
export const PLAN_NODE_IDS_REMINDER =
	"These are the plan's node ids — the only valid nodeId values for every begin_node, quiz and explain call from here on. Reference them exactly.";

const beginNodeInput = Type.Object({
	nodeId: Type.String({
		minLength: 1,
		description: "The plan node you are starting to teach now — an exact slug from your plan_init.",
	}),
});

/** What the plan tools close over (the plan-tree half of the tool context). */
export interface PlanToolContext {
	chatId: string;
	/** The storage port plan tools persist through. */
	chatStore: ChatStore;
	/** Fork (owner, 2026-12-12): the turn's plan review + the end check —
	 *  present when the switch is on (agent/plan-review.ts). */
	planReview?: PlanReviewGate;
}

/**
 * The plan tool — AUTHOR-ONCE protocol (2026-09-03 design pass): the teacher
 * WRITES the map and never tracks progress. One tool, plan_init, takes the
 * whole dependency map as a mermaid `graph TD` block:
 *
 *   - call it ONCE right after the probe concludes, to present the map (the
 *     LEARNER'S ACCEPTANCE of the presented plan, not this call, ends
 *     planning — docs/archive/probe-teach-split.md §4)
 *   - statuses (current / visited / upcoming) are DERIVED from the quiz
 *     nodeId tags and begin_node calls the teacher fires (fork, 2026-11-27;
 *     contracts.ts derivePlanStatuses) — the
 *     teacher never declares them, and there is no "done" bookkeeping
 *   - re-call it any time the map is wrong: the new block replaces the tree
 *     wholesale. Node slugs are permanent — the map tracks nothing between
 *     rewrites
 *   - checks name the node they assess (quiz nodeId, validated against the
 *     live tree at the call boundary) — that tag is the only thing statuses
 *     derive from
 *
 * The former mutation tools (add/update/remove node/edge, set_current,
 * mark_done) are gone by design: restructuring is a rewrite, tracking is
 * derived. SERVER-SIDE with execute: parse → validate → persist. The
 * result is CONTEXT-SLIM (owner, context diet 2026-10-09): the model
 * WROTE the mermaid one message ago, so content never echoes the tree —
 * it carries the validated nodeIds + the binding-nodeId reminder (the
 * exact moment the ids become load-bearing); `details` keeps the full
 * tree for the record and the plan popup (latestTree reads it — the
 * agent-invisible channel, serializer-verified).
 */
const planInitInput = Type.Object({
	mermaid: Type.String({
		minLength: 1,
		description:
			"A mermaid graph block (any direction), e.g.:\ngraph TD\n  primitives[Number primitives] --> operators[Arithmetic operators] --> expressions[Evaluating expressions]\n" +
			"The only strict rule: ids are permanent lowercase slugs (a-z, 0-9, hyphens/underscores) — checks reference them via nodeId. " +
			"Titles are free single-line text; `-->` means 'from = prerequisite' (chains fine); no subgraphs, styles, or classes.",
	}),
	omitted: Type.Optional(
		Type.Array(
			Type.Object({
				section: Type.String({ minLength: 1, description: "The part of the agreed material left off the map, e.g. its section number and title." }),
				reason: Type.String({ minLength: 1, description: "Why it is left out, in one sentence (he already holds it, he excluded it, …)." }),
			}),
			{
				description:
					"Parts of the agreed scope you deliberately leave off the map, each with its reason. Name them to the learner when you present the plan — he decides. Leave it out when nothing is omitted.",
			},
		),
	),
});

/** The plan review's subject for this call, or null when no review is due:
 *  the first plan, and a rewrite that drops nodes (owner 2026-12-12 — pure
 *  additions go through without a wait). */
function planReviewSubject(record: { messages: import("../../core/native-messages.ts").LhMessage[]; tree?: PlanTree }, next: PlanTree, omitted: PlanSubject["omitted"]): PlanSubject | null {
	const previous = record.tree?.nodes ?? [];
	const nodes = next.nodes.map((n) => ({ id: n.id, title: n.title }));
	if (previous.length === 0) return { scope: planScope(record.messages), nodes, omitted };
	const kept = new Set(next.nodes.map((n) => n.id));
	const dropped = previous.filter((n) => !kept.has(n.id));
	if (dropped.length === 0) return null;
	const ledger = new Map(coverageLedger(record.tree!, record.messages).map((n) => [n.id, n]));
	return {
		scope: planScope(record.messages),
		nodes,
		omitted,
		removed: dropped.map((n) => {
			const l = ledger.get(n.id);
			return { id: n.id, title: n.title, begun: l?.begun ?? false, answeredChecks: l ? answeredChecks(l) : 0 };
		}),
	};
}

export function planTools(ctx: PlanToolContext): Record<string, AgentTool<any>> {
	const savePlan = serverExecute("plan_init", planInitInput, async ({ mermaid }) => {
		const { chatId, chatStore } = ctx;
		const record = chatStore.getChat(chatId);
		if (!record) return { ok: false, error: `Chat not found: ${chatId}` };

		const parsed = parseMermaidPlan(mermaid);
		if (!parsed.ok || !parsed.plan) {
			// The parser collects every problem; the teacher fixes and retries.
			// No tree echo — the model needs the problems, not a restatement of
			// the map it is rewriting (owner, context diet 2026-10-09).
			return { ok: false, error: parsed.problems.join("\n") };
		}
		try {
			// createTree validates the structure (duplicate ids, missing
			// edge endpoints, self-loops, cycles → PlanTreeError).
			const next = createTree(parsed.plan.nodes, parsed.plan.edges);
			chatStore.saveTree(chatId, next);
			// Context diet: content = the validated nodeIds + the reminder (the
		// ids just became binding for every quiz/explain call); details =
			// the full tree for the record/UI — the plan popup's latestTree
			// seam, agent-invisible (the serializer sends content only).
			return {
				text: JSON.stringify({
					ok: true,
					nodeIds: next.nodes.map((n) => n.id),
					reminder: PLAN_NODE_IDS_REMINDER,
				}),
				details: { ok: true, tree: next },
			};
		} catch (err) {
			if (err instanceof PlanTreeError) return { ok: false, error: err.message };
			throw err;
		}
	});
	return {
		plan_init: {
			name: "plan_init",
			label: "plan_init",
			description:
				"Write or REWRITE this session's plan map — the dependency graph the learner follows live in the plan window. " +
				"Call once right after the probe concludes, to present the map; re-call whenever the map is wrong (the new block replaces the old tree). " +
				"A mermaid graph block (any direction): one node per line (`slug[Short Title]` — slugs are permanent lowercase ids: a-z, 0-9, hyphens/underscores), " +
				"`-->` edges meaning 'from must be understood before to' (chains fine). 5–15 nodes: a map, not a syllabus — one reasoning step per node, compress. " +
				"begin_node marks where you start teaching a node, and every check names the node it assesses via `nodeId`; where the lesson stands derives from those calls.",
			parameters: planInitInput,
			execute: async (toolCallId, input, signal, onUpdate) => {
				// The review runs OUTSIDE serverExecute's 30 s tool guard (it reads
				// the book and thinks; the check review is unguarded the same way),
				// and only on a map that parses — an invalid one gets its parser
				// errors from the save path below, unreviewed.
				const review = ctx.planReview;
				const record = review ? ctx.chatStore.getChat(ctx.chatId) : null;
				if (review && record) {
					const args = input as { mermaid?: unknown; omitted?: unknown };
					const parsed = typeof args.mermaid === "string" ? parseMermaidPlan(args.mermaid) : null;
					let next: PlanTree | null = null;
					try {
						next = parsed?.ok && parsed.plan ? createTree(parsed.plan.nodes, parsed.plan.edges) : null;
					} catch {
						next = null;
					}
					const subject = next ? planReviewSubject(record, next, omissionsOf(args)) : null;
					if (subject) {
						const rejection = await review.admit(subject, signal);
						if (rejection) return rejection as AgentToolResult<any>;
					}
				}
				return savePlan(toolCallId, input, signal, onUpdate);
			},
		},
		/**
		 * begin_node (fork, owner 2026-11-27): the map's position used to move
		 * only with tagged quiz/explain calls. With at least one check per node
		 * instead of one per step, the check often comes at the END of a node,
		 * so the map lagged a whole node behind the teaching. begin_node moves
		 * it at the START: the position folds (contracts/plan.ts) count its
		 * calls like tagged questions, and the first one is also the plan→teach
		 * seam (core/phases.ts). It asks nothing and never ends the turn.
		 */
		begin_node: {
			name: "begin_node",
			label: "begin_node",
			description:
				"Move the learner's plan map to the node you are starting to teach. Call it at the start of each node, before its first explanation " +
				"(or before a prediction that opens it). It asks nothing and does not end your turn: go on teaching right after it. " +
				"Revisiting an earlier node is fine — call it again with that node.",
			parameters: beginNodeInput,
			execute: serverExecute("begin_node", beginNodeInput, async ({ nodeId }): Promise<BeginNodeResult | { text: string; details: BeginNodeResult }> => {
				const record = ctx.chatStore.getChat(ctx.chatId);
				if (!record) return { ok: false, error: `Chat not found: ${ctx.chatId}` };
				const nodes = record.tree?.nodes ?? [];
				const node = nodes.find((n) => n.id === nodeId);
				if (!node) {
					const known = nodes.map((n) => n.id);
					return {
						ok: false,
						error:
							`nodeId "${nodeId}" matches no node in this session's plan map. ` +
							(known.length > 0
								? `Copy one of your plan_init slugs exactly (${known.slice(0, 5).join(", ")}${known.length > 5 ? ", …" : ""}).`
								: "No plan map exists yet — call plan_init first."),
					};
				}
				// Fork (owner, 2026-12-12): starting the last node nobody had started
				// yet carries the end-check note — the teacher asks the learner once
				// it is done, and calls coverage_review only on his yes.
				let note: string | undefined;
				if (ctx.planReview && record.tree) {
					const statuses = derivePlanStatusesLh(record.tree, record.messages);
					const started = new Set<string>([...statuses.visited, ...(statuses.current ? [statuses.current] : [])]);
					if (!started.has(node.id) && nodes.every((n) => n.id === node.id || started.has(n.id))) note = COVERAGE_NUDGE;
				}
				return { text: JSON.stringify(note ? { ok: true, note } : { ok: true }), details: { ok: true, nodeId: node.id, title: node.title } };
			}),
		},
		/**
		 * coverage_review (fork, owner 2026-12-12 — the end check, "Lehrer fragt
		 * mich zuerst"): after the learner said yes, a reviewer compares the
		 * agreed scope with what the session taught and checked, node by node,
		 * and lists the gaps. Unguarded like the check review (it reads the book
		 * and thinks for a while); present only when the plan review is on.
		 */
		...(ctx.planReview ? { coverage_review: coverageReviewTool(ctx, ctx.planReview) } : {}),
	};
}

const coverageInput = Type.Object({});

function coverageReviewTool(ctx: PlanToolContext, review: PlanReviewGate): AgentTool<typeof coverageInput> {
	return {
		name: "coverage_review",
		label: "coverage_review",
		description:
			"Check whether everything in the agreed scope was taught and checked: a reviewer compares the agreed scope (and the material's " +
			"table of contents) with the plan, the checks on each node and your teaching, and lists what is missing. Call it only after the " +
			"learner said yes to this check; it takes a minute or two. No arguments.",
		parameters: coverageInput,
		execute: async (_toolCallId, _input, signal) => {
			const record = ctx.chatStore.getChat(ctx.chatId);
			const tree = record?.tree;
			if (!record || !tree || tree.nodes.length === 0) {
				return { content: [{ type: "text", text: "There is no plan map yet — nothing to check." }], details: null, isError: true };
			}
			const text = await review.coverage({
				scope: planScope(record.messages),
				nodes: coverageLedger(tree, record.messages),
				omitted: latestOmissions(record.messages),
				teaching: teachingText(tree, record.messages),
			}, signal);
			return { content: [{ type: "text", text }], details: { text } };
		},
	};
}