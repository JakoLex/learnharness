import type { PluginSubmission } from "learnharness-plugin-api";
import type { exportSheet } from "./capture.ts";
type Image = Awaited<ReturnType<typeof exportSheet>>;

/** Append to the existing native channel. Never change text, selections or JSON. */
export function appendDrawing(input: PluginSubmission, image: Image): PluginSubmission {
  switch (input.type) {
    case "text": case "thinking": return { ...input, content: { ...input.content, images: [...input.content.images, image] } };
    case "answer": return { ...input, answer: { ...input.answer, images: [...input.answer.images, image] } };
    case "plugin-question-answer": return { ...input, answerImages: [...input.answerImages, image] };
    case "plugin-problem-submission": return { ...input, submissionImages: [...input.submissionImages, image] };
  }
}

/** Step C: an answer or practice submission whose text
 * is empty but carries the drawing says so in words. The host knows this
 * fixed text and sends it in German to German sessions. */
export const DRAWING_ANSWER_TEXT = "(Answer in the drawing)";
export function withDrawingText(input: PluginSubmission): PluginSubmission {
  if (input.type === "answer" && typeof input.answer.text === "string" && !input.answer.text.trim())
    return { ...input, answer: { ...input.answer, text: DRAWING_ANSWER_TEXT } };
  if (input.type === "thinking" && !input.content.text.trim())
    return { ...input, content: { ...input.content, text: DRAWING_ANSWER_TEXT } };
  return input;
}
