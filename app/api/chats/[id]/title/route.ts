/**
 * POST /api/chats/[id]/title — "Regenerate title" from the session menu
 * (fork, owner 2026-12-12). Writes a fresh title with the title writer
 * (server/chat-titles.ts) and answers { title }. 404 unknown chat, 409
 * nothing to name yet or a title already being written, 502 the model
 * failed (the old title stays).
 */
import { scoped } from "@/src/server";
import { regenerateTitle, TitleError } from "@/src/server/chat-titles";

async function POSTHandler(_req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
	const { id } = await ctx.params;
	try {
		const title = await regenerateTitle(id);
		return Response.json({ title });
	} catch (err) {
		if (err instanceof TitleError) return Response.json({ error: err.message }, { status: err.status });
		console.error(`[title ${id}] regenerate failed:`, err);
		return Response.json({ error: err instanceof Error ? err.message : "The title could not be written." }, { status: 502 });
	}
}

export const POST = scoped(POSTHandler, { project: "required" });
