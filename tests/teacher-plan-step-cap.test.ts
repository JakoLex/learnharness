/**
 * First planning (fork, owner 2026-12-10): while the session has no plan,
 * every teacher step asks for PLAN_MAX_TOKENS (40k); once the chat record
 * holds a plan tree the teacher is back at CHAT_MAX_TOKENS (20k), read live
 * per step. Re-planning, practice and a bare teacher (no record to read)
 * keep 20k. Offline: a scripted engine records what each step asked for.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxText, type SimpleStreamOptions, type StreamFunction } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { PiEngine } from "../src/agent/models.ts";
import { CHAT_MAX_TOKENS, PLAN_MAX_TOKENS } from "../src/agent/chat-step-guard.ts";
import { createPracticeAgent, createTeacherAgent } from "../src/agent/teacher-agent.ts";

function recordingEngine(modelMaxTokens = 65_536): { engine: PiEngine; asked: (number | undefined)[] } {
	const model = { ...createFauxCore({ provider: "faux", models: [{ id: "m" }] }).getModel(), maxTokens: modelMaxTokens };
	const asked: (number | undefined)[] = [];
	const streamFn: StreamFunction = (_model, _context, options?: SimpleStreamOptions) => {
		asked.push(options?.maxTokens);
		const out = new AssistantMessageEventStream();
		const message = fauxAssistantMessage([fauxText("Okay.")], { stopReason: "stop" });
		queueMicrotask(() => {
			out.push({ type: "start", partial: message });
			out.push({ type: "done", reason: "stop", message });
			out.end();
		});
		return out;
	};
	return { engine: { model, streamFn } as PiEngine, asked };
}

/** Just enough of the teacher context for the plan lookup: the chat record's tree. */
function fakeContext(record: { tree?: { nodes: { id: string }[] } }) {
	return { chatId: "chat_test", chatStore: { getChat: () => record } } as never;
}

test("the teacher asks for 40k while the session has no plan, 20k once the record holds one", async () => {
	assert.equal(PLAN_MAX_TOKENS, 40_000);
	const record: { tree?: { nodes: { id: string }[] } } = {};
	const { engine, asked } = recordingEngine();
	const agent = createTeacherAgent(fakeContext(record), { engine, tools: {} });
	await agent.prompt("Plan the lesson.");
	assert.deepEqual(asked, [PLAN_MAX_TOKENS]);
	// An empty tree is no plan yet.
	record.tree = { nodes: [] };
	await agent.prompt("Continue.");
	assert.deepEqual(asked, [PLAN_MAX_TOKENS, PLAN_MAX_TOKENS]);
	// plan_init stored a plan: the same agent reads it live on its next step.
	record.tree = { nodes: [{ id: "ho" }] };
	await agent.prompt("Teach the first node.");
	assert.deepEqual(asked, [PLAN_MAX_TOKENS, PLAN_MAX_TOKENS, CHAT_MAX_TOKENS]);
});

test("a smaller model limit still wins over the first-planning cap", async () => {
	const { engine, asked } = recordingEngine(16_384);
	await createTeacherAgent(fakeContext({}), { engine, tools: {} }).prompt("Plan the lesson.");
	assert.deepEqual(asked, [16_384]);
});

test("practice and a bare teacher without a record keep 20k", async () => {
	const practice = recordingEngine();
	await createPracticeAgent(fakeContext({}), { engine: practice.engine, tools: {} }).prompt("Give me a problem.");
	assert.deepEqual(practice.asked, [CHAT_MAX_TOKENS]);
	const bare = recordingEngine();
	await createTeacherAgent(undefined, { engine: bare.engine, tools: {} }).prompt("Plan the lesson.");
	assert.deepEqual(bare.asked, [CHAT_MAX_TOKENS]);
});
