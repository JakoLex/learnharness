"use client";

import { createContext, useContext, useLayoutEffect, useRef } from "react";

/**
 * Fork (owner, 2026-12-06, Drawing Pad step C): the open input card publishes
 * a live answer controller, so a plugin surface over the page (the Drawing
 * Pad) can show the same answer and send it. Card and pad share ONE state —
 * the controller reads the dock's state and calls the dock's own setters and
 * submit path; nothing is copied.
 *
 * One slot per session page (SurfaceBoundary.answers): the dock that owns
 * the composer publishes, every mounted answer bar subscribes.
 */
export interface AnswerChoice {
	/** Display letter (A, B, …). */
	letter: string;
	/** The option label as the card shows it (Markdown, math allowed). */
	label: string;
	selected: boolean;
}

export interface AnswerControllerSnapshot {
	/** Which card this is (question / problem identity): the bar knows its
	 *  submission was accepted when the card it sent from goes away. */
	id: string;
	/** The question or problem statement (Markdown, math allowed): the bar
	 *  shows it, so a surface over the card need not show it itself. */
	question: string;
	/** Optional details under the question. */
	context?: string;
	/** "choice": options to click (quiz / ask with options). "send": the
	 *  card's own field is the answer (free text, practice, plugin editors). */
	kind: "choice" | "send";
	multi: boolean;
	options: readonly AnswerChoice[];
	/** Ask only: the card's typed "Other…" answer is chosen. */
	otherSelected?: boolean;
	/** Quiz only: the deliberate non-answer. */
	dontKnow?: boolean;
	/** Quiz only: an index into stops; disabled while dontKnow. */
	confidence?: { index: number; stops: readonly number[] };
	/** The answer can be sent now (selection made, text typed, or a pending
	 *  plugin input such as an unsent drawing). */
	canSubmit: boolean;
	/** A submission is being prepared or the chat is compacting. */
	busy: boolean;
}

export interface AnswerControllerActions {
	toggleOption(index: number): void;
	toggleDontKnow(): void;
	setConfidenceIndex(index: number): void;
	/** Run the card's own submit path. `scope` is the element the learner
	 *  acted in (the pad's bar): it counts as the current interaction scope,
	 *  because the pad covers the card. Resolves true once the answer is
	 *  accepted, false when nothing was sent. */
	submit(scope: HTMLElement | null): Promise<boolean>;
}

export interface AnswerController extends AnswerControllerActions {
	snapshot: AnswerControllerSnapshot;
}

export interface AnswerSlot {
	get(): AnswerController | null;
	subscribe(listener: () => void): () => void;
	/** Publish (or clear) the current controller. Returns an unpublish that
	 *  only clears when this exact controller is still current. */
	set(controller: AnswerController | null): () => void;
}

export function createAnswerSlot(): AnswerSlot {
	let current: AnswerController | null = null;
	const listeners = new Set<() => void>();
	const publish = () => { for (const listener of [...listeners]) listener(); };
	return {
		get: () => current,
		subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
		set(controller) {
			current = controller;
			publish();
			return () => { if (current === controller) { current = null; publish(); } };
		},
	};
}

/** The session page's slot (ChatView provides it around the docks). */
export const AnswerSlotContext = createContext<AnswerSlot | null>(null);

/**
 * Publish this dock's controller while `enabled`. The snapshot is compared
 * structurally so an unchanged render does not wake subscribers; actions
 * always reach the latest closures through a ref.
 */
export function usePublishAnswerController(snapshot: AnswerControllerSnapshot | null, actions: AnswerControllerActions): void {
	const slot = useContext(AnswerSlotContext);
	const latest = useRef(actions);
	latest.current = actions;
	const key = snapshot ? JSON.stringify(snapshot) : "";
	useLayoutEffect(() => {
		if (!slot || !snapshot) return;
		const controller: AnswerController = {
			snapshot,
			toggleOption: (index) => latest.current.toggleOption(index),
			toggleDontKnow: () => latest.current.toggleDontKnow(),
			setConfidenceIndex: (index) => latest.current.setConfidenceIndex(index),
			submit: (scope) => latest.current.submit(scope),
		};
		return slot.set(controller);
		// The structural key stands for the snapshot.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [slot, key]);
}

/** No-op actions for docks whose bar only sends. */
export const SEND_ONLY_ACTIONS: Omit<AnswerControllerActions, "submit"> = {
	toggleOption() {},
	toggleDontKnow() {},
	setConfidenceIndex() {},
};
