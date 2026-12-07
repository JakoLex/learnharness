"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ChevronDownIcon, ChevronUpIcon } from "lucide-react";
import type { PluginSurfaceTarget } from "@/src/core";
import { Button } from "@/components/ui/button";
import { ToolContentResponse } from "@/components/ai-elements/message";
import { cn } from "@/lib/utils";
import { QuestionPreview } from "@/components/question-preview";
import type { AnswerControllerSnapshot, AnswerSlot } from "./answer-controller";
import { findSurfaceBoundary } from "./plugin-surface-targets";

/**
 * Fork (owner, 2026-12-06, Drawing Pad step C): the open card's answer as a
 * collapsible bar inside a plugin surface. Since 2026-12-07 (owner) the bar
 * carries the question too: collapsed, a one-line question, the chosen answer,
 * the confidence and Send; expanded, the whole question (math included), the
 * options, "I don't know" and the confidence slider. Free text, practice and
 * plugin editors: the question and Send.
 * The state is the card's own (answer-controller.ts); Send runs the card's
 * submit path. No keyboard shortcut sends from here (owner default).
 */
export function SessionAnswerControls({ target, onSubmitted, onError, signal }: {
	target: PluginSurfaceTarget;
	onSubmitted?: (accepted: boolean) => void | Promise<void>;
	onError: (error: unknown) => void;
	signal: AbortSignal;
}) {
	const slot = findSurfaceBoundary(target)?.answers;
	if (!slot) return null;
	return <AnswerBar slot={slot} onSubmitted={onSubmitted} onError={onError} signal={signal} />;
}

const noSlotSubscribe = () => () => {};

