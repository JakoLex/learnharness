/**
 * The learner profile (fork, owner 2026-12-04: "Hat der lh ein Memory?
 * Sozusagen bevorzugte Lernmethoden … des Nutzers?"). One short list per
 * account, kept across sessions: the learner's learning preferences and
 * recurring stumbling blocks. The conversation agents (prober, teacher,
 * practice) read it in their system prompt and keep it current through the
 * `learner_profile` tool; the learner sees every change as a line in the
 * chat and edits the list in Settings → Agent → Learner profile.
 *
 * The owner's decisions (2026-12-04): the tutor writes on its own and says
 * so in the chat; only learning preferences and stumbling blocks; prober,
 * teacher and practice read and write; entries only on clear signals (he
 * says it, or the same pattern shows at least twice); the tutor may edit
 * and remove (announced); at most 20 entries; the doctrine wins over the
 * profile.
 *
 * Pure: shapes, sanitizing, the mutations and the prompt block. Storage is
 * src/store/learner-profile.ts; the tool is src/agent/tools/learner-profile.ts.
 */

import type { TutorLanguage } from "./tutor-language.ts";

export const LEARNER_PROFILE_KINDS = ["preference", "stumble"] as const;
export type LearnerProfileKind = (typeof LEARNER_PROFILE_KINDS)[number];

/** Owner 2026-12-04: at most 20 entries, one sentence each. */
export const LEARNER_PROFILE_MAX_ENTRIES = 20;
export const LEARNER_PROFILE_MAX_TEXT = 200;

export interface LearnerProfileEntry {
	/** "p<n>" for a preference, "s<n>" for a stumbling block — never reused. */
	id: string;
	kind: LearnerProfileKind;
	text: string;
	/** Who wrote the current text: the tutor (any conversation agent) or the learner in Settings. */
	source: "tutor" | "learner";
	createdAt: string;
	updatedAt: string;
}

export interface LearnerProfile {
	entries: LearnerProfileEntry[];
	/** The next free number per kind, so a removed id never comes back. */
	next: { p: number; s: number };
}

/** What a session's system prompt carries: the profile as it stood when the
 *  session started (or was last compacted). Frozen so the system prompt — and
 *  with it the prompt cache of the local models — stays the same all session. */
export interface LearnerProfileSnapshot {
	takenAt: string;
	entries: LearnerProfileEntry[];
}

export function emptyLearnerProfile(): LearnerProfile {
	return { entries: [], next: { p: 1, s: 1 } };
}

export function isLearnerProfileKind(value: unknown): value is LearnerProfileKind {
	return typeof value === "string" && (LEARNER_PROFILE_KINDS as readonly string[]).includes(value);
}

const ID_PATTERN = /^([ps])(\d+)$/;

function prefixOf(kind: LearnerProfileKind): "p" | "s" {
	return kind === "preference" ? "p" : "s";
}

/** One line, trimmed, inner whitespace collapsed. */
export function normalizeEntryText(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

function sanitizeEntry(raw: unknown): LearnerProfileEntry | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const r = raw as Record<string, unknown>;
	if (typeof r.id !== "string" || !isLearnerProfileKind(r.kind) || typeof r.text !== "string") return null;
	const match = ID_PATTERN.exec(r.id);
	if (!match || match[1] !== prefixOf(r.kind)) return null;
	const text = normalizeEntryText(r.text).slice(0, LEARNER_PROFILE_MAX_TEXT);
	if (!text) return null;
	const now = new Date(0).toISOString();
	return {
		id: r.id,
		kind: r.kind,
		text,
		source: r.source === "learner" ? "learner" : "tutor",
		createdAt: typeof r.createdAt === "string" ? r.createdAt : now,
		updatedAt: typeof r.updatedAt === "string" ? r.updatedAt : typeof r.createdAt === "string" ? r.createdAt : now,
	};
}

/** Lenient read: bad entries drop, duplicate ids keep the first, the list
 *  is cut at the maximum, and the counters never fall below a used id. */
export function sanitizeLearnerProfile(raw: unknown): LearnerProfile {
	const out = emptyLearnerProfile();
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
	const r = raw as Record<string, unknown>;
	const seen = new Set<string>();
	for (const item of Array.isArray(r.entries) ? r.entries : []) {
		const entry = sanitizeEntry(item);
		if (!entry || seen.has(entry.id)) continue;
		seen.add(entry.id);
		out.entries.push(entry);
		if (out.entries.length >= LEARNER_PROFILE_MAX_ENTRIES) break;
	}
	const next = r.next && typeof r.next === "object" ? (r.next as Record<string, unknown>) : {};
	for (const key of ["p", "s"] as const) {
		const stored = typeof next[key] === "number" && Number.isInteger(next[key]) && (next[key] as number) > 0 ? (next[key] as number) : 1;
		const used = Math.max(0, ...out.entries.map((e) => {
			const m = ID_PATTERN.exec(e.id);
			return m && m[1] === key ? Number(m[2]) : 0;
		}));
		out.next[key] = Math.max(stored, used + 1);
	}
	return out;
}

