/**
 * The learner profile on disk (fork, owner 2026-12-04): `learner-profile.json`
 * in the account's root, beside settings.json (config.learnerProfileFile).
 * Read lenient (core/learner-profile.ts sanitizeLearnerProfile), written
 * atomically. Every change is one synchronous read-modify-write, so the
 * tool and the settings route never lose each other's edits.
 */

import fs from "node:fs";
import path from "node:path";
import { learnerProfileFile } from "../../config.ts";
import {
	applyLearnerProfileOp,
	emptyLearnerProfile,
	sanitizeLearnerProfile,
	type LearnerProfile,
	type LearnerProfileOp,
	type LearnerProfileOpResult,
} from "../core/learner-profile.ts";
import { writeFileAtomicSync } from "./atomic-write.ts";

export function readLearnerProfile(): LearnerProfile {
	let raw: string;
	try {
		raw = fs.readFileSync(/* turbopackIgnore: true */ learnerProfileFile(), "utf-8");
	} catch {
		return emptyLearnerProfile();
	}
	try {
		return sanitizeLearnerProfile(JSON.parse(raw));
	} catch {
		console.error("[learner-profile] unreadable profile file — treated as empty until the next write");
		return emptyLearnerProfile();
	}
}

/** Apply one change and persist it; nothing is written on an error. */
export function changeLearnerProfile(op: LearnerProfileOp, source: "tutor" | "learner"): LearnerProfileOpResult {
	const result = applyLearnerProfileOp(readLearnerProfile(), op, source);
	if (!result.ok) return result;
	const file = learnerProfileFile();
	fs.mkdirSync(path.dirname(file), { recursive: true });
	writeFileAtomicSync(file, `${JSON.stringify(result.profile, null, "\t")}\n`);
	return result;
}

/** What the agent layer needs (it never imports store adapters directly). */
export const learnerProfileStore = { read: readLearnerProfile, change: changeLearnerProfile };
