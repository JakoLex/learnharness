import type { BeforeToolCallContext, BeforeToolCallResult, AgentMessage, AgentTurnContext } from "@earendil-works/pi-agent-core";
import { QUESTION_TOOLS } from "../core/pending.ts";
import { SEND_TO_USER_TOOL, newReplyNudgeMarker, type LhMarkerMessage } from "../core/native-messages.ts";
import { readPluginQuestionAnswer } from "../core/plugin-questions.ts";

/**
 * Fork (owner, 2026-12-06): after every learner answer the learner must SEE a
 * reaction. Qwen4 sometimes wrote its verdict only into the thinking and went
 * straight to the next question or node — the learner saw the committed model
 * answer and nothing else. Teaching and practice only; probing may still chain
 * questions silently (owner's choice).
 *
 * Armed while the newest learner answer has no visible assistant text after it
 * (looking back, so an aborted turn or a follow-up message keeps it armed).
 * Disarmed by visible text, a delivered `send_to_user`, or — in practice — a
 * successful `conclude` (its card shows the verdict).
 */
export type VisibleReplyKind = "teacher" | "practice";

export const VISIBLE_REPLY_MAX_BLOCKS = 2;
export const VISIBLE_REPLY_MAX_NUDGES = 1;

export const VISIBLE_REPLY_BLOCK_REASON =
	"His last answer has no visible reaction from you yet. First write, as normal text (not only in your thinking), how you judge it — " +
	"for free recall: right, partly right, wrong, or a gap, and what was missing. Then call the tool again.";

export const VISIBLE_REPLY_NUDGE_TEXT =
	"[LH] Your reply contained no visible text. The learner does not see your thinking. Write him your reaction to his last input now.";

/** Prober tools: their answers belong to the probe, which stays silent by design. */
const PROBE_TOOLS = new Set(["probe", "recall"]);
const TEACH_QUESTION_TOOLS = new Set<string>((QUESTION_TOOLS as readonly string[]).filter((name) => !PROBE_TOOLS.has(name)));

export function visibleReplyGuardApplies(kind: string, toolsOverridden: boolean): kind is VisibleReplyKind {
	return !toolsOverridden && (kind === "teacher" || kind === "practice");
}

type Msg = { role?: string; customType?: string; toolName?: string; isError?: boolean; details?: unknown; content?: unknown; toolCallId?: string };

function hasVisibleText(message: Msg): boolean {
	return Array.isArray(message.content) &&
		(message.content as Array<{ type?: string; text?: unknown }>).some((block) => block.type === "text" && typeof block.text === "string" && block.text.trim().length > 0);
}

/** A real learner answer to a teaching question: answered, not deferred, not dismissed. */
export function isLearnerAnswer(message: Msg, kind: VisibleReplyKind): boolean {
	if (kind === "practice") {
		return message.role === "custom" && (message.customType === "practice-thinking" || message.customType === "plugin-problem-submission");
	}
	if (message.role !== "toolResult" || message.isError) return false;
	if (readPluginQuestionAnswer(message.details)) return true;
	if (!message.toolName || !TEACH_QUESTION_TOOLS.has(message.toolName)) return false;
	const details = message.details as { answeredAt?: unknown; deferred?: unknown; dismissed?: unknown } | null | undefined;
	return !!details && details.answeredAt !== undefined && details.deferred !== true && details.dismissed !== true;
}

/** Does the newest learner answer still wait for a visible reaction? */
export function awaitingVisibleReply(messages: readonly AgentMessage[], kind: VisibleReplyKind, current?: AgentMessage): boolean {
	const list = current && !messages.includes(current) ? [...messages, current] : messages;
	// Walking back, results come before their calls: remember which calls succeeded.
	const succeeded = new Set<string>();
	for (let i = list.length - 1; i >= 0; i--) {
		const message = list[i] as Msg;
		if (message.role === "custom" && message.customType === "probe-handoff") return false;
		if (isLearnerAnswer(message, kind)) return true;
		if (message.role === "toolResult" && !message.isError && message.toolCallId) succeeded.add(message.toolCallId);
		if (message.role === "assistant") {
			if (hasVisibleText(message)) return false;
			for (const block of (message.content as Array<{ type?: string; name?: string; id?: string }>) ?? []) {
				if (block.type !== "toolCall" || !block.id || !succeeded.has(block.id)) continue;
				// A delivered send_to_user is visible prose; a practice conclude's card shows the verdict.
				if (block.name === SEND_TO_USER_TOOL || (kind === "practice" && block.name === "conclude")) return false;
			}
		}
	}
	return false;
}

/** One guard per agent run: blocks advancing calls while armed, nudges an empty turn end once. */
export function makeVisibleReplyGuard(kind: VisibleReplyKind, extraAdvancing: () => readonly string[] = () => []) {
	let blocked = 0;
	let nudged = 0;
	const advancing = (name: string) => kind === "teacher"
		? TEACH_QUESTION_TOOLS.has(name) || name === "begin_node" || extraAdvancing().includes(name)
		: name === "problem" || extraAdvancing().includes(name);
	return {
		beforeToolCall: async ({ assistantMessage, toolCall, context }: BeforeToolCallContext): Promise<BeforeToolCallResult | undefined> => {
			if (blocked >= VISIBLE_REPLY_MAX_BLOCKS || !advancing(toolCall.name)) return undefined;
			if (hasVisibleText(assistantMessage as Msg)) return undefined;
			if (!awaitingVisibleReply(context.messages, kind, assistantMessage as AgentMessage)) return undefined;
			blocked++;
			return { block: true, reason: VISIBLE_REPLY_BLOCK_REASON };
		},
		/** The hidden nudge for a turn that ends with neither text nor tool calls. */
		nudgeAfter: (turn: AgentTurnContext): LhMarkerMessage | undefined => {
			if (nudged >= VISIBLE_REPLY_MAX_NUDGES) return undefined;
			const message = turn.message as Msg & { stopReason?: string };
			if (message.stopReason === "error" || message.stopReason === "aborted") return undefined;
			if (hasVisibleText(message)) return undefined;
			if ((message.content as Array<{ type?: string }> | undefined)?.some((block) => block.type === "toolCall")) return undefined;
			if (!awaitingVisibleReply(turn.context.messages, kind, turn.message)) return undefined;
			nudged++;
			return newReplyNudgeMarker(VISIBLE_REPLY_NUDGE_TEXT);
		},
	};
}
