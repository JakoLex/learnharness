"use client";

import { BookmarkIcon } from "lucide-react";
import type { LearnerProfileToolDetails } from "@/src/core";

/**
 * The learner-profile line (fork, owner 2026-12-04): a learner_profile call
 * — a tutor noting, changing or dropping an entry of the learner profile —
 * renders as one thin centered line, "Gemerkt: …" / "Noted: …", so the
 * learner sees every change where it happened. Only an accepted call draws
 * it; a refusal is the tutor's bookkeeping and stays invisible — it retries.
 */
const LABELS = {
	de: { add: "Gemerkt", edit: "Im Profil geändert", remove: "Aus dem Profil entfernt" },
	en: { add: "Noted", edit: "Profile updated", remove: "Removed from profile" },
} as const;

export function LearnerProfileLine({ part }: { part: { output?: unknown; state?: unknown } }) {
	if (part.state !== "output-available") return null;
	const output = part.output as LearnerProfileToolDetails | undefined;
	if (!output?.ok || !output.text) return null;
	const labels = output.language === "de" ? LABELS.de : LABELS.en;
	const label = labels[output.action] ?? labels.add;
	return (
		<div className="my-3 flex w-full items-center gap-3" data-testid="learner-profile-line">
			<span className="h-0 flex-1 border-t border-border/50" aria-hidden />
			<span className="flex min-w-0 max-w-[80%] items-center gap-1.5 text-xs text-muted-foreground">
				<BookmarkIcon className="size-3 shrink-0" aria-hidden />
				<span className="min-w-0">
					<span className="font-medium">{label}:</span> {output.text}
				</span>
			</span>
			<span className="h-0 flex-1 border-t border-border/50" aria-hidden />
		</div>
	);
}
