/**
 * The conversation agents' output cap (fork, owner 2026-12-10): teacher and
 * practice steps ask for at most CHAT_MAX_TOKENS (40k), with or without a
 * plan; a smaller model limit still wins. Offline: a scripted engine records
 * what each step asked for.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxText, type SimpleStreamOptions, type StreamFunction } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { PiEngine } from "../src/agent/models.ts";
import { CHAT_MAX_TOKENS } from "../src/agent/chat-step-guard.ts";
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

/** Just enough of the teacher context for its plan lookup: the chat record. */
function fakeContext(record: { tree?: { nodes: { id: string }[] } }) {
	return { chatId: "chat_test", chatStore: { getChat: () => record } } as never;
}

test("teacher steps ask for 40k, before and after the plan exists", async () => {
	assert.equal(CHAT_MAX_TOKENS, 40_000);
	const record: { tree?: { nodes: { id: string }[] } } = {};
	const { engine, asked } = recordingEngine();
	const agent = createTeacherAgent(fakeContext(record), { engine, tools: {} });
	await agent.prompt("Plan the lesson.");
	record.tree = { nodes: [{ id: "ho" }] };
	await agent.prompt("Teach the first node.");
	assert.deepEqual(asked, [CHAT_MAX_TOKENS, CHAT_MAX_TOKENS]);
});

test("practice asks for 40k, and a smaller model limit still wins", async () => {
	const practice = recordingEngine();
	await createPracticeAgent(fakeContext({}), { engine: practice.engine, tools: {} }).prompt("Give me a problem.");
	assert.deepEqual(practice.asked, [CHAT_MAX_TOKENS]);
	const small = recordingEngine(16_384);
	await createTeacherAgent(fakeContext({}), { engine: small.engine, tools: {} }).prompt("Plan the lesson.");
	assert.deepEqual(small.asked, [16_384]);
});
