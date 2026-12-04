import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { serverExecute } from "../tool-execute.ts";
import {
	LEARNER_PROFILE_MAX_ENTRIES,
	LEARNER_PROFILE_MAX_TEXT,
	type LearnerProfile,
	type LearnerProfileOp,
	type LearnerProfileOpResult,
	type LearnerProfileToolDetails,
} from "../../core/learner-profile.ts";
import type { TutorLanguage } from "../../core/tutor-language.ts";

/**
 * learner_profile (fork, owner 2026-12-04): the conversation agents keep the
 * account's learner profile current — add, edit or remove one entry per
 * call. The system prompt carries the rules and the profile as it stood at
 * session start (core/learner-profile.ts learnerProfileBlock). An accepted
 * change draws one line in the chat ("Gemerkt: …"); a refusal is the
 * agent's bookkeeping and stays invisible — it retries.
 */

export const LEARNER_PROFILE_TOOL = "learner_profile";

const learnerProfileInput = Type.Object({
	action: Type.Union([Type.Literal("add"), Type.Literal("edit"), Type.Literal("remove")], {
		description: "add a new entry, edit an existing entry's text, or remove an entry.",
	}),
	kind: Type.Optional(Type.Union([Type.Literal("preference"), Type.Literal("stumble")], {
		description: "For add: \"preference\" (how the learner learns best) or \"stumble\" (a recurring mistake or misconception).",
	})),
	id: Type.Optional(Type.String({
		description: "For edit and remove: the entry's id as the profile lists it (e.g. \"p2\", \"s1\").",
	})),
	text: Type.Optional(Type.String({
		description: `For add and edit: the entry — one concrete sentence in the learner's language, at most ${LEARNER_PROFILE_MAX_TEXT} characters.`,
	})),
});

/** The store seam (src/store/learner-profile.ts in production; tests fake it). */
export interface LearnerProfilePort {
	read(): LearnerProfile;
	change(op: LearnerProfileOp, source: "tutor" | "learner"): LearnerProfileOpResult;
}

export function learnerProfileTool(port: LearnerProfilePort, language?: TutorLanguage): AgentTool<typeof learnerProfileInput> {
	return {
		name: LEARNER_PROFILE_TOOL,
		label: LEARNER_PROFILE_TOOL,
		description:
			"Keep the learner profile current: add an entry (a learning preference or a recurring stumbling block), edit one, or remove one. " +
			"Follow the profile rules in your system prompt — clear signals only, one concrete sentence per entry, " +
			`at most ${LEARNER_PROFILE_MAX_ENTRIES} entries. The learner sees each change as a line in the chat. ` +
			"It asks nothing and does not end your turn: carry on right after it.",
		parameters: learnerProfileInput,
		execute: serverExecute(LEARNER_PROFILE_TOOL, learnerProfileInput, async (input) => {
			let op: LearnerProfileOp;
			if (input.action === "add") {
				if (!input.kind) return { ok: false, error: 'add needs kind: "preference" or "stumble".' };
				if (input.text === undefined) return { ok: false, error: "add needs text." };
				op = { action: "add", kind: input.kind, text: input.text };
			} else if (input.action === "edit") {
				if (!input.id || input.text === undefined) return { ok: false, error: "edit needs id and text." };
				op = { action: "edit", id: input.id, text: input.text };
			} else {
				if (!input.id) return { ok: false, error: "remove needs id." };
				op = { action: "remove", id: input.id };
			}
			const result = port.change(op, "tutor");
			if (!result.ok) return { ok: false, error: result.error };
			const details: LearnerProfileToolDetails = {
				ok: true,
				action: op.action,
				id: result.entry.id,
				kind: result.entry.kind,
				text: result.entry.text,
				...(result.previousText !== undefined ? { previousText: result.previousText } : {}),
				...(language ? { language } : {}),
			};
			return {
				text: JSON.stringify({ ok: true, id: result.entry.id, entries: `${result.profile.entries.length}/${LEARNER_PROFILE_MAX_ENTRIES}` }),
				details,
			};
		}),
	};
}
