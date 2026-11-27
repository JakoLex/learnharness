/**
 * The flexible tutor (fork, owner 2026-11-27): the teacher checks at least
 * once per plan node instead of after every step, so it gained begin_node —
 * a node-start call that moves the map and starts teaching without asking —
 * and turns may end without a question, answered by the learner's Continue
 * signal (the teach-continue input and marker).
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { ChatStore } from "../src/core/ports.ts";
import { derivePlanStatuses, derivePlanStatusesLh, type BeginNodeResult, type PlanTree } from "../src/core/contracts.ts";
import { TEACH_CONTINUE_TEXT } from "../src/core/contracts/chat.ts";
import { phaseAt3, phaseAt3Lh, teachStepIndex } from "../src/core/phases.ts";
import { planTools } from "../src/agent/tools/plan.ts";
import { ChatInputError, inputAppends, parseChatInput } from "../src/core/input-events.ts";
import { nativeInputCause, teachTurnEndedOpen, toLlmMessages, type LhMessage } from "../src/core/native-messages.ts";
import { projectView } from "../src/core/view.ts";

const TREE: PlanTree = {
	nodes: [
		{ id: "a", title: "Erhaltungssätze" },
		{ id: "b", title: "Effektives Potential" },
		{ id: "c", title: "Keplerbahnen" },
	],
	edges: [
		{ from: "a", to: "b" },
		{ from: "b", to: "c" },
	],
	version: 1,
};

let n = 0;
const id = (p: string) => `${p}_${++n}`;
const user = (text: string): LhMessage => ({ id: id("u"), role: "user", content: text, timestamp: 1 }) as LhMessage;
const assistant = (calls: ReturnType<typeof fauxToolCall>[], text = "Teaching.", stopReason: "toolUse" | "stop" | "error" | "aborted" = calls.length ? "toolUse" : "stop"): LhMessage =>
	({ ...fauxAssistantMessage([fauxText(text), ...calls], { stopReason }), id: id("a") }) as LhMessage;
const result = (toolCallId: string, toolName: string, details: unknown = { ok: true }): LhMessage =>
	({ id: id("tr"), role: "toolResult", toolCallId, toolName, content: [{ type: "text", text: "{\"ok\":true}" }], details, isError: false, timestamp: 1 }) as LhMessage;
const probeDone = () => {
	const call = fauxToolCall("probe_done", { assessment: { strands: [{ strand: "s", assessment: "a" }] } }, { id: id("pd") });
	return [assistant([call]), result(call.id, "probe_done")];
};
const beginNode = (nodeId: string) => fauxToolCall("begin_node", { nodeId }, { id: id("bn") });
const quiz = (nodeId: string) => fauxToolCall("quiz", { question: "q", options: [{ label: "x" }, { label: "y" }], correctAnswer: "x", explanation: "e", type: "check", nodeId }, { id: id("q") });

describe("the map position counts begin_node calls (both folds)", () => {
	it("view fold: begin_node moves current; quiz tags still count; unknown ids move nothing", () => {
		const part = (type: string, nodeId: string) => ({ type, state: "output-available", input: { nodeId } });
		const st = derivePlanStatuses(TREE, [
			{ parts: [part("tool-begin_node", "a")] },
			{ parts: [part("tool-quiz", "a")] },
			{ parts: [part("tool-begin_node", "b")] },
			{ parts: [part("tool-begin_node", "zzz")] },
		]);
		assert.equal(st.current, "b", "the latest begun node is current before any check on it");
		assert.deepEqual([...st.visited], ["a"]);
	});

	it("native fold agrees", () => {
		const bnA = beginNode("a"), qA = quiz("a"), bnB = beginNode("b");
		const st = derivePlanStatusesLh(TREE, [assistant([bnA]), assistant([qA]), assistant([bnB]), assistant([beginNode("zzz")])]);
		assert.equal(st.current, "b");
		assert.deepEqual([...st.visited], ["a"]);
	});
});

describe("the plan→teach seam includes the first begin_node call", () => {
	it("native fold: plan until begin_node, teach from it; never before probe_done", () => {
		const done = probeDone();
		assert.equal(phaseAt3Lh([...done, assistant([], "Here is the plan.")]), "plan");
		assert.equal(phaseAt3Lh([...done, assistant([beginNode("a")])]), "teach");
		assert.equal(phaseAt3Lh([assistant([beginNode("a")])]), "probe", "no skipping the probe");
	});

	it("view fold and the divider's step index see the begin_node call", () => {
		assert.equal(phaseAt3([
			{ parts: [{ type: "tool-probe_done", state: "output-available" }] },
			{ parts: [{ type: "tool-begin_node", input: { nodeId: "a" } }] },
		]), "teach");
		// The plan is presented in the first step, the node begins in the second.
		const parts = [
			{ type: "step-start" },
			{ type: "text" },
			{ type: "tool-plan_init" },
			{ type: "step-start" },
			{ type: "tool-begin_node", input: { nodeId: "a" } },
		];
		assert.equal(teachStepIndex(parts), 3, "the teaching divider sits at the step boundary before begin_node");
	});
});

describe("begin_node — validated against the live plan, never ends the turn", () => {
	const toolsFor = (tree: PlanTree | undefined) =>
		planTools({ chatId: "c1", chatStore: { getChat: () => ({ id: "c1", tree }) } as unknown as ChatStore });

	it("accepts a plan node and records its title for the node line", async () => {
		const r = await toolsFor(TREE).begin_node!.execute("t1", { nodeId: "b" });
		assert.deepEqual(r.details as BeginNodeResult, { ok: true, nodeId: "b", title: "Effektives Potential" });
		assert.equal((r.content[0] as { text: string }).text, "{\"ok\":true}", "the agent sees only the ack");
		assert.notEqual((r as { terminate?: boolean }).terminate, true, "it does not end the turn");
	});

	it("refuses an unknown node and the missing map", async () => {
		const unknown = (await toolsFor(TREE).begin_node!.execute("t2", { nodeId: "nope" })).details as BeginNodeResult;
		assert.equal(unknown.ok, false);
		assert.match(unknown.error!, /matches no node/);
		const noTree = (await toolsFor(undefined).begin_node!.execute("t3", { nodeId: "a" })).details as BeginNodeResult;
		assert.equal(noTree.ok, false);
		assert.match(noTree.error!, /call plan_init first/);
	});
});

describe("the teach-continue signal", () => {
	const taught = () => [user("Arrigoni bitte"), ...probeDone(), assistant([beginNode("a")]), assistant([], "Step one, explained.")];

	it("parses and appends the continue marker in the learner's voice", () => {
		const input = parseChatInput({ type: "teach-continue" });
		assert.deepEqual(input, { type: "teach-continue" });
		const appends = inputAppends({ messages: taught() }, input);
		assert.equal(appends.length, 1);
		const marker = appends[0]! as LhMessage & { customType?: string; content?: string };
		assert.equal(marker.customType, "teach-continue");
		assert.equal(marker.content, TEACH_CONTINUE_TEXT);
		assert.equal(nativeInputCause(marker, taught()), "learner");
		const wire = toLlmMessages([...taught(), marker]);
		assert.ok(JSON.stringify(wire.at(-1)).includes("[CONTINUE]"), "the model reads the continue text");
		const view = projectView([...taught(), marker]);
		assert.ok(view.some((m) => m.parts.some((p) => p.type === "data-teach-continue")), "the transcript renders its line");
	});

	it("refuses practice sessions, an unfinished probe and an open question", () => {
		const input = parseChatInput({ type: "teach-continue" });
		assert.throws(() => inputAppends({ messages: taught(), kind: "practice" }, input), ChatInputError);
		assert.throws(() => inputAppends({ messages: [user("hi"), assistant([], "probing")] }, input), /concluded probe/);
		const open = [...taught(), assistant([quiz("a")])];
		assert.throws(() => inputAppends({ messages: open }, input), /no open question/);
	});

	it("is offered only after a clean teacher turn", () => {
		assert.equal(teachTurnEndedOpen(taught()), true);
		const plan = { id: id("pb"), role: "custom", customType: "plan-block", content: "", display: true, details: {}, timestamp: 1 } as LhMessage;
		assert.equal(teachTurnEndedOpen([...taught(), plan]), true, "UI-only plan blocks are skipped");
		assert.equal(teachTurnEndedOpen([...taught(), user("eine Frage")]), false, "the learner spoke last");
		assert.equal(teachTurnEndedOpen([...taught(), assistant([], "oops", "error")]), false, "a failed turn belongs to Retry");
		assert.equal(teachTurnEndedOpen([user("x"), ...probeDone().slice(0, 1)]), false);
		const handoff = assistant([fauxToolCall("probe_done", {}, { id: "pd-x" })], "Done probing.", "stop");
		assert.equal(teachTurnEndedOpen([user("x"), handoff]), false, "the prober's handoff turn is followed by the teacher's wake");
	});
});
