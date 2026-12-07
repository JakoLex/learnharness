import type { ImageContent } from "@earendil-works/pi-ai";
import type { AnswerRequest, ChatInput, PluginSubmission, PluginSubmissionImages, QuestionData } from "../src/core/index.ts";
export interface BuiltinSubmissionCapture {
	question: QuestionData;
	capture(): AnswerRequest;
	isCurrent(): boolean;
	/** The dock field's learner images (fork, owner 2026-12-04): the answer
	 *  channel for text answers, the thinking channel for selections. */
	captureImages?(): readonly ImageContent[];
}
/** Resolves true once the answer is accepted (fork, Drawing Pad step C: the pad closes then). */
export type PrepareBuiltinSubmission = (capture: BuiltinSubmissionCapture) => void | Promise<boolean>;
/** `scope` (fork, Drawing Pad step C): the element the learner sent from when it is not the card (the pad's answer bar). */
export type PrepareThinkingSubmission = (capture: () => string, onAccepted: (captured: string) => void, captureImages?: () => readonly ImageContent[], scope?: HTMLElement | null) => void | Promise<boolean>;
export type PreparePluginProblemSubmission = (capture: () => Extract<ChatInput, { type: "plugin-problem-submission" }>, isCurrent: () => boolean, onAccepted: () => void) => Promise<boolean>;
export type PreparePluginQuestionSubmission = (capture: () => Extract<ChatInput, { type: "plugin-question-answer" }>, isCurrent: () => boolean, captureThinkingImages?: () => readonly ImageContent[]) => Promise<boolean>;
export function submissionImages(input: Extract<PluginSubmission, { type: "answer" | "plugin-question-answer" }>, channels: readonly string[]): PluginSubmissionImages | undefined {
	const answer = input.type === "answer" ? input.answer.images : input.answerImages;
	const images = { ...(answer.length ? { answer } : {}), ...(channels.includes("thinking") && input.thinking.images.length ? { thinking: input.thinking.images } : {}), ...(channels.includes("readingThinking") && input.readingThinking.images.length ? { readingThinking: input.readingThinking.images } : {}) };
	return Object.keys(images).length ? images : undefined;
}
