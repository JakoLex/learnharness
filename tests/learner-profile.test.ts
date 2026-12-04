/**
 * The learner profile (fork, owner 2026-12-04): core/learner-profile.ts (the
 * pure shapes, mutations and prompt block), store/learner-profile.ts (the
 * file), the learner_profile tool, the agent wiring (prompt block + tool),
 * the per-session snapshot and the settings switch. Uses a fresh isolated
 * HOME/data/auth before importing any store or config.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { after, describe, it } from "node:test";

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lh-learner-profile-"));
process.env.HOME = path.join(directory, "home");
process.env.LH_DATA_DIR = path.join(directory, "data");
process.env.LH_AUTH_FILE = path.join(directory, "auth.json");
fs.mkdirSync(process.env.HOME, { recursive: true });
fs.mkdirSync(process.env.LH_DATA_DIR, { recursive: true });
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}");

const { learnerProfileFile } = await import("../config.ts");
const core = await import("../src/core/learner-profile.ts");
const { readLearnerProfile, changeLearnerProfile, learnerProfileStore } = await import("../src/store/learner-profile.ts");
const { learnerProfileTool, LEARNER_PROFILE_TOOL } = await import("../src/agent/tools/learner-profile.ts");
const { createTeacherAgent, createProberAgent, CONVERSATION_TOOL_NAMES } = await import("../src/agent/teacher-agent.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { jobStore } = await import("../src/store/jobs.ts");
const { sanitizeUserSettings } = await import("../src/core/settings.ts");
const { resolveSettings, learnerProfileEnabled } = await import("../src/core/settings-resolution.ts");
const { parseAgentSettingsBody } = await import("../src/server/settings-body.ts");
const { createFauxCore } = await import("@earendil-works/pi-ai");

after(() => fs.rmSync(directory, { recursive: true, force: true }));

const {
	applyLearnerProfileOp, emptyLearnerProfile, sanitizeLearnerProfile, learnerProfileBlock, sessionLearnerProfileSnapshot,
	LEARNER_PROFILE_MAX_ENTRIES, LEARNER_PROFILE_MAX_TEXT,
} = core;

function must<T extends { ok: boolean }>(result: T): Extract<T, { ok: true }> {
	assert.ok(result.ok, JSON.stringify(result));
	return result as Extract<T, { ok: true }>;
}

function engine() {
	const faux = createFauxCore({});
	return { model: faux.getModel(), streamFn: faux.streamSimple };
}

describe("applyLearnerProfileOp (pure)", () => {
	it("adds with per-kind ids, edits, removes — and a removed id never comes back", () => {
		let p = emptyLearnerProfile();
		const a = must(applyLearnerProfileOp(p, { action: "add", kind: "preference", text: "  Derivation   before formula " }, "tutor", "t1"));
		assert.equal(a.entry.id, "p1");
		assert.equal(a.entry.text, "Derivation before formula", "whitespace collapsed");
		p = a.profile;
		p = must(applyLearnerProfileOp(p, { action: "add", kind: "stumble", text: "Sign errors in work integrals" }, "tutor")).profile;
		assert.deepEqual(p.entries.map((e) => e.id), ["p1", "s1"]);
		const edited = must(applyLearnerProfileOp(p, { action: "edit", id: "s1", text: "Drops the sign in W = −ΔU" }, "learner", "t2"));
		assert.equal(edited.previousText, "Sign errors in work integrals");
		assert.equal(edited.entry.source, "learner");
		assert.equal(edited.entry.updatedAt, "t2");
		p = must(applyLearnerProfileOp(edited.profile, { action: "remove", id: "p1" }, "tutor")).profile;
		p = must(applyLearnerProfileOp(p, { action: "add", kind: "preference", text: "Pictures help" }, "tutor")).profile;
		assert.deepEqual(p.entries.map((e) => e.id), ["s1", "p2"], "p1 is not reused");
	});

	it("refuses: full profile, too long, empty, duplicate, unknown id — and never mutates the input", () => {
		let p = emptyLearnerProfile();
		for (let i = 0; i < LEARNER_PROFILE_MAX_ENTRIES; i++) {
			p = must(applyLearnerProfileOp(p, { action: "add", kind: i % 2 ? "stumble" : "preference", text: `Entry ${i}` }, "tutor")).profile;
		}
		const before = JSON.stringify(p);
		const full = applyLearnerProfileOp(p, { action: "add", kind: "preference", text: "One more" }, "tutor");
		assert.equal(full.ok, false);
		assert.match((full as { error: string }).error, /full \(20\/20\).*edit.*remove/);
		assert.equal(JSON.stringify(p), before);
		const fresh = emptyLearnerProfile();
		assert.equal(applyLearnerProfileOp(fresh, { action: "add", kind: "preference", text: "x".repeat(LEARNER_PROFILE_MAX_TEXT + 1) }, "tutor").ok, false);
		assert.equal(applyLearnerProfileOp(fresh, { action: "add", kind: "preference", text: "   " }, "tutor").ok, false);
		const one = must(applyLearnerProfileOp(fresh, { action: "add", kind: "preference", text: "Pictures help" }, "tutor")).profile;
		const dup = applyLearnerProfileOp(one, { action: "add", kind: "stumble", text: "pictures HELP" }, "tutor");
		assert.match((dup as { error: string }).error, /p1 already says this/);
		const unknown = applyLearnerProfileOp(one, { action: "remove", id: "s9" }, "tutor");
		assert.match((unknown as { error: string }).error, /No entry "s9".*p1/);
	});

	it("sanitizes a damaged file leniently and keeps the counters above every used id", () => {
		const p = sanitizeLearnerProfile({
			entries: [
				{ id: "p3", kind: "preference", text: "Keep it short", source: "learner", createdAt: "a", updatedAt: "b" },
				{ id: "s1", kind: "preference", text: "wrong prefix for its kind" },
				{ id: "p3", kind: "preference", text: "duplicate id" },
				{ id: "s2", kind: "stumble", text: "" },
				"garbage",
				{ id: "s7", kind: "stumble", text: "Mixes up phase and group velocity" },
			],
			next: { p: 1, s: "x" },
		});
		assert.deepEqual(p.entries.map((e) => e.id), ["p3", "s7"]);
		assert.deepEqual(p.next, { p: 4, s: 8 });
		assert.equal(p.entries[1]!.source, "tutor", "absent source reads as tutor");
		assert.deepEqual(sanitizeLearnerProfile(null), emptyLearnerProfile());
	});
});

describe("learnerProfileBlock", () => {
	const entries = [
		{ id: "p1", kind: "preference" as const, text: "Derivation before formula", source: "tutor" as const, createdAt: "", updatedAt: "" },
		{ id: "s2", kind: "stumble" as const, text: "Drops signs", source: "learner" as const, createdAt: "", updatedAt: "" },
	];
	it("English: rules first (the doctrine wins), then the entries by kind with their ids", () => {
		const block = learnerProfileBlock(entries);
		assert.match(block, /^## The learner profile/);
		assert.match(block, /The doctrine still rules/);
		assert.match(block, /at least twice/);
		assert.match(block, /Learning preferences:\n- \[p1\] Derivation before formula\n\nStumbling blocks:\n- \[s2\] Drops signs$/);
	});
	it("German turns get the German rules and labels; an empty profile says so", () => {
		const block = learnerProfileBlock([], "de");
		assert.match(block, /^## Das Lernprofil/);
		assert.match(block, /Die Doktrin gilt weiter/);
		assert.match(block, /Lernvorlieben:\n- \(noch keine\)\n\nStolpersteine:\n- \(noch keine\)$/);
		assert.match(learnerProfileBlock([]), /Learning preferences:\n- \(none yet\)/);
	});
});

describe("the profile file (store)", () => {
	it("absent file = empty profile; a change persists; a refused change writes nothing", () => {
		fs.rmSync(learnerProfileFile(), { force: true });
		assert.deepEqual(readLearnerProfile(), emptyLearnerProfile());
		must(changeLearnerProfile({ action: "add", kind: "stumble", text: "Confuses torque and force" }, "learner"));
		assert.deepEqual(readLearnerProfile().entries.map((e) => [e.id, e.source]), [["s1", "learner"]]);
		const before = fs.readFileSync(learnerProfileFile(), "utf-8");
		assert.equal(changeLearnerProfile({ action: "remove", id: "p1" }, "tutor").ok, false);
		assert.equal(fs.readFileSync(learnerProfileFile(), "utf-8"), before);
		fs.writeFileSync(learnerProfileFile(), "{not json");
		assert.deepEqual(readLearnerProfile(), emptyLearnerProfile(), "unreadable = empty, never a throw");
		fs.rmSync(learnerProfileFile(), { force: true });
	});
});

describe("the learner_profile tool", () => {
	it("accepted calls return the line's details (with the turn's language); refusals are plain ok:false", async () => {
		fs.rmSync(learnerProfileFile(), { force: true });
		const tool = learnerProfileTool(learnerProfileStore, "de");
		const added = await tool.execute("c1", { action: "add", kind: "preference", text: "Bilder helfen" } as never);
		assert.deepEqual(added.details, { ok: true, action: "add", id: "p1", kind: "preference", text: "Bilder helfen", language: "de" });
		assert.match((added.content[0] as { text: string }).text, /"entries":"1\/20"/);
		const edited = await tool.execute("c2", { action: "edit", id: "p1", text: "Skizzen helfen" } as never);
		assert.equal((edited.details as { previousText?: string }).previousText, "Bilder helfen");
		const removed = await tool.execute("c3", { action: "remove", id: "p1" } as never);
		assert.equal((removed.details as { action: string }).action, "remove");
		const missingKind = await tool.execute("c4", { action: "add", text: "x" } as never);
		assert.deepEqual(missingKind.details, { ok: false, error: 'add needs kind: "preference" or "stumble".' });
		const unknown = await tool.execute("c5", { action: "remove", id: "p1" } as never);
		assert.equal((unknown.details as { ok: boolean }).ok, false);
		assert.ok((CONVERSATION_TOOL_NAMES as readonly string[]).includes(LEARNER_PROFILE_TOOL));
		fs.rmSync(learnerProfileFile(), { force: true });
	});
});

describe("agent wiring", () => {
	const snapshot = [{ id: "s1", kind: "stumble" as const, text: "Drops signs", source: "tutor" as const, createdAt: "", updatedAt: "" }];
	it("present: the block closes the system prompt and the tool joins the registry; absent: neither", () => {
		const chatId = chatStore.createChat("profile wiring").id;
		const ctx = { chatId, chatStore, deliver: () => {}, jobStore, spawn: () => {} };
		const withProfile = createTeacherAgent(undefined, { engine: engine(), learnerProfile: { snapshot, port: learnerProfileStore } });
		const without = createTeacherAgent(undefined, { engine: engine() });
		assert.ok(withProfile.state.systemPrompt.endsWith(learnerProfileBlock(snapshot)));
		assert.equal(withProfile.state.systemPrompt, `${without.state.systemPrompt}\n\n---\n\n${learnerProfileBlock(snapshot)}`);
		assert.ok(withProfile.state.tools.some((t) => t.name === LEARNER_PROFILE_TOOL));
		assert.ok(!without.state.tools.some((t) => t.name === LEARNER_PROFILE_TOOL));
		const germanProber = createProberAgent(ctx, { engine: engine(), language: "de", learnerProfile: { snapshot, port: learnerProfileStore } });
		assert.ok(germanProber.state.systemPrompt.endsWith(learnerProfileBlock(snapshot, "de")));
		const tool = germanProber.state.tools.find((t) => t.name === LEARNER_PROFILE_TOOL)!;
		assert.match(tool.description, /^Halte das Lernprofil aktuell/);
	});
});

describe("the session snapshot", () => {
	it("taken once and kept while the profile changes; dropped (compaction) → taken fresh; hidden from the sidebar list", () => {
		fs.rmSync(learnerProfileFile(), { force: true });
		must(changeLearnerProfile({ action: "add", kind: "preference", text: "Derivation before formula" }, "learner"));
		const chatId = chatStore.createChat("profile snapshot").id;
		const first = sessionLearnerProfileSnapshot(chatStore, chatId, readLearnerProfile, "t1");
		assert.deepEqual(first.entries.map((e) => e.id), ["p1"]);
		assert.equal(chatStore.getChat(chatId)!.learnerProfile!.takenAt, "t1");
		must(changeLearnerProfile({ action: "add", kind: "stumble", text: "Drops signs" }, "tutor"));
		const again = sessionLearnerProfileSnapshot(chatStore, chatId, readLearnerProfile, "t2");
		assert.equal(again.takenAt, "t1", "the session keeps its snapshot — the prompt stays byte-identical");
		assert.deepEqual(again.entries.map((e) => e.id), ["p1"]);
		assert.equal("learnerProfile" in (chatStore.listChats().find((c) => c.id === chatId) as object), false);
		chatStore.saveLearnerProfileSnapshot(chatId, null);
		const fresh = sessionLearnerProfileSnapshot(chatStore, chatId, readLearnerProfile, "t3");
		assert.deepEqual(fresh.entries.map((e) => e.id), ["p1", "s1"]);
		fs.rmSync(learnerProfileFile(), { force: true });
	});
});

describe("the settings switch", () => {
	it("absent = on; enabled:false = off; the write side is strict, the read side lenient", () => {
		assert.equal(learnerProfileEnabled(resolveSettings(null)), true);
		assert.equal(learnerProfileEnabled(resolveSettings(sanitizeUserSettings({ version: 1, agent: { learnerProfile: { enabled: false } } }))), false);
		assert.deepEqual(sanitizeUserSettings({ version: 1, agent: { learnerProfile: "on" } })?.agent?.learnerProfile, undefined);
		const ok = parseAgentSettingsBody({ learnerProfile: { enabled: false } });
		assert.ok(ok.ok && ok.settings.learnerProfile?.enabled === false);
		assert.equal(parseAgentSettingsBody({ learnerProfile: { enabled: "no" } }).ok, false);
		assert.equal(parseAgentSettingsBody({ tools: { quiz: false } }).ok, true, "quiz is a writable answer-form switch now");
	});
});
