/** The per-device UI scale (fork, owner 2026-12-04): parsing, and the boot script's bounds. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseUiZoom, UI_ZOOM_BOOT, UI_ZOOM_KEY } from "../components/ui-zoom.ts";

describe("UI scale", () => {
	it("absent, garbage and out-of-range read as 1; values snap to 5 % steps", () => {
		assert.equal(parseUiZoom(null), 1);
		assert.equal(parseUiZoom("abc"), 1);
		assert.equal(parseUiZoom("0.45"), 1);
		assert.equal(parseUiZoom("0.5"), 0.5); // the floor since 2026-12-11
		assert.equal(parseUiZoom("2"), 1);
		assert.equal(parseUiZoom("1.2"), 1.2);
		assert.ok(Math.abs(parseUiZoom("1.23") - 1.25) < 1e-9);
		assert.equal(parseUiZoom("0.8"), 0.8);
	});
	it("the boot script reads the same key and never throws on its own", () => {
		assert.ok(UI_ZOOM_BOOT.includes(JSON.stringify(UI_ZOOM_KEY)));
		assert.ok(UI_ZOOM_BOOT.startsWith("try{") && UI_ZOOM_BOOT.endsWith("catch(e){}"));
	});
});

describe("the demo browser's home (fork, 2026-12-04)", () => {
	it("Chromium gets a writable home under the temp dir; everything else in the env stays", async () => {
		const { chromeEnv } = await import("../src/agent/subagents/headless.ts");
		const env = chromeEnv({ HOME: "/home/pi", PATH: "/usr/bin" } as unknown as NodeJS.ProcessEnv, "/tmp/x");
		assert.equal(env.HOME, "/tmp/x/lh-chromium-home");
		assert.equal(env.XDG_CONFIG_HOME, "/tmp/x/lh-chromium-home/.config");
		assert.equal(env.PATH, "/usr/bin");
	});
});

describe("touch screens start smaller (owner 2026-12-11: \"Nur iPad + iPhone\", then \"Halb zurück: 87,5 %\")", () => {
	it("the root font size carries --lh-device-scale, 0.875 under pointer: coarse, 1 elsewhere", async () => {
		const { readFileSync } = await import("node:fs");
		const css = readFileSync(new URL("../app/globals.css", import.meta.url), "utf8");
		const root = css.match(/\nhtml \{\n\t--lh-device-scale: 1;\n\tfont-size: ([^;]+);/);
		assert.ok(root, "the html rule sets the default scale and the font size");
		assert.match(root[1] ?? "", /var\(--lh-device-scale\) \* var\(--lh-ui-zoom, 1\)\)$/);
		assert.match(css, /@media \(pointer: coarse\) \{\n\thtml \{\n\t\t--lh-device-scale: 0\.875;\n\t\}\n\}/);
	});
});

describe("full-width cards on touch screens (owner 2026-12-11: \"Check unten von ganz links nach rechts\", \"Nur iPad + iPhone\")", () => {
	it("a touch device with a card in the dock spans the transcript's text column; otherwise the default rules apply", async () => {
		const { touchDockWidth } = await import("../components/touch-dock.ts");
		// Full transcript width: the block less 1rem (dockContainerMax).
		assert.equal(touchDockWidth(true, true, 1180, 14, null), 1166);
		// A set transcript width caps it (rem × root size).
		assert.equal(touchDockWidth(true, true, 1180, 14, 50), 700);
		// Mouse devices, the bare composer and an unmeasured block: no override.
		assert.equal(touchDockWidth(false, true, 1180, 14, null), null);
		assert.equal(touchDockWidth(true, false, 1180, 14, null), null);
		assert.equal(touchDockWidth(true, true, 0, 14, null), null);
	});
});
