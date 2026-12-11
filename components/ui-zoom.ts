/**
 * The per-device UI scale (fork, owner 2026-12-04: "alles skalieren" —
 * automatic by window width plus a slider). The automatic part is pure CSS
 * (app/globals.css, the html font-size); this factor multiplies it. It lives
 * in this browser's localStorage, not in the account: a phone and a big
 * monitor want different scales. The boot script applies it before the
 * first paint, so the page never jumps.
 */

export const UI_ZOOM_KEY = "lh.uiZoom";
export const UI_ZOOM_MIN = 0.5; // owner 2026-12-11: down to 50 % (was 80 %)
export const UI_ZOOM_MAX = 1.5;
export const UI_ZOOM_STEP = 0.05;

/** A stored value → a usable factor (1 when absent or out of range). Pure. */
export function parseUiZoom(raw: string | null | undefined): number {
	const value = Number.parseFloat(raw ?? "");
	if (!Number.isFinite(value) || value < UI_ZOOM_MIN - 1e-9 || value > UI_ZOOM_MAX + 1e-9) return 1;
	return Math.round(value * 20) / 20; // 5 % steps, exact decimals
}

/** Inline, pre-hydration: read the stored factor and set --lh-ui-zoom. */
export const UI_ZOOM_BOOT = `try{var z=parseFloat(localStorage.getItem(${JSON.stringify(UI_ZOOM_KEY)}));if(z>=${UI_ZOOM_MIN}&&z<=${UI_ZOOM_MAX})document.documentElement.style.setProperty("--lh-ui-zoom",String(z))}catch(e){}`;

export function readUiZoom(): number {
	try { return parseUiZoom(globalThis.localStorage?.getItem(UI_ZOOM_KEY)); }
	catch { return 1; }
}

/** Store and apply at once (1 = default: the key is removed). */
export function writeUiZoom(factor: number): number {
	const value = parseUiZoom(String(factor));
	try {
		if (value === 1) globalThis.localStorage?.removeItem(UI_ZOOM_KEY);
		else globalThis.localStorage?.setItem(UI_ZOOM_KEY, String(value));
	} catch { /* private mode: applies for this page only */ }
	if (value === 1) document.documentElement.style.removeProperty("--lh-ui-zoom");
	else document.documentElement.style.setProperty("--lh-ui-zoom", String(value));
	return value;
}
