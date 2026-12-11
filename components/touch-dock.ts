/**
 * Full-width cards on touch screens (fork, owner 2026-12-11, iPad screenshot:
 * "mach das der Check unten von ganz links nach rechts geht" — "Nur iPad +
 * iPhone"). While a card owns the bottom dock (a native question, a plugin
 * question, a practice problem), a touch device (pointer: coarse) widens the
 * dock container to the transcript's text column (dockContainerMax), so the
 * card runs from the left edge to the right. Mac/PC keep the 46rem dock and
 * the adaptive layout with the plan diagram beside it; the bare composer
 * stays 46rem everywhere.
 */

import { useEffect, useState } from "react";
import { dockContainerMax } from "@/components/question-layout";

export const COARSE_POINTER_QUERY = "(pointer: coarse)";

/** The dock container's width (px) for a touch device, or null when the
 *  default rules apply (no touch, no card, or the block not measured yet). Pure. */
export function touchDockWidth(
	coarse: boolean,
	ownsDock: boolean,
	blockWidth: number,
	rem: number,
	transcriptMaxWidth: number | null,
): number | null {
	if (!coarse || !ownsDock || blockWidth <= 0) return null;
	return Math.max(dockContainerMax(blockWidth, rem, transcriptMaxWidth), 0);
}

/** Whether the primary pointer is coarse (touch); follows changes. False
 *  until mounted, so the server render and the first paint agree. */
export function useCoarsePointer(): boolean {
	const [coarse, setCoarse] = useState(false);
	useEffect(() => {
		const query = globalThis.matchMedia?.(COARSE_POINTER_QUERY);
		if (!query) return;
		const update = () => setCoarse(query.matches);
		update();
		query.addEventListener("change", update);
		return () => query.removeEventListener("change", update);
	}, []);
	return coarse;
}