function AnswerBar({ slot, onSubmitted, onError, signal }: {
	slot: AnswerSlot;
	onSubmitted?: (accepted: boolean) => void | Promise<void>;
	onError: (error: unknown) => void;
	signal: AbortSignal;
}) {
	const controller = useSyncExternalStore(slot?.subscribe ?? noSlotSubscribe, slot.get, () => null);
	const root = useRef<HTMLDivElement>(null);
	const [sending, setSending] = useState(false);
	const mounted = useRef(true);
	useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
	const snapshot = controller?.snapshot;
	// Start open — the question lives here, not behind the drawing — unless an
	// answer already stands; afterwards the learner decides.
	const [expanded, setExpanded] = useState(() => !!snapshot && !chosen(snapshot));
	const cardId = snapshot?.id;
	const lastCard = useRef(cardId);
	useEffect(() => {
		if (lastCard.current === cardId) return;
		lastCard.current = cardId;
		setExpanded(!!snapshot && !chosen(snapshot));
	}, [cardId, snapshot]);
	if (!controller || !snapshot) return null;

	const send = () => {
		const current = slot.get();
		if (!current || sending || !current.snapshot.canSubmit || current.snapshot.busy || signal.aborted) return;
		const id = current.snapshot.id;
		setSending(true);
		let done = false;
		const finish = (accepted: boolean) => {
			if (done) return;
			done = true;
			stop();
			if (mounted.current) setSending(false);
			if (signal.aborted || !onSubmitted) return;
			try { void Promise.resolve(onSubmitted(accepted)).catch(onError); } catch (error) { onError(error); }
		};
		// The card goes away once its answer is accepted — usually long before
		// the tutor's turn (and with it the submit promise) has finished.
		const stop = slot.subscribe(() => { if (slot.get()?.snapshot.id !== id) finish(true); });
		current.submit(root.current).then(
			(accepted) => finish(accepted || slot.get()?.snapshot.id !== id),
			(error) => { onError(error); finish(false); },
		);
	};

	const { kind, options, dontKnow, confidence, canSubmit, busy } = snapshot;
	const disabled = !canSubmit || busy || sending;
	const confidenceText = confidence && !dontKnow ? `${confidence.stops[confidence.index]}%` : undefined;
	return (
		<div ref={root} data-session-answer-controls="" className="flex w-full flex-col gap-2 border-t border-border bg-card px-3 py-2 font-ui text-sm text-card-foreground">
			{expanded && (
				<div className="flex max-h-[45vh] flex-col gap-2 overflow-y-auto" data-session-answer-body="">
					<div data-session-answer-question="" className="lh-prose font-medium">
						<ToolContentResponse>{snapshot.question}</ToolContentResponse>
					</div>
					{snapshot.context && (
						<div className="lh-prose text-xs text-muted-foreground">
							<ToolContentResponse>{snapshot.context}</ToolContentResponse>
						</div>
					)}
					{kind === "choice" && (
						<div role={snapshot.multi ? "group" : "radiogroup"} aria-label="Answer" className="flex flex-wrap gap-1.5" data-session-answer-options="">
							{options.map((option, index) => (
								<button key={`${option.letter}:${index}`} type="button"
									role={snapshot.multi ? "checkbox" : "radio"} aria-checked={option.selected}
									onClick={() => controller.toggleOption(index)}
									className={cn("inline-flex max-w-full items-center gap-1.5 rounded-md border px-2 py-1 text-left transition-colors",
										option.selected ? "border-primary bg-accent" : "border-border hover:bg-accent/50")}>
									<span className={cn("inline-flex size-5 shrink-0 items-center justify-center rounded-full border text-[11px] font-semibold",
										option.selected ? "border-primary bg-primary text-primary-foreground" : "border-muted-foreground/40 text-muted-foreground")}>
										{option.letter}
									</span>
									<span className="min-w-0 max-w-[18rem] truncate [&_p]:inline [&_p]:m-0">
										<ToolContentResponse>{option.label}</ToolContentResponse>
									</span>
								</button>
							))}
							{dontKnow !== undefined && (
								<button type="button" aria-pressed={dontKnow} onClick={() => controller.toggleDontKnow()}
									className={cn("inline-flex items-center rounded-md border border-dashed px-2 py-1 transition-colors",
										dontKnow ? "border-primary text-foreground" : "border-border text-muted-foreground hover:bg-accent/50")}>
									I don't know
								</button>
							)}
						</div>
					)}
					{kind === "choice" && confidence && (
						<label className={cn("flex items-center gap-2 text-xs", dontKnow ? "text-muted-foreground/50" : "text-muted-foreground")}>
							<span>Confidence</span>
							<input type="range" min={0} max={confidence.stops.length - 1} step={1} value={confidence.index} disabled={dontKnow}
								aria-valuetext={`${confidence.stops[confidence.index]} percent`}
								onChange={(event) => controller.setConfidenceIndex(Number(event.currentTarget.value))}
								className="w-40 accent-primary" />
							<span className="w-9 tabular-nums">{dontKnow ? "—" : `${confidence.stops[confidence.index]}%`}</span>
						</label>
					)}
				</div>
			)}
			<div className="flex items-center gap-2">
				<button type="button" aria-expanded={expanded} aria-label={expanded ? "Collapse answer" : "Expand answer"}
					onClick={() => setExpanded((open) => !open)}
					className="inline-flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-1.5 py-1 text-left hover:bg-accent/50">
					{expanded ? <ChevronDownIcon className="size-4 shrink-0" /> : <ChevronUpIcon className="size-4 shrink-0" />}
					{!expanded && (
						<span data-session-answer-preview="" className="min-w-0 flex-1 truncate text-muted-foreground">
							<QuestionPreview>{snapshot.question}</QuestionPreview>
						</span>
					)}
					{kind === "choice" && <span className="shrink-0">{summary(snapshot)}</span>}
					{kind === "choice" && confidenceText && <span className="shrink-0 text-xs text-muted-foreground">· {confidenceText}</span>}
					{kind === "send" && expanded && <span className="min-w-0 truncate text-xs text-muted-foreground">Sends the card's answer{canSubmit ? "" : " (nothing to send yet)"}</span>}
				</button>
				<Button type="button" size="sm" className="shrink-0" disabled={disabled} onClick={send}>
					{sending ? "Sending…" : "Send"}
				</Button>
			</div>
		</div>
	);
}

function chosen(snapshot: AnswerControllerSnapshot): boolean {
	return !!snapshot.dontKnow || !!snapshot.otherSelected || snapshot.options.some((option) => option.selected);
}

function summary(snapshot: AnswerControllerSnapshot): string {
	if (snapshot.dontKnow) return "I don't know";
	const letters = snapshot.options.filter((option) => option.selected).map((option) => option.letter);
	if (snapshot.otherSelected) letters.push("Other");
	return letters.length ? `Answer: ${letters.join(", ")}` : "Choose an answer";
}
