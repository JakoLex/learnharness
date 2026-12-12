/**
 * The German prompt set (fork, owner 2026-11-29: "bei erkanntem Deutsch auch
 * alle System-Prompts und so auf Deutsch"). A German turn composes
 * src/agent/prompts-de, declares German tool descriptions and reads the
 * harness texts in German on the wire (core/german.ts); the record and every
 * English turn stay exactly as before.
 *
 * These pins keep the translation from going stale: every English prompt
 * fragment needs a German file stamped with the English file's hash, every
 * tool description the registries declare needs a German entry, and every
 * fixed harness text needs one too. Editing an English text without its
 * German twin fails here.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { validateToolArguments, type Message } from "@earendil-works/pi-ai";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { GERMAN_SOURCE_HEADER, germanFileFor, listSourceSegments } from "../src/agent/prompt-segments.ts";
import { composeInstructions } from "../src/agent/teacher-agent.ts";
import { composeSideChatInstructions } from "../src/agent/side-chat.ts";
import { askUserQuestionTool, createProberTools, createTeacherTools } from "../src/agent/tools.ts";
import { practiceTools } from "../src/agent/tools/practice.ts";
import { sendToUserTool } from "../src/agent/tools/send-to-user.ts";
import { BOOK_CITATION_RULE } from "../src/agent/tools/books.ts";
import { PLAN_NODE_IDS_REMINDER } from "../src/agent/tools/plan.ts";
import { DEMO_ACK, PDF_ACK, RESEARCH_ACK, VISUAL_ACK } from "../src/agent/tools/jobs.ts";
import { NARRATION_BLOCK_REASON, SEND_TO_USER_DELIVERY_RULE } from "../src/agent/narration-guard.ts";
import { problemResult, questionResult } from "../src/agent/tool-execute.ts";
import { localizeTools } from "../src/agent/localize-tools.ts";
import { learnerProfileTool } from "../src/agent/tools/learner-profile.ts";
import { emptyLearnerProfile } from "../src/core/learner-profile.ts";
import {
	COMPACTED_HISTORY_HEADER, CONCLUDE_ACK_TEXT, HANDOFF_TEXT, NEXT_PROBLEM_TEXT, TEACH_CONTINUE_TEXT,
} from "../src/core/contracts/chat.ts";
import { PROBE_DONE_ACK_TEXT } from "../src/core/contracts/probe.ts";
import { buildAbortSteer, buildSubagentSteer } from "../src/core/contracts/jobs.ts";
import { INTERRUPTED_TEXT, newTeachContinueMessage, toLlmMessages, type LhMessage } from "../src/core/native-messages.ts";
import { buildCompactionPrompt } from "../src/core/compaction.ts";
import { germanSideText, germanText, localizeDescription } from "../src/core/german.ts";
import { resolveTutorLanguage } from "../src/core/tutor-language.ts";

const ROOT = path.join(import.meta.dirname, "..");
const sha12 = (file: string) => createHash("sha256").update(fs.readFileSync(file)).digest("hex").slice(0, 12);

function englishFile(segmentPath: string): string {
	return segmentPath === "system-prompt.md"
		? path.join(ROOT, "src", "agent", "system-prompt.md")
		: path.join(ROOT, "src", "agent", "prompts", ...segmentPath.split("/"));
}

describe("the German prompt files follow their English sources", () => {
	const keys = new Set<string>();
	for (const agent of ["prober", "teacher", "practice"] as const) for (const s of listSourceSegments(agent)) keys.add(s.path);
	for (const f of fs.readdirSync(path.join(ROOT, "src", "agent", "prompts", "side-chat")).filter((f) => /^\d+-[\w.-]+\.md$/.test(f))) keys.add(`side-chat/${f}`);

	for (const key of [...keys].sort()) {
		it(`${key} has a German file translated from the current English text`, () => {
			const german = fs.readFileSync(germanFileFor(key), "utf-8");
			const stamp = GERMAN_SOURCE_HEADER.exec(german);
			assert.ok(stamp, `${key}: the German file must start with <!-- de-source: <sha12> -->`);
			assert.equal(stamp[1], sha12(englishFile(key)),
				`${key}: the English file changed since it was translated — update the German file, then its de-source stamp`);
		});
	}
});

describe("composing the German prompt", () => {
	for (const kind of ["prober", "teacher", "practice"] as const) {
		it(`${kind}: German turns compose the German set; English turns are unchanged`, () => {
			const english = composeInstructions(kind);
			assert.equal(composeInstructions(kind, undefined, "en"), english);
			assert.equal(composeInstructions(kind, {}, undefined), english);
			const german = composeInstructions(kind, undefined, "de");
			assert.notEqual(german, english);
			assert.doesNotMatch(german, /de-source/);
			assert.match(german, /Lernende/);
			assert.equal(german.split("\n\n---\n\n").length, english.split("\n\n---\n\n").length);
		});
	}
	it("side questions: German instructions in German, English unchanged", () => {
		const english = composeSideChatInstructions({});
		assert.equal(composeSideChatInstructions({}, "en"), english);
		const german = composeSideChatInstructions({}, "de");
		assert.notEqual(german, english);
		assert.doesNotMatch(german, /de-source/);
	});
});

// The registries the chat agents declare (same contexts the inventory used).
function registries(): AgentTool<any>[] {
	const shelf = { books: [{ id: "bk_1", title: "Book", pageCount: 3 }], offNote: "", search: async () => ({ hits: [] }), read: () => [] };
	const base: any = {
		chatId: "c", chatStore: { getChat: () => null }, jobStore: {}, spawn: () => {}, searchAvailable: () => true,
		bookFigure: () => "", graphStore: {}, sourceSwitches: () => ({}), books: shelf,
		// Fork (owner, 2026-12-12): the plan review adds coverage_review to the teacher.
		planReview: { admit: async () => null, coverage: async () => "" },
		graph: { chatStore: { getChat: () => null }, graphStore: {} }, jobs: { chatId: "c", jobStore: {}, spawn: () => {}, searchAvailable: () => true },
	};
	const sources = { readSourceText: () => "" };
	const bare: any = { ...base, bookFigure: undefined, books: undefined, searchAvailable: () => false, graphStore: sources, graph: { ...base.graph, graphStore: sources } };
	// Fork (owner, 2026-12-04): the learner-profile tool joins every chat agent when the profile is on.
	const out: AgentTool<any>[] = [askUserQuestionTool, sendToUserTool, learnerProfileTool({ read: () => emptyLearnerProfile(), change: () => ({ ok: false, error: "x" }) })];
	for (const ctx of [base, bare]) {
		for (const enabled of [undefined, { explain: true }] as any[]) {
			out.push(...Object.values(createProberTools(ctx, enabled)), ...Object.values(createTeacherTools(ctx, enabled)));
		}
		out.push(...Object.values(practiceTools(ctx)));
	}
	return out;
}

function descriptions(node: unknown, out: string[] = [], seen = new Set<unknown>()): string[] {
	if (!node || typeof node !== "object" || seen.has(node)) return out;
	seen.add(node);
	for (const [key, value] of Object.entries(node)) {
		if (key === "description" && typeof value === "string") out.push(value);
		else descriptions(value, out, seen);
	}
	return out;
}

describe("German tool declarations", () => {
	it("every tool and parameter description the chat agents declare has a German entry", () => {
		const missing = new Set<string>();
		for (const tool of registries()) {
			for (const text of [tool.description, ...descriptions(tool.parameters)]) {
				if (localizeDescription(text) === text) missing.add(`${tool.name}: ${text.slice(0, 90)}`);
			}
		}
		assert.deepEqual([...missing], [], "add these to src/core/german-tool-texts.ts (keyed by the exact English text)");
	});

	it("localizing clones: the English registry is untouched, validation still works, TypeBox symbols survive", () => {
		const tools = registries();
		const beginNode = tools.find((t) => t.name === "begin_node")!;
		const before = JSON.stringify(beginNode.parameters);
		const [german] = localizeTools([beginNode], "de");
		assert.equal(JSON.stringify(beginNode.parameters), before);
		assert.notEqual(german!.description, beginNode.description);
		assert.notEqual(german!.parameters, beginNode.parameters);
		assert.deepEqual(Object.getOwnPropertySymbols(german!.parameters), Object.getOwnPropertySymbols(beginNode.parameters));
		const args = validateToolArguments(german as never, { type: "toolCall", id: "t", name: "begin_node", arguments: { nodeId: "chain-rule" } } as never);
		assert.deepEqual(args, { nodeId: "chain-rule" });
		assert.throws(() => validateToolArguments(german as never, { type: "toolCall", id: "t", name: "begin_node", arguments: {} } as never));
		assert.deepEqual(localizeTools([beginNode], "en"), [beginNode]);
		assert.deepEqual(localizeTools([beginNode], undefined), [beginNode]);
	});

	it("the shelf list in search_books keeps its books, with the fixed text in German", () => {
		const search = registries().find((t) => t.name === "search_books")!;
		const german = localizeDescription(search.description);
		assert.match(german, /^Durchsucht die Bücher/);
		assert.match(german, /Bücher im Regal:\n- bk_1: Book \(3 Seiten\)/);
	});
});

describe("German harness texts", () => {
	const fixed: Record<string, string> = {
		HANDOFF_TEXT, TEACH_CONTINUE_TEXT, NEXT_PROBLEM_TEXT, CONCLUDE_ACK_TEXT, PROBE_DONE_ACK_TEXT, INTERRUPTED_TEXT,
		COMPACTED_HISTORY_HEADER, BOOK_CITATION_RULE, SEND_TO_USER_DELIVERY_RULE, NARRATION_BLOCK_REASON,
		PLAN_NODE_IDS_REMINDER, RESEARCH_ACK, DEMO_ACK, VISUAL_ACK, PDF_ACK,
		questionResult: (questionResult().content[0] as { text: string }).text,
		problemResult: (problemResult().content[0] as { text: string }).text,
	};
	for (const [name, text] of Object.entries(fixed)) {
		it(`${name} has a German twin`, () => {
			const german = germanText(text);
			assert.notEqual(german, text, `${name} changed in English — update src/core/german.ts`);
			assert.equal(german.includes(text), false);
		});
	}

	it("bracket tags the prompts quote stay as they are", () => {
		assert.match(germanText(TEACH_CONTINUE_TEXT), /^\[CONTINUE\] — /);
		assert.match(germanText(NEXT_PROBLEM_TEXT), /^\[NEXT PROBLEM\] — /);
		assert.match(germanText(COMPACTED_HISTORY_HEADER), /^\[SESSION HISTORY COMPACTED\] /);
	});

	it("job dispatch acks and the plan reminder turn German inside their results", () => {
		assert.equal(germanText(`Dispatched (job job_1). ${VISUAL_ACK}`), `Gestartet (Job job_1). ${germanText(VISUAL_ACK)}`);
		const plan = JSON.stringify({ ok: true, nodeIds: ["a"], reminder: PLAN_NODE_IDS_REMINDER });
		assert.match(germanText(plan), /"reminder":"Das sind die Knoten-IDs/);
		assert.match(germanText(plan), /"nodeIds":\["a"\]/);
	});

	it("finished and aborted jobs read German, rebuilt from the steer's details", () => {
		const job = { id: "job_1", kind: "visual" as const, toolCallId: "call_1" };
		const steer = buildSubagentSteer(job, { svg: "<svg/>", notes: "ok" } as never);
		const abort = buildAbortSteer(job);
		const wire = toLlmMessages([steer, abort] as unknown as LhMessage[], "de");
		assert.match((wire[0]!.content as Array<{ text: string }>)[0]!.text, /^Die Abbildung ist gezeichnet/);
		assert.match((wire[1]!.content as Array<{ text: string }>)[0]!.text, /^Der Abbildungs-Job wurde vom Lernenden abgebrochen/);
	});
});

describe("the wire on a German turn", () => {
	const learner = { id: "u1", role: "user", content: "Was ist der Kommutator?", timestamp: 1 } as unknown as LhMessage;
	const call = {
		id: "a1", role: "assistant", content: [{ type: "toolCall", id: "c1", name: "plan_init", arguments: {} }],
		stopReason: "toolUse", api: "x", provider: "x", model: "x", usage: {}, timestamp: 2,
	} as unknown as LhMessage;
	const result = {
		id: "r1", role: "toolResult", toolCallId: "c1", toolName: "plan_init",
		content: [{ type: "text", text: JSON.stringify({ ok: true, nodeIds: ["a"], reminder: PLAN_NODE_IDS_REMINDER }) }],
		isError: false, timestamp: 3,
	} as unknown as LhMessage;
	const records = [learner, call, result, newTeachContinueMessage() as LhMessage];

	it("English turns are byte-identical to before (no language = English)", () => {
		assert.deepEqual(toLlmMessages(records, "en"), toLlmMessages(records));
	});

	it("German turns: harness texts German, the learner's own words untouched, the record untouched", () => {
		const snapshot = JSON.stringify(records);
		const wire = toLlmMessages(records, "de") as Message[];
		assert.equal(JSON.stringify(records), snapshot);
		assert.equal(wire[0]!.content, "Was ist der Kommutator?");
		assert.match((wire[2]!.content as Array<{ text: string }>)[0]!.text, /Das sind die Knoten-IDs/);
		assert.match((wire[3]!.content as Array<{ text: string }>)[0]!.text, /^\[CONTINUE\] — der Lernende/);
	});

	it("an unanswered question's synthesized result is German too", () => {
		const question = {
			id: "a2", role: "assistant", content: [{ type: "toolCall", id: "q1", name: "quiz", arguments: {} }],
			stopReason: "toolUse", api: "x", provider: "x", model: "x", usage: {}, timestamp: 4,
		} as unknown as LhMessage;
		const wire = toLlmMessages([learner, question], "de");
		assert.equal((wire[2]!.content as Array<{ text: string }>)[0]!.text, germanText(INTERRUPTED_TEXT));
	});
});

describe("compaction and side questions in German", () => {
	it("the summarizer is asked in German for a German summary; English unchanged", () => {
		const english = buildCompactionPrompt({ spanText: "[LEARNER] hi", planTreeText: null, kind: "teach" });
		assert.equal(buildCompactionPrompt({ spanText: "[LEARNER] hi", planTreeText: null, kind: "teach", language: "en" }), english);
		const german = buildCompactionPrompt({ spanText: "[LEARNER] hi", planTreeText: "- [done] A (a)", kind: "teach", language: "de" });
		assert.match(german, /Schreib die Zusammenfassung auf Deutsch/);
		assert.match(german, /## Das Verständnis des Lernenden/);
		assert.match(german, /- \[done\] A \(a\)/);
		assert.match(german, /\[LEARNER\] hi$/);
	});

	it("the side helper's lesson labels turn German; the lesson's own text stays", () => {
		const doc = "### Teacher\n\nThe chain rule.\n\n### OPEN question — the learner has not answered it yet (its answer key is hidden from you)\n**Q:** Why?\n\nSide question: warum?";
		const german = germanSideText(doc);
		assert.match(german, /^### Lehrer\n\nThe chain rule\./);
		assert.match(german, /### OPEN-Frage — der Lernende/);
		assert.match(german, /\*\*F:\*\* Why\?/);
		assert.match(german, /Nebenfrage: warum\?$/);
	});
});

describe("the turn's language", () => {
	it("pinned wins; else his own words; else none", () => {
		const de = [{ role: "user", content: "Kannst du mir das bitte erklären, ich verstehe es nicht" }];
		assert.equal(resolveTutorLanguage("en", de), "en");
		assert.equal(resolveTutorLanguage(undefined, de), "de");
		assert.equal(resolveTutorLanguage(undefined, [{ role: "user", content: "Hi" }]), undefined);
	});
});
