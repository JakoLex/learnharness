/**
 * Session titles (fork, owner 2026-12-12). A new session is titled with its
 * first prompt (createChat, titleSource "prompt"). The title writer
 * (agent/title-writer.ts) then:
 *
 * - after the tutor's first reply, writes a title (source "reply");
 * - in a teaching session, once more when the plan stands (source "plan");
 * - never again automatically after that.
 *
 * A title the learner set by hand (source "user") is never touched
 * automatically. Sessions from before this feature carry no source and are
 * left alone too (owner: only his own were backfilled, once). "Regenerate
 * title" in the session menu writes a fresh one on request, whatever the
 * source, and the result counts as the learner's choice.
 *
 * Model: role titleWriter on the cheap slot, thinking off unless the
 * settings override the role's thinking level. Never blocks a turn: runs
 * after it settled, one at a time per session; a failure logs one line and
 * keeps the old title.
 */
import type { ChatRecord, ChatTitleSource } from "../core/contracts.ts";
import { emit } from "../core/events.ts";
import { resolveRoleSpec } from "../core/settings-resolution.ts";
import { ROLE_SLOT } from "../core/settings.ts";
import { connectionBackgroundAllowed } from "../agent/subscription-connections.ts";
import { piEngineForSpec, type PiEngine } from "../agent/models.ts";
import { createModelTitleWriter, titleMaterial, type TitleStage, type TitleWriter } from "../agent/title-writer.ts";
import { stores } from "./stores.ts";

/** The engine for the title writer: thinking off unless overridden. */
export function titleWriterEngine(): PiEngine | undefined {
	const settings = stores.settingsStore.readSettings();
	const spec = resolveRoleSpec("titleWriter", settings);
	if (!spec) return undefined;
	const pinned = settings?.agent?.models?.titleWriter?.thinkingLevel;
	const resolved = pinned
		? spec
		: { ...spec, thinkingLevel: "off" as const, ...(spec.fallback ? { fallback: { ...spec.fallback, thinkingLevel: "off" as const } } : {}) };
	const slot = ROLE_SLOT.titleWriter;
	return piEngineForSpec(resolved, true, undefined, () => stores.settingsStore.readSettings()?.models?.[slot]?.cacheRetention);
}

/** Which stage is due for this record, if any (automatic titles only). */
export function dueTitleStage(record: Pick<ChatRecord, "titleSource" | "kind" | "tree" | "messages">): TitleStage | null {
	const source = record.titleSource;
	if (source === undefined || source === "user" || source === "plan") return null;
	const teaching = record.kind !== "practice";
	if (teaching && (record.tree?.nodes?.length ?? 0) > 0) return titleMaterial(record, "plan") ? "plan" : null;
	if (source === "prompt" && titleMaterial(record, "reply")) return "reply";
	return null;
}

const running = new Set<string>();

export interface TitleServiceDeps {
	writer?: TitleWriter;
	/** The model is allowed to run in the background (subscriptions). */
	backgroundAllowed?: () => boolean;
	log?: (line: string) => void;
}

function defaultBackgroundAllowed(): boolean {
	const spec = resolveRoleSpec("titleWriter", stores.settingsStore.readSettings());
	return !!spec && connectionBackgroundAllowed(spec.provider);
}

async function write(chatId: string, stage: TitleStage, source: ChatTitleSource, deps: TitleServiceDeps): Promise<string | null> {
	const record = stores.chatStore.getChat(chatId);
	if (!record) return null;
	const material = titleMaterial(record, stage);
	if (!material) return null;
	const writer = deps.writer ?? createModelTitleWriter({ engine: titleWriterEngine, chatId });
	const started = Date.now();
	const title = await writer(material);
	if (!title) throw new Error("the model returned no usable title");
	// Re-read: the learner may have renamed it while the model wrote.
	const fresh = stores.chatStore.getChat(chatId);
	if (!fresh) return null;
	if (source !== "user" && fresh.titleSource === "user") return null;
	stores.chatStore.renameChat(chatId, title, source);
	emit("chat-title", { chatId, title });
	(deps.log ?? console.log)(`[title ${chatId}] ${stage} → "${title}" (${Date.now() - started} ms)`);
	return title;
}

/** After a turn settled: write the due automatic title, if any. Never
 *  throws; resolves when done (callers do not await it). */
export async function afterTurnTitle(chatId: string, deps: TitleServiceDeps = {}): Promise<void> {
	if (running.has(chatId)) return;
	const record = stores.chatStore.getChat(chatId);
	if (!record) return;
	const stage = dueTitleStage(record);
	if (!stage) return;
	if (!(deps.backgroundAllowed ?? defaultBackgroundAllowed)()) return;
	running.add(chatId);
	try {
		await write(chatId, stage, stage, deps);
	} catch (err) {
		(deps.log ?? console.error)(`[title ${chatId}] ${stage} failed: ${err instanceof Error ? err.message : String(err)}`);
	} finally {
		running.delete(chatId);
	}
}

/** "Regenerate title" (session menu): a fresh title from the plan when
 *  there is one, else from the first exchange. The result counts as the
 *  learner's choice. Throws when nothing can be written. */
export async function regenerateTitle(chatId: string, deps: TitleServiceDeps = {}): Promise<string> {
	const record = stores.chatStore.getChat(chatId);
	if (!record) throw new TitleError(404, "Unknown chat");
	const stage: TitleStage | null = titleMaterial(record, "plan") && record.kind !== "practice" ? "plan" : titleMaterial(record, "reply") ? "reply" : null;
	if (!stage) throw new TitleError(409, "Nothing to name yet: the session has no reply.");
	if (running.has(chatId)) throw new TitleError(409, "A title is being written for this session right now.");
	running.add(chatId);
	try {
		const title = await write(chatId, stage, "user", deps);
		if (!title) throw new TitleError(404, "Unknown chat");
		return title;
	} finally {
		running.delete(chatId);
	}
}

export class TitleError extends Error {
	constructor(readonly status: number, message: string) {
		super(message);
	}
}
