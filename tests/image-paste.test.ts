/**
 * Learner images in every input (fork, owner 2026-12-04): the pure pieces —
 * the client's resize bound, the side-question parse/store/forward chain,
 * the tutor's view of a side question's images, the ask-the-tutor (defer)
 * images, and the opening-images handover.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ImageContent } from "@earendil-works/pi-ai";
import { fittedSize, MAX_IMAGE_EDGE } from "../components/image-files.ts";
import { stashOpeningImages, takeOpeningImages } from "../components/opening-prompt.ts";
import {
	newSideQuestion, parseSideAskInput, sideChatModelTurns, sideConversationEntries, SIDE_IMAGES_MAX, SIDE_IMAGES_NOTE, SideChatInputError,
} from "../src/core/side-chat.ts";
import { toLlmMessages, type LhMessage } from "../src/core/native-messages.ts";
import { parseChatInput, inputAppends } from "../src/core/input-events.ts";
import { germanText } from "../src/core/german.ts";
import { deferredAnswer } from "../src/core/question-core.ts";
import type { ChatRecord, SideChatThread } from "../src/core/contracts.ts";

// A real 1×1 PNG (validation checks the base64 alphabet, not the pixels).
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const image: ImageContent = { type: "image", data: PNG, mimeType: "image/png" };

describe("the client resize bound", () => {
	it("keeps in-bound sizes; scales the long edge to MAX_IMAGE_EDGE with the aspect kept", () => {
		assert.deepEqual(fittedSize(1200, 800), { width: 1200, height: 800, resized: false });
		assert.deepEqual(fittedSize(4000, 3000), { width: MAX_IMAGE_EDGE, height: 1500, resized: true });
		assert.deepEqual(fittedSize(3024, 4032), { width: 1500, height: MAX_IMAGE_EDGE, resized: true });
	});
});

describe("side questions with images", () => {
	const anchor = { messageId: "m1", partId: "m1-t0", blockIndex: 0, blockText: "x" };
	it("parse: images alone are a question; more than the limit is refused; bad shapes are refused", () => {
		const parsed = parseSideAskInput({ anchor, text: "", images: [image] });
		assert.equal(parsed.text, "");
		assert.equal(parsed.images?.length, 1);
		assert.throws(() => parseSideAskInput({ anchor, text: "" }), SideChatInputError);
		assert.throws(() => parseSideAskInput({ anchor, text: "q", images: Array(SIDE_IMAGES_MAX + 1).fill(image) }), /at most 4 images/);
		assert.throws(() => parseSideAskInput({ anchor, text: "q", images: [{ type: "image", data: "not base64!", mimeType: "image/png" }] }), SideChatInputError);
		assert.equal("images" in parseSideAskInput({ anchor, text: "q" }), false);
	});

	it("store + helper turn: the question keeps its images and the helper's user turn carries them", () => {
		const question = newSideQuestion("Was ist hier falsch?", [], "2026-12-04T22:00:00Z", [image]);
		assert.deepEqual(question.images, [image]);
		assert.equal("images" in newSideQuestion("q", []), false);
		const thread: SideChatThread = { id: "side_m1", anchor, open: true, createdAt: "", messages: [question] };
		const turns = sideChatModelTurns(thread, "lesson");
		assert.deepEqual(turns.at(-1)!.images, [image]);
	});

	it("the tutor: the update names the attachment and its images follow on the wire (German too)", () => {
		const question = newSideQuestion("Was ist hier falsch?", [], "2026-12-04T22:00:00Z", [image]);
		const record = { messages: [] as LhMessage[], sideChats: [{ id: "side_m1", anchor, open: true, createdAt: "", messages: [question] }] } as Pick<ChatRecord, "messages" | "sideChats">;
		const [update] = sideConversationEntries(record);
		assert.ok(update!.content.includes(SIDE_IMAGES_NOTE));
		for (const language of [undefined, "de"] as const) {
			const [wire] = toLlmMessages([update as LhMessage], language);
			const parts = (wire as { content: Array<{ type: string }> }).content;
			assert.deepEqual(parts.filter((part) => part.type === "image"), [image], `images reach the tutor (${language ?? "en"})`);
		}
		assert.notEqual(germanText(SIDE_IMAGES_NOTE), SIDE_IMAGES_NOTE, "the note has a German twin");
	});
});

describe("ask the tutor (defer) with images", () => {
	it("parse accepts the message's images and allows an image-only message; the appended message carries them", () => {
		const answer = deferredAnswer("quiz", "Q", false);
		const input = parseChatInput({ type: "defer", toolCallId: "t1", answer, text: "", images: [image] });
		assert.ok(input.type === "defer" && input.images?.length === 1);
		assert.throws(() => parseChatInput({ type: "defer", toolCallId: "t1", answer, text: "  " }), /non-empty text or images/);
		const record = {
			messages: [
				{ id: "a1", role: "assistant", content: [{ type: "toolCall", id: "t1", name: "quiz", arguments: { question: "Q", options: [{ label: "a", value: "a" }, { label: "b", value: "b" }], explanation: "e", correctAnswer: "a" } }], api: "x", provider: "x", model: "x", usage: {}, stopReason: "toolUse", timestamp: 0 },
			],
		} as unknown as ChatRecord;
		const appended = inputAppends(record, input);
		const message = appended.at(-1) as { role: string; content: Array<{ type: string }> };
		assert.equal(message.role, "user");
		assert.deepEqual(message.content.filter((part) => part.type === "image"), [image]);
	});
});

describe("opening images", () => {
	it("cross the navigation once, then are gone", () => {
		stashOpeningImages("chat_x", [image]);
		assert.deepEqual(takeOpeningImages("chat_x"), [image]);
		assert.deepEqual(takeOpeningImages("chat_x"), []);
		stashOpeningImages("chat_y", []);
		assert.deepEqual(takeOpeningImages("chat_y"), []);
	});
});
