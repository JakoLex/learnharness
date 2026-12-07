/** Visible-reply guard (fork, owner 2026-12-06): synthetic fixtures only; no provider calls. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	awaitingVisibleReply, isLearnerAnswer, makeVisibleReplyGuard, visibleReplyGuardApplies,
	VISIBLE_REPLY_BLOCK_REASON, VISIBLE_REPLY_MAX_BLOCKS, VISIBLE_REPLY_NUDGE_TEXT,
} from "../src/agent/visible-reply-guard.ts";
import { germanText } from "../src/core/german.ts";
import { nativeInputCause, toLlmMessages } from "../src/core/native-messages.ts";

const answer = (toolName = "explain", details: Record<string, unknown> = { answeredAt: "2026-12-06T00:33:00Z" }) =>
	({ role: "toolResult", toolCallId: `c_${toolName}`, toolName, isError: false, content: [{ type: "text", text: "{}" }], details });
const assistant = (...content: unknown[]) => ({ role: "assistant", content, stopReason: "toolUse" });
const text = (t: string) => ({ type: "text", text: t });
const thinking = (t: string) => ({ type: "thinking", thinking: t });
const call = (name: string, id = `id_${name}`) => ({ type: "toolCall", id, name, arguments: {} });
const result = (id: string, isError = false) => ({ role: "toolResult", toolCallId: id, toolName: "x", isError, content: [], details: null });
const thought = () => ({ role: "custom", customType: "practice-thinking", content: "Your thinking:\nx = 3", display: true, details: {} });
const ctx = (messages: unknown[], current: unknown, name: string) =>
	({ assistantMessage: current, toolCall: call(name), args: {}, context: { messages } }) as never;

describe("visibleReplyGuardApplies", () => {
	it("teaching and practice only, never with an explicit test registry", () => {
		assert.equal(visibleReplyGuardApplies("teacher", false), true);
		assert.equal(visibleReplyGuardApplies("practice", false), true);
		assert.equal(visibleReplyGuardApplies("prober", false), false);
		assert.equal(visibleReplyGuardApplies("teacher", true), false);
	});
});

describe("isLearnerAnswer", () => {
	it("counts answered teaching questions, not deferrals, dismissals, placeholders or probe answers", () => {
		assert.equal(isLearnerAnswer(answer("explain") as never, "teacher"), true);
		assert.equal(isLearnerAnswer(answer("quiz") as never, "teacher"), true);
		assert.equal(isLearnerAnswer(answer("ask_user_question") as never, "teacher"), true);
		assert.equal(isLearnerAnswer(answer("explain", { answeredAt: "t", deferred: true }) as never, "teacher"), false);
		assert.equal(isLearnerAnswer(answer("quiz", { answeredAt: "t", dismissed: true }) as never, "teacher"), false);
		assert.equal(isLearnerAnswer(answer("quiz", {}) as never, "teacher"), false);
		assert.equal(isLearnerAnswer(answer("probe") as never, "teacher"), false);
		assert.equal(isLearnerAnswer(answer("recall") as never, "teacher"), false);
	});
	it("practice counts every submission", () => {
		assert.equal(isLearnerAnswer(thought() as never, "practice"), true);
		assert.equal(isLearnerAnswer(answer("explain") as never, "practice"), false);
	});
});

describe("awaitingVisibleReply", () => {
	it("is armed until visible text follows the answer", () => {
		assert.equal(awaitingVisibleReply([answer()] as never, "teacher"), true);
		assert.equal(awaitingVisibleReply([answer(), assistant(thinking("only here"), call("begin_node"))] as never, "teacher"), true);
		assert.equal(awaitingVisibleReply([answer(), assistant(text("Teilweise richtig: …"))] as never, "teacher"), false);
		assert.equal(awaitingVisibleReply([answer(), assistant(text("   "))] as never, "teacher"), true);
	});
	it("stays armed across an aborted turn and a follow-up message (the 00:18 case)", () => {
		const aborted = { role: "assistant", content: [], stopReason: "aborted" };
		const followUp = { role: "user", content: "Ein Umkehrpunkt: Hyperbel" };
		assert.equal(awaitingVisibleReply([answer(), aborted, followUp] as never, "teacher"), true);
	});
	it("a delivered send_to_user disarms; a failed one does not", () => {
		const out = assistant(call("send_to_user", "s1"));
		assert.equal(awaitingVisibleReply([answer(), out, result("s1")] as never, "teacher"), false);
		assert.equal(awaitingVisibleReply([answer(), out, result("s1", true)] as never, "teacher"), true);
	});
	it("practice: a successful conclude disarms (its card shows the verdict)", () => {
		const conclude = assistant(call("conclude", "k1"));
		assert.equal(awaitingVisibleReply([thought(), conclude, result("k1")] as never, "practice"), false);
		assert.equal(awaitingVisibleReply([thought(), conclude] as never, "practice"), true);
		assert.equal(awaitingVisibleReply([thought(), conclude, result("k1")] as never, "teacher"), false);
	});
	it("nothing before the probe handoff counts", () => {
		const handoff = { role: "custom", customType: "probe-handoff", content: "", display: true, details: {} };
		assert.equal(awaitingVisibleReply([answer("quiz"), handoff] as never, "teacher"), false);
	});
	it("the current message is considered even before it joins the context", () => {
		const current = assistant(text("Richtig."), call("quiz"));
		assert.equal(awaitingVisibleReply([answer()] as never, "teacher", current as never), false);
	});
});

describe("makeVisibleReplyGuard.beforeToolCall", () => {
	it("blocks the next question or node while armed, at most twice per run", async () => {
		const guard = makeVisibleReplyGuard("teacher");
		const silent = assistant(thinking("verdict only in thinking"), call("begin_node"));
		for (let i = 0; i < VISIBLE_REPLY_MAX_BLOCKS; i++) {
			assert.deepEqual(await guard.beforeToolCall(ctx([answer()], silent, i ? "quiz" : "begin_node")), { block: true, reason: VISIBLE_REPLY_BLOCK_REASON });
		}
		assert.equal(await guard.beforeToolCall(ctx([answer()], silent, "quiz")), undefined);
	});
	it("lets visible replies, non-advancing tools and unarmed turns through", async () => {
		const guard = makeVisibleReplyGuard("teacher");
		assert.equal(await guard.beforeToolCall(ctx([answer()], assistant(text("Falsch: …"), call("quiz")), "quiz")), undefined);
		assert.equal(await guard.beforeToolCall(ctx([answer()], assistant(call("search_books")), "search_books")), undefined);
		assert.equal(await guard.beforeToolCall(ctx([answer(), assistant(text("Richtig."))], assistant(call("quiz")), "quiz")), undefined);
	});
	it("plugin question tools advance too", async () => {
		const guard = makeVisibleReplyGuard("teacher", () => ["sketch_question"]);
		assert.equal((await guard.beforeToolCall(ctx([answer()], assistant(call("sketch_question")), "sketch_question")))?.block, true);
	});
	it("practice blocks only a new pose, never conclude", async () => {
		const guard = makeVisibleReplyGuard("practice");
		assert.equal(await guard.beforeToolCall(ctx([thought()], assistant(call("conclude")), "conclude")), undefined);
		assert.equal((await guard.beforeToolCall(ctx([thought()], assistant(call("problem")), "problem")))?.block, true);
	});
});

describe("makeVisibleReplyGuard.nudgeAfter", () => {
	const turn = (message: unknown, messages: unknown[]) => ({ message, toolResults: [], context: { messages: [...messages, message] }, newMessages: [] }) as never;
	it("nudges once when a turn after an answer ends with neither text nor tools", () => {
		const guard = makeVisibleReplyGuard("teacher");
		const empty = { role: "assistant", content: [thinking("…")], stopReason: "stop" };
		const marker = guard.nudgeAfter(turn(empty, [answer()]));
		assert.equal(marker?.customType, "reply-nudge");
		assert.equal(marker?.display, false);
		assert.equal(marker?.content, VISIBLE_REPLY_NUDGE_TEXT);
		assert.equal(guard.nudgeAfter(turn(empty, [answer()])), undefined);
	});
	it("no nudge for visible text, tool calls, errors, aborts or unarmed turns", () => {
		const guard = makeVisibleReplyGuard("teacher");
		assert.equal(guard.nudgeAfter(turn({ role: "assistant", content: [text("Gut.")], stopReason: "stop" }, [answer()])), undefined);
		assert.equal(guard.nudgeAfter(turn({ role: "assistant", content: [call("read")], stopReason: "toolUse" }, [answer()])), undefined);
		assert.equal(guard.nudgeAfter(turn({ role: "assistant", content: [], stopReason: "error" }, [answer()])), undefined);
		assert.equal(guard.nudgeAfter(turn({ role: "assistant", content: [], stopReason: "aborted" }, [answer()])), undefined);
		assert.equal(guard.nudgeAfter(turn({ role: "assistant", content: [], stopReason: "stop" }, [])), undefined);
	});
});

describe("reply-nudge marker on the wire", () => {
	it("reaches the model as a user message, German in German turns, and counts as automatic", () => {
		const marker = makeVisibleReplyGuard("teacher").nudgeAfter({ message: { role: "assistant", content: [], stopReason: "stop" }, toolResults: [], context: { messages: [answer()] }, newMessages: [] } as never)!;
		const en = toLlmMessages([marker] as never);
		assert.equal((en[0] as { role: string }).role, "user");
		assert.match(JSON.stringify(en), /Your reply contained no visible text/);
		assert.match(JSON.stringify(toLlmMessages([marker] as never, "de")), /Deine Antwort enthielt keinen sichtbaren Text/);
		assert.equal(nativeInputCause(marker as never, []), "automatic");
	});
	it("both harness texts have German twins", () => {
		assert.notEqual(germanText(VISIBLE_REPLY_BLOCK_REASON), VISIBLE_REPLY_BLOCK_REASON);
		assert.notEqual(germanText(VISIBLE_REPLY_NUDGE_TEXT), VISIBLE_REPLY_NUDGE_TEXT);
	});
});
