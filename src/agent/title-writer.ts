/**
 * The title writer (fork, owner 2026-12-12): a session is named after its
 * first reply, and a teaching session once more when its plan stands. The
 * cheap slot writes the title, thinking off unless overridden
 * (server/chat-titles.ts runs it; the owner's decisions are there).
 *
 * This module is the pure part plus the model call: what the writer reads
 * from a record, its prompt, and the cleanup of what it answers.
 */
import type { ChatRecord } from "../core/contracts.ts";
import { citationsToReadableText } from "../core/citations.ts";
import { TITLE_MAX_CHARS, titleFromPrompt } from "../core/contracts.ts";
import type { LhMessage } from "../core/native-messages.ts";
import type { PiEngine } from "./models.ts";
import { planScope } from "./plan-review.ts";
import { runSubagent } from "./subagents/pi-run.ts";

export type TitleStage = "reply" | "plan";

export interface TitleMaterial {
	stage: TitleStage;
	practice: boolean;
	/** The learner's first message. */
	request: string;
	/** What the tutor said and asked in its first reply. */
	reply: string;
	/** Plan stage: the agreed scope (scope answers + the probe's summary). */
	scope?: string;
	/** Plan stage: the plan's node titles, in order. */
	nodes?: string[];
}

/** The writer's ceiling — shorter than the store's 72-character cut. */
export const TITLE_TARGET_CHARS = 60;

const REQUEST_CHARS = 1500;
const REPLY_CHARS = 2000;
const SCOPE_CHARS = 1500;
const MAX_NODES = 30;
/** String arguments of a tutor's tool call that carry what the learner sees. */
const VISIBLE_ARGS = ["question", "prompt", "text", "statement", "title"];

type Block = { type: string; text?: string; name?: string; arguments?: Record<string, unknown> };
type Msg = { role: string; content?: string | Block[] };

function clip(text: string, max: number): string {
	const one = text.replace(/\s+/g, " ").trim();
	return one.length <= max ? one : `${one.slice(0, max)}…`;
}

function userText(m: Msg): string {
	if (typeof m.content === "string") return m.content;
	return (m.content ?? []).filter((b) => b.type === "text" && typeof b.text === "string").map((b) => b.text!).join("\n");
}

/** The first learner message and the tutor's first reply (its text and
 *  the visible parts of its tool calls, up to the learner's next message).
 *  `reply` is empty while the tutor has not answered yet. */
export function firstExchange(messages: readonly LhMessage[]): { request: string; reply: string } {
	const msgs = messages as readonly Msg[];
	const first = msgs.findIndex((m) => m.role === "user");
	if (first === -1) return { request: "", reply: "" };
	const request = clip(citationsToReadableText(userText(msgs[first]!)), REQUEST_CHARS);
	const parts: string[] = [];
	for (let i = first + 1; i < msgs.length; i++) {
		const m = msgs[i]!;
		if (m.role === "user") break;
		if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
		for (const b of m.content) {
			if (b.type === "text" && b.text?.trim()) parts.push(b.text);
			if (b.type === "toolCall" && b.arguments) {
				for (const key of VISIBLE_ARGS) {
					const v = b.arguments[key];
					if (typeof v === "string" && v.trim()) parts.push(v);
				}
			}
		}
	}
	return { request, reply: clip(parts.join("\n"), REPLY_CHARS) };
}

/** What the writer reads for this stage; null when there is nothing to
 *  name yet (no reply; no plan for the plan stage). */
export function titleMaterial(record: Pick<ChatRecord, "messages" | "kind" | "tree">, stage: TitleStage): TitleMaterial | null {
	const { request, reply } = firstExchange(record.messages);
	const practice = record.kind === "practice";
	if (stage === "reply") return reply ? { stage, practice, request, reply } : null;
	const nodes = (record.tree?.nodes ?? []).map((n) => n.title?.trim()).filter((t): t is string => !!t).slice(0, MAX_NODES);
	if (nodes.length === 0) return null;
	const scope = planScope(record.messages);
	const scopeText = [scope.agreedScope ?? "", ...scope.scopeAnswers].filter(Boolean).join("\n");
	return { stage, practice, request, reply, nodes, ...(scopeText ? { scope: clip(scopeText, SCOPE_CHARS) } : {}) };
}

export const TITLE_SYSTEM_PROMPT = `You name learning sessions in a tutoring app. Write ONE title for the session described below.

- At most ${TITLE_TARGET_CHARS} characters, ideally 3 to 7 words.
- Name the subject being learned, as specific as the material allows: book, chapter, topic. Never restate the request ("Teach me …", "Bring mir … bei", "Help with …").
- Write it in the language the learner writes in.
- No quotes, no emoji, no markdown, no trailing period. Answer with the title only.`;

export function titlePrompt(m: TitleMaterial): string {
	const lines = [`Session: ${m.practice ? "practice (the learner solves problems)" : "teaching"}`, "", "The learner's first message:", m.request || "(none)"];
	if (m.reply) lines.push("", "The tutor's first reply:", m.reply);
	if (m.stage === "plan") {
		if (m.scope) lines.push("", "The agreed scope:", m.scope);
		lines.push("", "The lesson plan (its steps):", ...(m.nodes ?? []).map((n) => `- ${n}`));
		lines.push("", "Name the session after what the plan covers.");
	}
	return lines.join("\n");
}

/** The model's answer → a title, or "" when nothing usable is left. */
export function cleanTitle(raw: string): string {
	const line = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").split("\n").map((l) => l.trim()).find((l) => l.length > 0) ?? "";
	let t = line
		.replace(/^#+\s*/, "")
		.replace(/^(?:title|titel)\s*:\s*/i, "")
		.replace(/[*_`]/g, "")
		.trim();
	// Wrapping quotes, possibly nested ("„…“", "«…»", "'…'"), and a
	// trailing period inside or outside them.
	for (let i = 0; i < 4; i++) {
		const next = t.replace(/^["'„“”‚‘’«»‹›]+|["'„“”‚‘’«»‹›]+$/g, "").replace(/[.。]+$/, "").trim();
		if (next === t) break;
		t = next;
	}
	t = t.replace(/\s+/g, " ").trim();
	return t.length > TITLE_MAX_CHARS ? titleFromPrompt(t) : t;
}

export type TitleWriter = (material: TitleMaterial, signal?: AbortSignal) => Promise<string>;

/** The model-backed writer: one plain completion, no tools. */
export function createModelTitleWriter(opts: { engine: () => PiEngine | undefined; chatId?: string }): TitleWriter {
	return async (material, signal) => {
		const engine = opts.engine();
		if (!engine) throw new Error("no model configured for the title writer");
		const { text } = await runSubagent([], {
			role: "titleWriter",
			engine,
			systemPrompt: TITLE_SYSTEM_PROMPT,
			prompt: titlePrompt(material),
			maxTurns: 1,
			abortSignal: signal,
			bypassWorkerRequestAdmission: true,
			...(opts.chatId ? { chatId: opts.chatId } : {}),
		});
		return cleanTitle(text);
	};
}