export type LearnerProfileOp =
	| { action: "add"; kind: LearnerProfileKind; text: string }
	| { action: "edit"; id: string; text: string }
	| { action: "remove"; id: string };

export type LearnerProfileOpResult =
	| { ok: true; profile: LearnerProfile; entry: LearnerProfileEntry; previousText?: string }
	| { ok: false; error: string };

function checkText(text: string): { text: string } | { error: string } {
	const clean = normalizeEntryText(text);
	if (!clean) return { error: "text is empty — one concrete sentence is required." };
	if (clean.length > LEARNER_PROFILE_MAX_TEXT) {
		return { error: `text is ${clean.length} characters; the limit is ${LEARNER_PROFILE_MAX_TEXT}. Say it in one shorter sentence.` };
	}
	return { text: clean };
}

/** Apply one change. Pure: returns the new profile (the input is untouched)
 *  or an error the model (or the settings route) can act on. */
export function applyLearnerProfileOp(
	profile: LearnerProfile,
	op: LearnerProfileOp,
	source: "tutor" | "learner",
	now: string = new Date().toISOString(),
): LearnerProfileOpResult {
	if (op.action === "add") {
		if (!isLearnerProfileKind(op.kind)) return { ok: false, error: 'kind must be "preference" or "stumble".' };
		const checked = checkText(op.text);
		if ("error" in checked) return { ok: false, error: checked.error };
		if (profile.entries.length >= LEARNER_PROFILE_MAX_ENTRIES) {
			return {
				ok: false,
				error: `The profile is full (${LEARNER_PROFILE_MAX_ENTRIES}/${LEARNER_PROFILE_MAX_ENTRIES}). Merge two entries with "edit" or drop one with "remove" first, then add.`,
			};
		}
		const duplicate = profile.entries.find((e) => e.text.toLowerCase() === checked.text.toLowerCase());
		if (duplicate) return { ok: false, error: `Entry ${duplicate.id} already says this. Edit it instead of adding a second one.` };
		const prefix = prefixOf(op.kind);
		const entry: LearnerProfileEntry = { id: `${prefix}${profile.next[prefix]}`, kind: op.kind, text: checked.text, source, createdAt: now, updatedAt: now };
		return {
			ok: true,
			entry,
			profile: { entries: [...profile.entries, entry], next: { ...profile.next, [prefix]: profile.next[prefix] + 1 } },
		};
	}
	const index = profile.entries.findIndex((e) => e.id === op.id);
	if (index < 0) {
		const known = profile.entries.map((e) => e.id);
		return { ok: false, error: `No entry "${op.id}". ${known.length ? `Current ids: ${known.join(", ")}.` : "The profile is empty."}` };
	}
	const current = profile.entries[index]!;
	if (op.action === "remove") {
		return { ok: true, entry: current, profile: { entries: profile.entries.filter((_, i) => i !== index), next: { ...profile.next } } };
	}
	const checked = checkText(op.text);
	if ("error" in checked) return { ok: false, error: checked.error };
	const entry: LearnerProfileEntry = { ...current, text: checked.text, source, updatedAt: now };
	return {
		ok: true,
		entry,
		previousText: current.text,
		profile: { entries: profile.entries.map((e, i) => (i === index ? entry : e)), next: { ...profile.next } },
	};
}

/** The tool result the UI draws as a line in the chat (components/artifacts/learner-profile-line.tsx). */
export interface LearnerProfileToolDetails {
	ok: true;
	action: "add" | "edit" | "remove";
	id: string;
	kind: LearnerProfileKind;
	text: string;
	previousText?: string;
	/** The turn's language, for the line's label ("Gemerkt" / "Noted"). */
	language?: TutorLanguage;
}

// ─── the prompt block ────────────────────────────────────────────────────────

const RULES_EN = [
	"## The learner profile",
	"",
	"What is known about how this learner learns, kept across sessions: their learning preferences and their recurring stumbling blocks. You keep it current with the `learner_profile` tool; the learner sees every change as a line in the chat and can edit the profile in Settings.",
	"",
	"- **Use it.** Let the preferences shape how you teach — the kind of explanation, the pace, what you show. Keep the stumbling blocks in view: check at the step where one typically bites, before it costs them.",
	"- **The doctrine still rules.** The profile shapes HOW you teach; it never switches off a rule of your method (the checks per node, predict before check, …). If the learner wants a rule changed, they say so in the session.",
	"- **Write only on clear signals.** Add an entry when the learner states a preference themselves, or when the same pattern shows at least twice — the same kind of mistake in two answers, the same kind of explanation landing where others did not. A one-off slip is not a stumbling block.",
	"- **One concrete sentence per entry**, in the learner's language, specific enough to act on (\"Mixes up phase and group velocity\", not \"has trouble with waves\"). If an entry already covers it, edit that entry instead of adding a second.",
	"- **Keep it current.** When the learner has cleanly handled a stumbling block at least twice, remove it. When an entry turns out wrong, edit or remove it.",
	"- **Only learning.** Nothing about mood, health, private life or anything else that is not about how they learn.",
	`- **At most ${LEARNER_PROFILE_MAX_ENTRIES} entries.** When the profile is full, merge or remove entries before adding.`,
	"",
	"The list below is the profile as it stood when this session started; your own changes during the session do not update it — their tool results are your record of them.",
].join("\n");

