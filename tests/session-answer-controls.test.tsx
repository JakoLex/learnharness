import React, { act } from "react";
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { parseHTML } from "linkedom";
import { AnswerSlotContext, createAnswerSlot, type AnswerController } from "../components/answer-controller.ts";
import { QuestionDock } from "../components/question-dock.tsx";
import { PracticeDock } from "../components/practice-dock.tsx";
import { SessionAnswerControls } from "../components/session-answer-controls.tsx";
import { registerSurfaceBoundary } from "../components/plugin-surface-targets.ts";
import type { BuiltinSubmissionCapture } from "../components/plugin-submission-adapters.ts";
import { DRAWING_ANSWER_TEXT, DRAWING_ANSWER_TEXT_DE, germanText } from "../src/core/german.ts";

// Fork (owner, 2026-12-06, Drawing Pad step C): the open card publishes its
// live answer; a plugin surface's answer bar shows, edits and sends it.

Object.assign(globalThis, { React });
let cleanup: (() => Promise<void>) | undefined;
let restore: (() => void) | undefined;
afterEach(async () => { await cleanup?.(); restore?.(); cleanup = undefined; restore = undefined; });

async function dom() {
	const html = parseHTML("<html><body><div id='root'></div><div id='page'><div data-session-surface-region=''><div data-session-surface-mounts=''></div></div></div></body></html>");
	const previous = new Map<string, PropertyDescriptor | undefined>();
	for (const [key, value] of Object.entries({ React, window: html.window, document: html.document, Node: html.window.Node, HTMLElement: html.window.HTMLElement, CustomEvent: html.window.CustomEvent, navigator: { userAgent: "", platform: "" }, IS_REACT_ACT_ENVIRONMENT: true })) {
		previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key)); Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	}
	restore = () => { for (const [key, descriptor] of previous) if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete (globalThis as Record<string, unknown>)[key]; };
	const { createRoot } = await import("react-dom/client");
	const root = createRoot(html.document.getElementById("root")!);
	cleanup = async () => { await act(async () => root.unmount()); };
	return { html, root };
}

const quiz = { question: "Which?", options: [{ label: "Left", value: "left" }, { label: "Right", value: "right" }], correctAnswer: "right", explanation: "Because." };

test("the answer slot publishes, replaces and only clears its own controller", () => {
	const slot = createAnswerSlot();
	let wakes = 0;
	const stop = slot.subscribe(() => wakes++);
	const one = { snapshot: { id: "a" } } as unknown as AnswerController, two = { snapshot: { id: "b" } } as unknown as AnswerController;
	const clearOne = slot.set(one); assert.equal(slot.get(), one);
	const clearTwo = slot.set(two); assert.equal(slot.get(), two);
	clearOne(); assert.equal(slot.get(), two, "a stale unpublish never clears the newer card");
	clearTwo(); assert.equal(slot.get(), null);
	stop(); slot.set(one); assert.equal(wakes, 3, "publish, replace, clear — the stale unpublish and the unsubscribed set wake nobody");
});

test("a quiz card publishes its options, don't-know and confidence; the bar's edits are the card's edits", async () => {
	const { root } = await dom();
	const slot = createAnswerSlot();
	const prepared: BuiltinSubmissionCapture[] = [];
	await act(async () => root.render(<AnswerSlotContext.Provider value={slot}>
		<QuestionDock toolName="quiz" toolCallId="call-1" input={quiz} expanded onExpand={() => {}} onSubmit={() => {}}
			onPrepareSubmission={(capture) => { prepared.push(capture); return Promise.resolve(true); }} />
	</AnswerSlotContext.Provider>));
	const first = slot.get()!;
	assert.equal(first.snapshot.id, "question:call-1");
	assert.equal(first.snapshot.question, "Which?");
	assert.equal(first.snapshot.kind, "choice");
	assert.deepEqual(first.snapshot.options.map((option) => option.selected), [false, false]);
	assert.equal(first.snapshot.options.length, 2);
	assert.equal(first.snapshot.dontKnow, false);
	assert.deepEqual(first.snapshot.confidence?.stops, [0, 30, 50, 70, 90, 100]);
	assert.equal(first.snapshot.canSubmit, false);

	const right = first.snapshot.options.findIndex((option) => option.label === "Right");
	await act(async () => first.toggleOption(right));
	await act(async () => slot.get()!.setConfidenceIndex(4));
	const chosen = slot.get()!;
	assert.equal(chosen.snapshot.options[right]!.selected, true);
	assert.equal(chosen.snapshot.confidence?.index, 4);
	assert.equal(chosen.snapshot.canSubmit, true);
	// The card itself shows the same choice.
	const checked = [...document.querySelectorAll('[role="radio"][aria-checked="true"]')].map((node) => node.textContent);
	assert.deepEqual(checked.map((text) => text?.includes("Right")), [true]);

	const accepted = await act(async () => chosen.submit(null));
	assert.equal(accepted, true);
	assert.equal(prepared.length, 1);
	const raw = prepared[0]!.capture();
	assert.deepEqual(raw.values, ["right"]); assert.equal(raw.confidence, 90);

	await act(async () => slot.get()!.toggleDontKnow());
	assert.equal(slot.get()!.snapshot.dontKnow, true);
	assert.deepEqual(slot.get()!.snapshot.options.map((option) => option.selected), [false, false]);
});

