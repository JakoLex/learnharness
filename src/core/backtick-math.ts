/**
 * Inline math closed with a backtick (fork, owner 2026-12-12).
 *
 * Qwen 4 sometimes ends an inline formula with a backtick instead of a
 * dollar: `$\Theta_3` instead of `$\Theta_3$`. The formula then runs on to
 * the next dollar and the rest of the sentence renders as math or raw TeX.
 * Once one such slip sits in the history, the model copies it in almost
 * every later message (12-12: 18 slips in one chapter session, none in
 * ~2700 texts before).
 *
 * closeBacktickMath repairs exactly that shape, deterministically, so the
 * same input always gives the same output (prompt caches stay valid). It
 * runs at display time (MessageResponse) and when the history is built for
 * the model (toLlmMessages). The saved record keeps what the model wrote.
 *
 * A dollar is repaired only when all of these hold on its line:
 * - it opens inline math: a single unescaped `$` outside any code span,
 *   directly followed by a non-space;
 * - the next `$` or backtick after it is a single backtick, with no space
 *   right before it, followed by whitespace, closing punctuation or the
 *   end of the line;
 * - the text between them looks like TeX (a backslash command, `^`, `_`,
 *   `=` or a brace).
 * Fenced code blocks and `$$` display math are left alone.
 */

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const AFTER_CLOSE = /[\s.,;:!?)\]}'"»“”’]/;
const TEX_EVIDENCE = /\\[A-Za-z]|[\^_={}]/;

export function closeBacktickMath(text: string): string {
	if (!text.includes("`") || !text.includes("$")) return text;
	const lines = text.split("\n");
	let fence: string | null = null;
	let changed = false;
	for (let n = 0; n < lines.length; n++) {
		const line = lines[n]!;
		const opener = FENCE.exec(line);
		if (fence !== null) {
			if (opener && opener[1]![0] === fence[0] && opener[1]!.length >= fence.length) fence = null;
			continue;
		}
		if (opener) {
			fence = opener[1]!;
			continue;
		}
		const fixed = repairLine(line);
		if (fixed !== line) {
			lines[n] = fixed;
			changed = true;
		}
	}
	return changed ? lines.join("\n") : text;
}

function repairLine(line: string): string {
	if (!line.includes("`") || !line.includes("$")) return line;
	let out = line;
	let i = 0;
	while (i < out.length) {
		const c = out[i]!;
		if (c === "\\") {
			i += 2;
			continue;
		}
		if (c === "`") {
			// A code span: skip to its closing run of the same length, if any.
			let run = 1;
			while (out[i + run] === "`") run++;
			const close = findRun(out, i + run, run);
			i = close === -1 ? i + run : close + run;
			continue;
		}
		if (c !== "$") {
			i++;
			continue;
		}
		if (out[i + 1] === "$") {
			// Display math on one line: jump past its closing $$.
			const close = out.indexOf("$$", i + 2);
			i = close === -1 ? out.length : close + 2;
			continue;
		}
		const end = nextDelimiter(out, i + 1);
		if (end === -1) break;
		if (out[end] === "$") {
			i = end + 1;
			continue;
		}
		const body = out.slice(i + 1, end);
		const after = out[end + 1];
		const single = after !== "`";
		const tight = body.length > 0 && !/^\s/.test(body) && !/\s$/.test(body);
		const closes = after === undefined || AFTER_CLOSE.test(after);
		if (single && tight && closes && TEX_EVIDENCE.test(body)) {
			out = out.slice(0, end) + "$" + out.slice(end + 1);
			i = end + 1;
			continue;
		}
		// Not our shape: this dollar is plain text; go on after it.
		i++;
	}
	return out;
}

/** The index of the next unescaped `$` or backtick at or after `from`. */
function nextDelimiter(line: string, from: number): number {
	for (let i = from; i < line.length; i++) {
		const c = line[i]!;
		if (c === "\\") {
			i++;
			continue;
		}
		if (c === "$" || c === "`") return i;
	}
	return -1;
}

/** The start of the next backtick run of exactly `length`, or -1. */
function findRun(line: string, from: number, length: number): number {
	for (let i = from; i < line.length; i++) {
		if (line[i] !== "`") continue;
		let run = 1;
		while (line[i + run] === "`") run++;
		if (run === length) return i;
		i += run - 1;
	}
	return -1;
}

/** closeBacktickMath over every string in a tool call's arguments (arrays
 *  and plain objects walked); the same reference back when nothing changed. */
export function closeBacktickMathDeep<T>(value: T): T {
	if (typeof value === "string") return closeBacktickMath(value) as T;
	if (Array.isArray(value)) {
		let changed = false;
		const next = value.map((item) => {
			const fixed = closeBacktickMathDeep(item);
			if (fixed !== item) changed = true;
			return fixed;
		});
		return (changed ? next : value) as T;
	}
	if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
		let changed = false;
		const next: Record<string, unknown> = {};
		for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
			const fixed = closeBacktickMathDeep(item);
			if (fixed !== item) changed = true;
			next[key] = fixed;
		}
		return (changed ? next : value) as T;
	}
	return value;
}
