/**
 * The tutor-language line (fork, owner): Qwen on NInfer wrote English chat
 * text to German learners although the shared voice prompt asks for the
 * learner's language. The system prompt sits at the far end of a long
 * context; the line below rides on the LAST message of every model call of
 * the conversation agents (prober, teacher, practice), where the model reads
 * it right before it writes, and it stays on that message in later calls
 * (an append-only prefix). It is wire-only: never stored in the record,
 * never shown in the transcript.
 *
 * The language comes from the account setting `agent.tutorLanguage`
 * ("de" | "en"); absent = automatic, which recognizes German or English from
 * the learner's own typed messages and otherwise names no language.
 */

import type { Message } from "@earendil-works/pi-ai";

/** The languages the setting can pin (absent = automatic). */
export const TUTOR_LANGUAGES = ["de", "en"] as const;
export type TutorLanguage = (typeof TUTOR_LANGUAGES)[number];

export function isTutorLanguage(value: unknown): value is TutorLanguage {
	return typeof value === "string" && (TUTOR_LANGUAGES as readonly string[]).includes(value);
}

/** The three lines, worded as the owner approved them. */
export const TUTOR_LANGUAGE_LINES = {
	de: "[LH] Sprache: Deutsch. Alles, was der Lernende liest – Chattext, Fragen, Optionen, Erklärungen, Plan-Knoten –, schreibst du auf Deutsch, auch wenn du auf Englisch denkst und Systemnachrichten Englisch sind.",
	en: "[LH] Language: English. Everything the learner reads — chat text, questions, options, explanations, plan nodes — is in English.",
	unknown: "[LH] Language: write everything the learner reads in the language the learner writes in.",
} as const;

// Function words only one of the two languages uses. Words both share in
// spelling ("in", "an", "so", "also", "will", "die") are left out, and so
// are single letters ("a", "i"), which math text uses as symbols. "was"
// counts as German: German "was" (what) is everywhere in a learner's
// requests, English "was" rarely.
const GERMAN_WORDS = new Set([
	"der", "das", "und", "ist", "nicht", "ich", "du", "mit", "bitte", "kannst", "kann", "ein", "eine", "einen",
	"zu", "auf", "für", "hab", "habe", "wie", "warum", "wo", "noch", "auch", "aber", "oder", "sind", "wir",
	"mich", "mir", "dir", "dich", "den", "dem", "des", "im", "zum", "zur", "vom", "über", "nur", "schon",
	"jetzt", "mal", "hilf", "diese", "dieser", "dieses", "was", "weiß", "ja", "nein", "danke",
]);
const ENGLISH_WORDS = new Set([
	"the", "and", "is", "not", "you", "with", "please", "can", "to", "on", "for", "have", "how",
	"what", "why", "where", "but", "or", "are", "we", "me", "my", "your", "this", "that", "it", "of", "help",
	"thanks", "yes", "no", "don't", "i'm", "it's",
]);

/** German or English from the learner's own words, or undefined when the
 *  evidence is thin or mixed (fewer than two hits, or no 2:1 majority). */
export function detectLearnerLanguage(texts: readonly string[]): TutorLanguage | undefined {
	let de = 0;
	let en = 0;
	for (const text of texts) {
		for (const raw of text.toLowerCase().split(/[^\p{L}']+/u)) {
			if (!raw) continue;
			if (GERMAN_WORDS.has(raw) || /[äöüß]/.test(raw)) de++;
			else if (ENGLISH_WORDS.has(raw)) en++;
		}
	}
	if (de >= 2 && de >= 2 * en) return "de";
	if (en >= 2 && en >= 2 * de) return "en";
	return undefined;
}

/** The text of the learner's own typed messages (role "user") — markers,
 *  tool results and the harness's custom messages are not his words. */
export function learnerTypedTexts(messages: readonly unknown[]): string[] {
	const out: string[] = [];
	for (const message of messages) {
		const m = message as { role?: unknown; content?: unknown };
		if (m.role !== "user") continue;
		if (typeof m.content === "string") out.push(m.content);
		else if (Array.isArray(m.content)) {
			for (const part of m.content as Array<{ type?: unknown; text?: unknown }>) {
				if (part?.type === "text" && typeof part.text === "string") out.push(part.text);
			}
		}
	}
	return out;
}

/** This turn's language: the pinned one, else the one the learner's own
 *  typed messages show, else undefined (not recognized yet). The German
 *  prompt set (fork, owner 2026-11-29: prompts, tool texts, harness texts
 *  and compaction in German) follows this exact rule, so line and prompts
 *  never disagree. */
export function resolveTutorLanguage(setting: TutorLanguage | undefined, messages: readonly unknown[]): TutorLanguage | undefined {
	return setting ?? detectLearnerLanguage(learnerTypedTexts(messages));
}

/** The line for one language: the pinned or recognized language's line,
 *  else the line that names no language. */
export function languageLine(language: TutorLanguage | undefined): string {
	return language ? TUTOR_LANGUAGE_LINES[language] : TUTOR_LANGUAGE_LINES.unknown;
}

/** The line for this session: the pinned language's line, else the
 *  recognized one, else the line that names no language. */
export function tutorLanguageLine(setting: TutorLanguage | undefined, messages: readonly unknown[]): string {
	return languageLine(resolveTutorLanguage(setting, messages));
}

function withLine(message: Message, line: string): Message {
	if (message.role === "user") {
		const content = typeof message.content === "string"
			? `${message.content}\n\n${line}`
			: [...message.content, { type: "text" as const, text: `\n\n${line}` }];
		return { ...message, content } as Message;
	}
	if (message.role === "toolResult") {
		return { ...message, content: [...message.content, { type: "text" as const, text: `\n${line}` }] } as Message;
	}
	return message;
}

/**
 * Append the line to every learner (user) or tool-result message that was
 * the tail of a model call: the last message, and each one an assistant
 * reply follows. A message keeps its line after the call it ended, so
 * earlier context never changes between calls — prompt caches and the
 * subscription bridges rely on an append-only prefix (owner's choice: a
 * few tokens per call over re-processing the tail). Returns a new array —
 * the record and the input are never touched — and never throws (it runs
 * inside pi's convertToLlm, which must not throw).
 */
export function appendLanguageLine(messages: Message[], line: string): Message[] {
	try {
		if (!line || messages.length === 0) return messages;
		return messages.map((message, i) =>
			i === messages.length - 1 || messages[i + 1]!.role === "assistant" ? withLine(message, line) : message);
	} catch {
		return messages;
	}
}