const RULES_DE = [
	"## Das Lernprofil",
	"",
	"Was darüber bekannt ist, wie dieser Lernende lernt, über Sitzungen hinweg aufbewahrt: seine Lernvorlieben und seine wiederkehrenden Stolpersteine. Du hältst es mit dem Tool `learner_profile` aktuell; der Lernende sieht jede Änderung als Zeile im Chat und kann das Profil in den Einstellungen bearbeiten.",
	"",
	"- **Nutze es.** Lass die Vorlieben prägen, wie du lehrst — die Art der Erklärung, das Tempo, was du zeigst. Behalte die Stolpersteine im Blick: Prüfe an dem Schritt, an dem einer typischerweise zuschlägt, bevor er ihn etwas kostet.",
	"- **Die Doktrin gilt weiter.** Das Profil prägt, WIE du lehrst; es schaltet nie eine Regel deiner Methode ab (die Checks pro Knoten, Vorhersage vor Check, …). Will der Lernende eine Regel geändert haben, sagt er das in der Sitzung.",
	"- **Schreib nur bei klaren Signalen.** Lege einen Eintrag an, wenn der Lernende eine Vorliebe selbst äußert oder wenn dasselbe Muster mindestens zweimal auftritt — dieselbe Art Fehler in zwei Antworten, dieselbe Art Erklärung, die ankommt, wo andere es nicht taten. Ein einmaliger Ausrutscher ist kein Stolperstein.",
	"- **Ein konkreter Satz pro Eintrag**, in der Sprache des Lernenden, konkret genug, um danach zu handeln („Verwechselt Phasen- und Gruppengeschwindigkeit“, nicht „hat Probleme mit Wellen“). Deckt ein Eintrag es schon ab, ändere diesen, statt einen zweiten anzulegen.",
	"- **Halte es aktuell.** Hat der Lernende einen Stolperstein mindestens zweimal sauber gemeistert, entferne ihn. Erweist sich ein Eintrag als falsch, ändere oder entferne ihn.",
	"- **Nur Lernen.** Nichts über Stimmung, Gesundheit, Privatleben oder sonst etwas, das nicht damit zu tun hat, wie er lernt.",
	`- **Höchstens ${LEARNER_PROFILE_MAX_ENTRIES} Einträge.** Ist das Profil voll, führe Einträge zusammen oder entferne welche, bevor du neue anlegst.`,
	"",
	"Die Liste unten ist das Profil, wie es beim Start dieser Sitzung stand; deine eigenen Änderungen während der Sitzung aktualisieren sie nicht — ihre Tool-Ergebnisse sind dein Nachweis dafür.",
].join("\n");

const LABELS = {
	en: { preferences: "Learning preferences:", stumbles: "Stumbling blocks:", none: "- (none yet)" },
	de: { preferences: "Lernvorlieben:", stumbles: "Stolpersteine:", none: "- (noch keine)" },
} as const;

/** The system-prompt block: the rules, then the snapshot's entries by kind
 *  with their ids (the tool edits and removes by id). German on German turns. */
export function learnerProfileBlock(entries: readonly LearnerProfileEntry[], language?: TutorLanguage): string {
	const de = language === "de";
	const labels = de ? LABELS.de : LABELS.en;
	const list = (kind: LearnerProfileKind) => {
		const rows = entries.filter((e) => e.kind === kind).map((e) => `- [${e.id}] ${e.text}`);
		return rows.length ? rows.join("\n") : labels.none;
	};
	return [
		de ? RULES_DE : RULES_EN,
		"",
		labels.preferences,
		list("preference"),
		"",
		labels.stumbles,
		list("stumble"),
	].join("\n");
}

// ─── the session's snapshot ──────────────────────────────────────────────────

/** The snapshot this session's prompt carries: the stored one, else a fresh
 *  one taken now and saved on the record (first turn with the profile on, or
 *  the first turn after a compaction dropped it). */
export function sessionLearnerProfileSnapshot(
	chatStore: Pick<import("./ports.ts").ChatStore, "getChat" | "saveLearnerProfileSnapshot">,
	chatId: string,
	read: () => LearnerProfile,
	now: string = new Date().toISOString(),
): LearnerProfileSnapshot {
	const stored = chatStore.getChat(chatId)?.learnerProfile;
	if (stored && Array.isArray(stored.entries)) return stored;
	const snapshot: LearnerProfileSnapshot = { takenAt: now, entries: read().entries };
	try {
		chatStore.saveLearnerProfileSnapshot(chatId, snapshot);
	} catch (err) {
		// A failed save only means the next turn takes the snapshot again.
		console.error(`[chat ${chatId}] learner-profile snapshot not saved:`, err);
	}
	return snapshot;
}
