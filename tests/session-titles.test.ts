/**
 * Session titles (fork, owner 2026-12-12): the title writer names a session
 * after its first reply and, in teaching, once more when the plan stands;
 * hand-set titles and sessions from before the feature are left alone;
 * "Regenerate title" writes one on request.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";

assert.equal(process.env.NODE_ENV, "test", "Run with NODE_ENV=test; these tests must not invoke real providers.");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "lh-session-titles-"));
process.env.LH_DATA_DIR = path.join(scratch, "data");
process.env.LH_AUTH_FILE = path.join(scratch, "auth.json");
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}");

const { chatStore } = await import("../src/store/chats.ts");
const { cleanTitle, firstExchange, titleMaterial, titlePrompt, TITLE_SYSTEM_PROMPT } = await import("../src/agent/title-writer.ts");
const { afterTurnTitle, dueTitleStage, regenerateTitle, TitleError } = await import("../src/server/chat-titles.ts");
const { BACKGROUND_MODEL_ROLES, ROLE_SLOT } = await import("../src/core/settings.ts");
const { SERVER_EVENT_TYPES } = await import("../src/core/events.ts");
type LhMessage = import("../src/core/native-messages.ts").LhMessage;
type TitleMaterial = import("../src/agent/title-writer.ts").TitleMaterial;

after(() => fs.rmSync(scratch, { recursive: true, force: true }));

const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const user = (text: string) => ({ role: "user", content: text, timestamp: 1 }) as unknown as LhMessage;
const assistant = (content: unknown[]) =>
	({ role: "assistant", content, api: "openai-completions", provider: "faux", model: "m", usage, stopReason: "stop", timestamp: 2 }) as unknown as LhMessage;
const exchange = [
	user("Bring mir Kapitel 6 von tm arrigoni bei"),
	assistant([
		{ type: "text", text: "Gern! Kapitel 6 behandelt die Kinematik und Kinetik starrer Körper." },
		{ type: "toolCall", id: "q1", name: "ask_user_question", arguments: { question: "Das ganze Kapitel oder nur 6.1–6.3?", options: [] } },
	]),
];
const tree = { nodes: [{ id: "a", title: "Trägheitstensor" }, { id: "b", title: "Euler-Gleichungen" }, { id: "c", title: "Symmetrischer Kreisel" }], edges: [], version: 1 };

function chatWith(messages: LhMessage[], opts: { tree?: boolean; kind?: "practice" } = {}) {
	const chat = chatStore.createChat("Bring mir Kapitel 6 von tm arrigoni bei", opts.kind);
	chatStore.saveMessages(chat.id, messages);
	if (opts.tree) chatStore.saveTree(chat.id, tree);
	return chat.id;
}

function fakeWriter(title = "Arrigoni Kap. 6: Starre Körper") {
	const seen: TitleMaterial[] = [];
	return { seen, writer: async (m: TitleMaterial) => (seen.push(m), title) };
}
const quiet = { backgroundAllowed: () => true, log: () => {} };

describe("title writer — material, prompt, cleanup", () => {
	it("reads the first message and the tutor's first reply, its question included", () => {
		const { request, reply } = firstExchange(exchange);
		assert.equal(request, "Bring mir Kapitel 6 von tm arrigoni bei");
		assert.match(reply, /Kinematik und Kinetik/);
		assert.match(reply, /6\.1–6\.3/);
	});

	it("has no reply-stage material before the tutor answered; the plan stage needs a plan", () => {
		assert.equal(titleMaterial({ messages: [exchange[0]!] }, "reply"), null);
		assert.equal(titleMaterial({ messages: exchange }, "plan"), null);
		const plan = titleMaterial({ messages: exchange, tree }, "plan");
		assert.deepEqual(plan?.nodes, ["Trägheitstensor", "Euler-Gleichungen", "Symmetrischer Kreisel"]);
		assert.match(titlePrompt(plan!), /- Euler-Gleichungen/);
	});

	it("the prompt asks for the subject in the learner's language, short, title only", () => {
		assert.match(TITLE_SYSTEM_PROMPT, /At most 60 characters/);
		assert.match(TITLE_SYSTEM_PROMPT, /language the learner writes in/);
		assert.match(TITLE_SYSTEM_PROMPT, /Never restate the request/);
	});

	it("cleans the model's answer", () => {
		assert.equal(cleanTitle("„Arrigoni Kap. 6: Kreisel“."), "Arrigoni Kap. 6: Kreisel");
		assert.equal(cleanTitle("Titel: **Starre Körper**\n\nweitere Zeilen"), "Starre Körper");
		assert.equal(cleanTitle("# \"Euler equations\""), "Euler equations");
		assert.equal(cleanTitle("<think>hmm</think>\nKreiselbewegung"), "Kreiselbewegung");
		assert.equal(cleanTitle("   \n "), "");
		const long = cleanTitle("Wort ".repeat(30));
		assert.ok(long.length <= 72 && !long.endsWith(" "));
	});
});

describe("when a title is due", () => {
	const base = { messages: exchange, kind: undefined, tree: undefined };
	it("never for hand-set titles, sessions from before the feature, or a plan title", () => {
		assert.equal(dueTitleStage({ ...base, titleSource: "user" }), null);
		assert.equal(dueTitleStage({ ...base, titleSource: undefined }), null);
		assert.equal(dueTitleStage({ ...base, titleSource: "plan", tree }), null);
	});
	it("after the first reply, then once when the plan stands (teaching only)", () => {
		assert.equal(dueTitleStage({ ...base, titleSource: "prompt", messages: [exchange[0]!] }), null);
		assert.equal(dueTitleStage({ ...base, titleSource: "prompt" }), "reply");
		assert.equal(dueTitleStage({ ...base, titleSource: "reply" }), null);
		assert.equal(dueTitleStage({ ...base, titleSource: "reply", tree }), "plan");
		assert.equal(dueTitleStage({ ...base, titleSource: "prompt", tree }), "plan");
		assert.equal(dueTitleStage({ ...base, titleSource: "reply", tree, kind: "practice" }), null);
	});
});

describe("the title service", () => {
	it("a new session starts with a prompt title; a hand rename marks it the learner's", () => {
		const id = chatWith([]);
		assert.equal(chatStore.getChat(id)!.titleSource, "prompt");
		chatStore.renameChat(id, "Mein Titel");
		assert.equal(chatStore.getChat(id)!.titleSource, "user");
	});

	it("writes the reply title, then the plan title, then nothing", async () => {
		const id = chatWith(exchange);
		const first = fakeWriter("Arrigoni Kapitel 6");
		await afterTurnTitle(id, { ...quiet, writer: first.writer });
		assert.equal(chatStore.getChat(id)!.title, "Arrigoni Kapitel 6");
		assert.equal(chatStore.getChat(id)!.titleSource, "reply");
		assert.equal(first.seen[0]!.stage, "reply");

		chatStore.saveTree(id, tree);
		const second = fakeWriter("Arrigoni Kap. 6: Starrkörper-Kinetik");
		await afterTurnTitle(id, { ...quiet, writer: second.writer });
		assert.equal(chatStore.getChat(id)!.title, "Arrigoni Kap. 6: Starrkörper-Kinetik");
		assert.equal(chatStore.getChat(id)!.titleSource, "plan");
		assert.equal(second.seen[0]!.stage, "plan");

		const third = fakeWriter("nie");
		await afterTurnTitle(id, { ...quiet, writer: third.writer });
		assert.equal(third.seen.length, 0);
		assert.equal(chatStore.getChat(id)!.title, "Arrigoni Kap. 6: Starrkörper-Kinetik");
	});

	it("keeps a rename the learner made while the model was writing", async () => {
		const id = chatWith(exchange);
		await afterTurnTitle(id, {
			...quiet,
			writer: async () => {
				chatStore.renameChat(id, "Von Hand");
				return "Vom Modell";
			},
		});
		assert.equal(chatStore.getChat(id)!.title, "Von Hand");
		assert.equal(chatStore.getChat(id)!.titleSource, "user");
	});

	it("a failing model keeps the old title and logs one line; no background permission, no call", async () => {
		const id = chatWith(exchange);
		const lines: string[] = [];
		await afterTurnTitle(id, { backgroundAllowed: () => true, log: (l) => lines.push(l), writer: async () => { throw new Error("offline"); } });
		assert.equal(chatStore.getChat(id)!.title, "Bring mir Kapitel 6 von tm arrigoni bei");
		assert.equal(chatStore.getChat(id)!.titleSource, "prompt");
		assert.match(lines.join("\n"), /\[title .*\] reply failed: offline/);
		const blocked = fakeWriter();
		await afterTurnTitle(id, { backgroundAllowed: () => false, log: () => {}, writer: blocked.writer });
		assert.equal(blocked.seen.length, 0);
	});

	it("regenerate writes over a hand-set title, prefers the plan, and refuses when nothing can be named", async () => {
		const id = chatWith(exchange, { tree: true });
		chatStore.renameChat(id, "Von Hand");
		const w = fakeWriter("Neu erzeugt");
		assert.equal(await regenerateTitle(id, { ...quiet, writer: w.writer }), "Neu erzeugt");
		assert.equal(w.seen[0]!.stage, "plan");
		assert.equal(chatStore.getChat(id)!.titleSource, "user");

		const empty = chatWith([exchange[0]!]);
		await assert.rejects(regenerateTitle(empty, { ...quiet, writer: fakeWriter().writer }), (e: unknown) => e instanceof TitleError && e.status === 409);
		await assert.rejects(regenerateTitle("chat_missing", quiet), (e: unknown) => e instanceof TitleError && e.status === 404);
	});

	it("practice sessions get the reply title only", async () => {
		const id = chatWith(exchange, { kind: "practice", tree: true });
		const w = fakeWriter("Übung: Kreisel");
		await afterTurnTitle(id, { ...quiet, writer: w.writer });
		assert.equal(w.seen[0]!.stage, "reply");
		assert.equal(w.seen[0]!.practice, true);
		assert.equal(chatStore.getChat(id)!.titleSource, "reply");
	});
});

describe("wiring", () => {
	it("the role: titleWriter on the cheap slot; the chat-title event is on the wire", () => {
		assert.equal(ROLE_SLOT.titleWriter, "cheap");
		assert.ok((BACKGROUND_MODEL_ROLES as readonly string[]).includes("titleWriter"));
		assert.ok((SERVER_EVENT_TYPES as readonly string[]).includes("chat-title"));
	});

	it("the session menu offers Regenerate title; the route and the header are wired", () => {
		const root = path.join(import.meta.dirname, "..");
		const sidebar = fs.readFileSync(path.join(root, "components/sidebar.tsx"), "utf8");
		assert.match(sidebar, /data-testid="ctx-regenerate-title"/);
		assert.match(sidebar, /\/api\/chats\/\$\{id\}\/title/);
		assert.ok(fs.existsSync(path.join(root, "app/api/chats/[id]/title/route.ts")));
		assert.match(fs.readFileSync(path.join(root, "components/chat.tsx"), "utf8"), /useServerEvent\("chat-title"/);
		assert.match(fs.readFileSync(path.join(root, "src/server/chat-handler.ts"), "utf8"), /void afterTurnTitle\(chatId\)/);
	});
});