test("an unrevealed teach check offers nothing; the card leaving clears the slot", async () => {
	const { root } = await dom();
	const slot = createAnswerSlot();
	const dock = (reveal: boolean) => <AnswerSlotContext.Provider value={slot}>
		<QuestionDock toolName="quiz" toolCallId="call-2" input={quiz} expanded={!reveal} reveal={reveal} onExpand={() => {}} onSubmit={() => {}} />
	</AnswerSlotContext.Provider>;
	await act(async () => root.render(dock(true)));
	assert.equal(slot.get(), null);
	await act(async () => root.render(dock(false)));
	assert.equal(slot.get()?.snapshot.id, "question:call-2");
	await act(async () => root.render(<AnswerSlotContext.Provider value={slot}>{null}</AnswerSlotContext.Provider>));
	assert.equal(slot.get(), null);
});

test("practice publishes Send only and passes the bar's element as the submission scope", async () => {
	const { root } = await dom();
	const slot = createAnswerSlot();
	const scopes: unknown[] = [];
	await act(async () => root.render(<AnswerSlotContext.Provider value={slot}>
		<PracticeDock problemCallId="p-1" input={{ statement: "Solve." }} expanded onExpand={() => {}} onSubmit={() => {}} hasPendingInput
			onPrepareSubmission={(_capture, _accepted, _images, scope) => { scopes.push(scope); return Promise.resolve(true); }} />
	</AnswerSlotContext.Provider>));
	const controller = slot.get()!;
	assert.deepEqual({ ...controller.snapshot }, { id: "problem:p-1", question: "Solve.", kind: "send", multi: false, options: [], canSubmit: true, busy: false });
	const scope = document.createElement("div");
	assert.equal(await act(async () => controller.submit(scope)), true);
	assert.deepEqual(scopes, [scope]);
});

test("the bar renders the card's answer, edits it, and reports an accepted Send when the card goes away", async () => {
	const { html, root } = await dom();
	const page = html.document.getElementById("page")!;
	const life = new AbortController();
	const boundary = registerSurfaceBoundary(page, life.signal, {} as never);
	const results: boolean[] = [];
	let release: ((value: boolean) => void) | undefined;
	const view = (card: boolean) => <>
		<AnswerSlotContext.Provider value={boundary.answers}>
			{card && <QuestionDock toolName="quiz" toolCallId="call-3" input={quiz} expanded onExpand={() => {}} onSubmit={() => {}}
				onPrepareSubmission={() => new Promise<boolean>((resolve) => { release = resolve; })} />}
		</AnswerSlotContext.Provider>
		<SessionAnswerControls target={boundary.target} onSubmitted={(accepted) => { results.push(accepted); }} onError={(error) => { throw error; }} signal={life.signal} />
	</>;
	await act(async () => root.render(view(true)));
	const bar = () => document.querySelector("[data-session-answer-controls]")!;
	assert.ok(bar(), "the bar renders for an open card");
	assert.match(bar().textContent ?? "", /Choose an answer/);
	// The question sits in the bar (owner: not behind the drawing), whole while open.
	assert.match(bar().querySelector("[data-session-answer-question]")?.textContent ?? "", /Which\?/);
	const send = () => [...bar().querySelectorAll("button")].find((button) => button.textContent === "Send" || button.textContent === "Sending…")!;
	assert.equal(send().hasAttribute("disabled"), true, "nothing chosen yet");
	// Expanded while nothing is chosen: the options are buttons in the bar.
	const option = [...bar().querySelectorAll('[role="radio"]')].find((node) => node.textContent?.includes("Right"))! as HTMLElement;
	await act(async () => option.dispatchEvent(new html.window.Event("click", { bubbles: true })));
	assert.equal(boundary.answers.get()!.snapshot.options.find((choice) => choice.label === "Right")!.selected, true);
	assert.equal(send().hasAttribute("disabled"), false);
	const toggle = bar().querySelector("[aria-expanded]")! as HTMLElement;
	await act(async () => toggle.dispatchEvent(new html.window.Event("click", { bubbles: true })));
	assert.equal(bar().querySelector("[data-session-answer-body]"), null, "collapsed: no options");
	assert.ok(bar().querySelector("[data-session-answer-preview]"), "collapsed: the question as one line");
	assert.match(bar().textContent ?? "", /Answer: /);
	await act(async () => send().dispatchEvent(new html.window.Event("click", { bubbles: true })));
	assert.match(send().textContent ?? "", /Sending/);
	// Optimistic acceptance removes the card long before the turn ends.
	await act(async () => root.render(view(false)));
	assert.deepEqual(results, [true]);
	assert.equal(document.querySelector("[data-session-answer-controls]"), null, "no card, no bar");
	release?.(true);
	await act(async () => {});
	assert.deepEqual(results, [true], "reported once");
	life.abort();
});

test("the drawing's stand-in answer text turns German on the wire", () => {
	assert.equal(germanText(DRAWING_ANSWER_TEXT), DRAWING_ANSWER_TEXT_DE);
	assert.equal(germanText(`x\n${DRAWING_ANSWER_TEXT}`), `x\n${DRAWING_ANSWER_TEXT_DE}`, "inside a tool result's text too");
});
