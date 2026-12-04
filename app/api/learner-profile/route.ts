/**
 * /api/learner-profile — the account's learner profile (fork, owner
 * 2026-12-04 — core/learner-profile.ts), for Settings → Agent → Learner
 * profile. User-level (no project): one profile per account.
 *
 *   GET  → 200 {profile: {entries}, max, maxText}
 *   POST {action: "add", kind, text} | {action: "edit", id, text} |
 *        {action: "remove", id}
 *        → 200 {profile: {entries}} or 400 {error}
 *
 * Changes made here are the learner's (source "learner"); they reach the
 * tutors from the next session on (the running session keeps its snapshot).
 */

import { scoped, readLearnerProfile, changeLearnerProfile } from "@/src/server";
import {
	isLearnerProfileKind,
	LEARNER_PROFILE_MAX_ENTRIES,
	LEARNER_PROFILE_MAX_TEXT,
	type LearnerProfileOp,
} from "@/src/core";

export const dynamic = "force-dynamic";

async function GETHandler() {
	return Response.json({
		profile: { entries: readLearnerProfile().entries },
		max: LEARNER_PROFILE_MAX_ENTRIES,
		maxText: LEARNER_PROFILE_MAX_TEXT,
	});
}

function parseOp(body: unknown): LearnerProfileOp | string {
	if (!body || typeof body !== "object" || Array.isArray(body)) return "body must be an object";
	const b = body as Record<string, unknown>;
	if (b.action === "add") {
		if (!isLearnerProfileKind(b.kind)) return 'kind must be "preference" or "stumble"';
		if (typeof b.text !== "string") return "text must be a string";
		return { action: "add", kind: b.kind, text: b.text };
	}
	if (b.action === "edit") {
		if (typeof b.id !== "string" || typeof b.text !== "string") return "edit needs id and text strings";
		return { action: "edit", id: b.id, text: b.text };
	}
	if (b.action === "remove") {
		if (typeof b.id !== "string") return "remove needs an id string";
		return { action: "remove", id: b.id };
	}
	return 'action must be "add", "edit" or "remove"';
}

async function POSTHandler(request: Request) {
	const op = parseOp(await request.json().catch(() => null));
	if (typeof op === "string") return Response.json({ error: op }, { status: 400 });
	const result = changeLearnerProfile(op, "learner");
	if (!result.ok) return Response.json({ error: result.error }, { status: 400 });
	return Response.json({ profile: { entries: result.profile.entries } });
}

export const GET = scoped(GETHandler, { project: "none" });
export const POST = scoped(POSTHandler, { project: "none" });
