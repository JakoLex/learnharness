/**
 * The tutor-language line (fork, owner): Qwen on NInfer wrote English chat
 * text to German learners despite the voice prompt, so every model call of
 * the conversation agents carries a language line on its last message — the
 * account's pinned language (agent.tutorLanguage) or the one recognized from
 * the learner's own messages. Wire-only: the record never sees it. Also
 * here: Continue holds back while a figure or demo is being built.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxText, type Message, type TranscriptContext } from "@earendil-works/pi-ai";
import {
	appendLanguageLine,
	detectLearnerLanguage,
	learnerTypedTexts,
	TUTOR_LANGUAGE_LINES,
	tutorLanguageLine,
} from "../src/core/tutor-language.ts";
import { resolveSettings, sanitizeUserSettings } from "../src/core";
import { parseAgentSettingsBody } from "../src/server/settings-body.ts";
import { composeTutorLanguage } from "../components/settings/agent-section.tsx";
import { continueWaitsForJob } from "../components/teach-continue.ts";
import { createTeacherAgent } from "../src/agent/teacher-agent.ts";
import type { PiEngine } from "../src/agent/models.ts";

const user = (content: string | Array<{ type: "text"; text: string }>) => ({ role: "user", content, timestamp: 1 }) as Message;

describe("recognizing the learner's language from his own words", () => {
	it("German and English requests are recognized; thin or mixed evidence names none", () => {
		assert.equal(detectLearnerLanguage(["Hilf mir mich für TM_Arrigoni vorzubereiten", "Ok", "Kannst du das Potential aufzeichnen bitte"]), "de");
		assert.equal(detectLearnerLanguage(["Can you help me with the Kepler problem?", "please draw the potential"]), "en");
		assert.equal(detectLearnerLanguage(["Ok"]), undefined, "one word is no evidence");
		assert.equal(detectLearnerLanguage(["a = 2, i = 3"]), undefined, "math symbols are not English");
		assert.equal(detectLearnerLanguage(["the und the und"]), undefined, "no 2:1 majority");
	});

	it("only the learner's typed messages count — not markers, tool results or the tutor", () => {
		const messages = [
			{ role: "user", content: "Erklär mir das bitte" },
			{ role: "user", content: [{ type: "text", text: "Und das auch" }, { type: "image", data: "", mimeType: "image/png" }] },
			{ role: "custom", customType: "probe-handoff", content: "Next: plan the full teaching arc" },
			{ role: "toolResult", content: [{ type: "text", text: "{\"ok\":true}" }] },
			{ role: "assistant", content: [{ type: "text", text: "The map is complete." }] },
		];
		assert.deepEqual(learnerTypedTexts(messages), ["Erklär mir das bitte", "Und das auch"]);
	});

	it("a pinned language wins; automatic recognizes; nothing recognized names no language", () => {
		const english = [{ role: "user", content: "Can you help me with this, please?" }];
		assert.equal(tutorLanguageLine("de", english), TUTOR_LANGUAGE_LINES.de);
		assert.equal(tutorLanguageLine(undefined, english), TUTOR_LANGUAGE_LINES.en);
		assert.equal(tutorLanguageLine(undefined, [{ role: "user", content: "Ok" }]), TUTOR_LANGUAGE_LINES.unknown);
		assert.match(TUTOR_LANGUAGE_LINES.de, /^\[LH\] Sprache: Deutsch\./);
	});
});

describe("the line rides on each call's tail and stays there", () => {
	const line = TUTOR_LANGUAGE_LINES.de;

	it("a learner message (string or parts) gets it appended", () => {
		const out = appendLanguageLine([user("Kannst du das zeichnen?")], line);
		assert.equal((out[0] as { content: string }).content, `Kannst du das zeichnen?\n\n${line}`);
		const parts = appendLanguageLine([user([{ type: "text", text: "Hier" }])], line);
		assert.deepEqual((parts[0] as { content: unknown[] }).content.at(-1), { type: "text", text: `\n\n${line}` });
	});

	it("a tool result gets it as a trailing text part; messages that never ended a call and the input stay untouched", () => {
		const first = user("Erklär das");
		const marker = user("[CONTINUE]");
		const result = { role: "toolResult", toolCallId: "t1", toolName: "read_source", content: [{ type: "text", text: "lines" }], isError: false, timestamp: 1 } as Message;
		const out = appendLanguageLine([first, marker, result], line);
		assert.equal(out[0], first, "a message another input follows never ended a call");
		assert.deepEqual((out[2] as { content: unknown[] }).content, [{ type: "text", text: "lines" }, { type: "text", text: `\n${line}` }]);
		assert.deepEqual((result as { content: unknown[] }).content, [{ type: "text", text: "lines" }], "the input message is not mutated");
	});

	it("a message that ended an earlier call keeps its line: the prefix never changes between calls", () => {
		const assistant = fauxAssistantMessage([fauxText("Hallo")]) as Message;
		const out1 = appendLanguageLine([user("Erklär das")], line);
		const out2 = appendLanguageLine([user("Erklär das"), assistant, user("Und weiter?")], line);
		assert.deepEqual(out2.slice(0, out1.length), out1, "call 2 extends call 1's context unchanged");
		assert.equal(out2[1], assistant, "assistant messages never carry it");
		assert.deepEqual(appendLanguageLine([], line), []);
	});

	it("the teacher's model request carries the line; the agent's own messages do not", async () => {
		const faux = createFauxCore({ tokenSize: { min: 64, max: 64 } });
		faux.setResponses([fauxAssistantMessage([fauxText("Gut.")])]);
		const requests: TranscriptContext[] = [];
		const engine: PiEngine = {
			model: faux.getModel(),
			streamFn: (model, context, options) => {
				requests.push(structuredClone(context));
				return faux.streamSimple(model, context, options);
			},
		};
		const agent = createTeacherAgent(undefined, { engine, tutorLanguageLine: line });
		await agent.prompt("Erklär mir das effektive Potential");
		assert.equal(requests.length, 1);
		assert.ok(JSON.stringify(requests[0]!.messages.at(-1)).includes("[LH] Sprache: Deutsch."), "the request ends with the line");
		assert.ok(!JSON.stringify(agent.state.messages).includes("[LH]"), "the agent state — the record — never holds it");
	});
});

describe("the tutorLanguage setting", () => {
	it("the read side keeps de/en and drops anything else; resolution passes it through", () => {
		assert.equal(sanitizeUserSettings({ agent: { tutorLanguage: "de" } })?.agent?.tutorLanguage, "de");
		assert.equal(sanitizeUserSettings({ agent: { tutorLanguage: "fr" } })?.agent?.tutorLanguage, undefined);
		assert.equal(resolveSettings({ version: 1, agent: { tutorLanguage: "en" } }).agent.tutorLanguage, "en");
		assert.equal(resolveSettings(null).agent.tutorLanguage, undefined, "absent = automatic");
	});

	it("the write side accepts de/en and refuses other values", () => {
		const ok = parseAgentSettingsBody({ tutorLanguage: "de" });
		assert.ok(ok.ok && ok.settings.tutorLanguage === "de");
		const bad = parseAgentSettingsBody({ tutorLanguage: "auto" });
		assert.equal(bad.ok, false);
	});

	it("the settings row: Automatic drops the key, a language pins it, other fields stay", () => {
		const agent = { tools: { explain: true }, tutorLanguage: "de" as const };
		assert.deepEqual(composeTutorLanguage(agent, "auto"), { tools: { explain: true } });
		assert.deepEqual(composeTutorLanguage(agent, "en"), { tools: { explain: true }, tutorLanguage: "en" });
		assert.deepEqual(agent, { tools: { explain: true }, tutorLanguage: "de" }, "the input stays untouched");
	});
});

describe("Continue waits for a figure or demo being built", () => {
	it("a running visual or demo job holds it back; research, PDF and finished jobs do not", () => {
		assert.equal(continueWaitsForJob([{ kind: "visual", status: "running" }]), true);
		assert.equal(continueWaitsForJob([{ kind: "demo", status: "running" }]), true);
		assert.equal(continueWaitsForJob([{ kind: "research", status: "running" }, { kind: "pdf", status: "running" }]), false);
		assert.equal(continueWaitsForJob([{ kind: "visual", status: "done" }, { kind: "demo", status: "error" }]), false);
		assert.equal(continueWaitsForJob([]), false);
	});
});
