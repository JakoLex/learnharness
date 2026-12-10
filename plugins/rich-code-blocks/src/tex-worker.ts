import { tex, dvi2svg, BrowserResourceLoader } from "isomorphic-tikzjax";
import { checkSource, checkSvgSize } from "./contract.ts";
import { prepareTexSource } from "./tex-source.ts";
import { texErrorMessage } from "./tex-diagnostics.ts";

const worker = globalThis as unknown as {
  onmessage: ((event: MessageEvent<{ id: number; source: string; resourcesUrl: string }>) => void) | null;
  postMessage(value: unknown): void;
};
let loader: BrowserResourceLoader | undefined;
let resourceUrl: string | undefined;
let loading: Promise<void> | undefined;

/** Fork (owner, 2026-12-10): fetch and unpack the engine and the support-file
 *  bundle BEFORE the render clock starts; the runner gives loading its own
 *  limit. The loader caches all three, so later jobs resolve at once. */
function loadEngine(current: BrowserResourceLoader): Promise<void> {
  return loading ??= (async () => {
    await current.preload();
    // The first file lookup unpacks the whole bundle; only the name may be missing.
    await current.loadTexFile("amsmath.sty").catch((error: unknown) => {
      if (!(error instanceof Error && error.message.startsWith("File not found"))) throw error;
    });
  })().catch((error: unknown) => { loading = undefined; throw error; });
}

/** A TeX compilation failure (the build's bootstrap adaptation) leaves the
 *  engine clean: every run starts from fresh memory and the patched failure
 *  path empties the file system. Anything else replaces the worker. */
function compileFailure(error: unknown): boolean {
  return error instanceof Error && error.message === "TeX compilation failed.";
}
worker.onmessage = async ({ data }) => {
  try {
    checkSource("tikz", data.source);
    // Always use the plugin's explicit local resource root, never the package CDN default.
    const url = new URL(data.resourcesUrl);
    if (url.origin !== new URL(import.meta.url).origin) throw new Error("TeX resources must be local plugin assets.");
    if (!loader || resourceUrl !== url.href) { resourceUrl = url.href; loader = new BrowserResourceLoader(url.href); loading = undefined; }
    await loadEngine(loader);
    worker.postMessage({ id: data.id, loaded: true });
    const dvi = await tex(prepareTexSource(data.source), { showConsole: false }, loader);
    // The library's DOM parse is NOT a sanitizer. Our main-thread static SVG
    // rebuilder is the only admission path to the page. No DOM/SVGO runs here.
    const raw = await dvi2svg(dvi, { disableSanitize: true, embedFontCss: false });
    // This pinned DVI writer omits the single outer closing SVG tag (its usual
    // HTML parser repairs it). Close only that known fragment shape, then use
    // strict inert XML parsing in our sanitizer; never parse generated HTML.
    const svg = /^<svg\b/.test(raw) && (raw.match(/<svg\b/g) ?? []).length === 1 && !/<\/svg\s*>/.test(raw) ? raw + "</svg>" : raw;
    checkSvgSize(svg);
    worker.postMessage({ id: data.id, svg });
  } catch (error) {
    worker.postMessage({ id: data.id, error: texErrorMessage(error, data.source), ...(compileFailure(error) ? { recoverable: true } : {}) });
  }
};
