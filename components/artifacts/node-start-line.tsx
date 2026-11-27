"use client";

import { ArrowRightIcon } from "lucide-react";
import type { BeginNodeResult } from "@/src/core";

/**
 * The node line (fork, owner 2026-11-27): a begin_node call — the teacher
 * starting a plan node — renders as one thin centered line "→ <node title>"
 * where the node's teaching begins, so the transcript shows the node seams
 * when scrolling back. Only an accepted call draws it; a refusal (unknown
 * nodeId) is the teacher's bookkeeping and stays invisible — it retries.
 */
export function NodeStartLine({ part }: { part: { output?: unknown; state?: unknown } }) {
	if (part.state !== "output-available") return null;
	const output = part.output as BeginNodeResult | undefined;
	if (!output?.ok) return null;
	const label = output.title?.trim() || output.nodeId;
	if (!label) return null;
	return (
		<div className="my-3 flex w-full items-center gap-3" data-testid="node-start-line">
			<span className="h-0 flex-1 border-t border-border/50" aria-hidden />
			<span className="flex items-center gap-1.5 text-xs text-muted-foreground">
				<ArrowRightIcon className="size-3" aria-hidden />
				{label}
			</span>
			<span className="h-0 flex-1 border-t border-border/50" aria-hidden />
		</div>
	);
}
