# Session titles

Owner-approved 2026-12-12 (fork). A session used to keep its first prompt as its title ("Bring mir Kapitel 6 von tm arrigoni bei"). Now the **title writer** names it.

## When

- A new session starts with its first prompt as the title (`titleSource: "prompt"`).
- After the tutor's first reply, the title writer replaces it (`"reply"`).
- In a teaching session it writes once more when the plan stands, from the agreed scope and the plan's node titles (`"plan"`).
- Nothing changes automatically after that.
- A title set by hand (`"user"`) is never touched automatically. A rename made while the model writes wins.
- Sessions from before this feature carry no `titleSource` and are left alone. The owner's own sessions were backfilled once.
- **Regenerate title** in the session menu (right-click or long-press in the sidebar) writes a fresh title on request, even over a hand-set one. It uses the plan when there is one, else the first exchange, and the result counts as the learner's (`"user"`).

## How

- Role `titleWriter` on the **cheap** slot, with that tier's fallback. Thinking is off unless `agent.models.titleWriter.thinkingLevel` is set in the settings.
- One plain completion, no tools (`src/agent/title-writer.ts`). It asks for at most 60 characters in the learner's language, naming the subject and not the request. `cleanTitle` strips quotes, markdown, a `Title:` prefix and a trailing period.
- The service (`src/server/chat-titles.ts`) runs after a turn settles. It is fire-and-forget, one write at a time per session, and skipped when the model may not run in the background (subscriptions).
- A failure logs `[title <chatId>] <stage> failed: …` and keeps the old title. A success logs `[title <chatId>] <stage> → "<title>" (<ms> ms)`.
- A rename does not change `updatedAt`, so the sidebar order stays. The list refetches on `chats-changed`; the open session's header adopts the `chat-title` event.
- Route: `POST /api/chats/[id]/title` returns `{ title }`; 404 unknown, 409 nothing to name yet or already writing, 502 the model failed.
