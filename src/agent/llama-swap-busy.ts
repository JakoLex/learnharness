/**
 * IS THE GPU BUSY? (overflow wave, owner-approved 2026-10-28) — the
 * llama-swap side of the busy overflow: before a call on a llama-swap
 * model, ask llama-swap which requests are in flight and, when the GPU is
 * taken, let the slot's fallback answer instead (model-fallback.ts). The
 * rule is the owner's Open WebUI filter `gpu_overflow` (v2.2) `_busy`:
 *
 * - the in-flight list comes from GET <llama-swap>/api/events (SSE): read
 *   until the first `inflight` snapshot, then close; 2 s budget;
 * - requests on CPU models (embeddings, OCR, loaders) never count;
 * - no GPU request in flight → free;
 * - a PARALLEL model (several lanes) is free while every GPU request is on
 *   that same model — and, when its lane count is known ("model=2"), only
 *   while fewer requests than lanes run (owner, 2026-12-01: fill NInfer's
 *   two lanes, then Slopgate). Requests LH dispatched in the last
 *   UNSEEN_OWN_MS count too: llama-swap may not list them yet;
 * - otherwise busy; unreachable or too slow counts as busy too.
 *
 * Fork-specific like local-providers.ts; the model lists come from env
 * (LH_LLAMA_SWAP_CPU_MODELS, LH_LLAMA_SWAP_PARALLEL_MODELS, comma lists;
 * a parallel entry may end in "=<lanes>").
 */

export interface InflightRequest {
	model?: string;
	/** llama-swap's request id (the lane watch tells requests apart by it). */
	id?: string | number;
	timestamp?: string;
}

export interface BusyVerdict {
	busy: boolean;
	/** Human reason for the transcript note / the down-mark. */
	reason?: string;
	/** True when llama-swap could not be asked at all. */
	unreachable?: boolean;
	/** True when only the model's own lanes are full (no other GPU model
	 *  runs): a running answer stays and waits for a lane (owner, 2026-12-01). */
	lanesFull?: boolean;
}

export interface OverflowRules {
	cpuModels: ReadonlySet<string>;
	parallelModels: ReadonlySet<string>;
	/** Lane counts of parallel models that have one ("model=2"). */
	lanes?: ReadonlyMap<string, number>;
}

/** The owner's `_busy` over one in-flight snapshot (pure). `ownUnseen`:
 *  LH's own requests on `model` too fresh to be listed yet. */
export function busyFromSnapshot(requests: readonly InflightRequest[], model: string, rules: OverflowRules, ownUnseen = 0): BusyVerdict {
	const gpu = requests.filter((r) => !r.model || !rules.cpuModels.has(r.model));
	if (rules.parallelModels.has(model) && gpu.every((r) => r.model === model)) {
		const lanes = rules.lanes?.get(model);
		if (lanes === undefined || gpu.length + ownUnseen < lanes) return { busy: false };
		return { busy: true, lanesFull: true, reason: `GPU busy (all ${lanes} lanes of ${model})` };
	}
	if (gpu.length === 0) return { busy: false };
	const models = [...new Set(gpu.map((r) => r.model ?? "unknown"))];
	return { busy: true, reason: `GPU busy (${models.join(", ")})` };
}

// ─── LH's own requests (process-wide, like the outage registry) ─────────────

/** How long a just-dispatched LH request counts as possibly not yet listed. */
export const UNSEEN_OWN_MS = 2_000;
/** A background request that waits for a lane takes one that ANOTHER
 *  client just freed only after this long (owner, 2026-12-01): a chat's
 *  tool round frees its lane for a moment and must find it again. */
export const FOREIGN_LANE_GRACE_MS = 15_000;

interface OwnRequests {
	next: number;
	running: Map<number, { model: string; at: number }>;
	releasedAt: Map<string, number>;
}
const OWN_KEY = Symbol.for("lh.llama-swap-own-requests.v1");
const ownGlobal = globalThis as typeof globalThis & { [OWN_KEY]?: OwnRequests };
const own = (ownGlobal[OWN_KEY] ??= { next: 0, running: new Map(), releasedAt: new Map() });

/** An LH request to `model` is dispatched now; call the result when it ends. */
export function trackLlamaSwapRequest(model: string, now: () => number = Date.now): () => void {
	const id = own.next++;
	own.running.set(id, { model, at: now() });
	let done = false;
	return () => {
		if (done) return;
		done = true;
		own.running.delete(id);
		own.releasedAt.set(model, now());
	};
}

/** LH requests on `model` dispatched within UNSEEN_OWN_MS and still running. */
export function unseenOwnRequests(model: string, now = Date.now()): number {
	let n = 0;
	for (const r of own.running.values()) if (r.model === model && now - r.at < UNSEEN_OWN_MS) n++;
	return n;
}

/** True when an LH request on `model` ended at or after `since`. */
export function ownRequestEndedSince(model: string, since: number): boolean {
	return (own.releasedAt.get(model) ?? -Infinity) >= since;
}

/** Test seam: forget every tracked request. */
export function clearOwnRequests(): void {
	own.running.clear();
	own.releasedAt.clear();
}

/** One background waiter's memory across its polls. */
export interface LaneWatch {
	ids?: ReadonlySet<string>;
	at?: number;
	foreignFreedAt?: number;
}

function requestKey(r: InflightRequest): string {
	return r.id !== undefined ? String(r.id) : `${r.model ?? "?"}|${r.timestamp ?? "?"}`;
}

/** The grace rule over one poll: a request on `model` that vanished since
 *  the previous poll, with no LH request ending in between, was another
 *  client's — a free lane then stays "busy" for FOREIGN_LANE_GRACE_MS. */
export function watchLanes(watch: LaneWatch, requests: readonly InflightRequest[], model: string, verdict: BusyVerdict, now = Date.now()): BusyVerdict {
	const ids = new Set(requests.filter((r) => r.model === model).map(requestKey));
	const previous = watch.ids;
	const previousAt = watch.at;
	watch.ids = ids;
	watch.at = now;
	if (previous && previousAt !== undefined && [...previous].some((id) => !ids.has(id)) && !ownRequestEndedSince(model, previousAt)) {
		watch.foreignFreedAt = now;
	}
	if (!verdict.busy && watch.foreignFreedAt !== undefined && now - watch.foreignFreedAt < FOREIGN_LANE_GRACE_MS) {
		return { busy: true, lanesFull: true, reason: `GPU busy (a lane of ${model} was just freed by another client)` };
	}
	return verdict;
}

/** Read llama-swap's event stream until the first in-flight snapshot. */
export async function inflightSnapshot(eventsUrl: string, timeoutMs = 2000, fetchImpl: typeof fetch = globalThis.fetch): Promise<InflightRequest[]> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const res = await fetchImpl(eventsUrl, { signal: controller.signal, headers: { Accept: "text/event-stream" } });
		if (!res.ok || !res.body) throw new Error(`llama-swap events answered ${res.status}`);
		const reader = res.body.getReader();
		const decoder = new TextDecoder();
		let buffer = "";
		for (;;) {
			const { value, done } = await reader.read();
			if (done) throw new Error("llama-swap events ended before the in-flight snapshot");
			buffer += decoder.decode(value, { stream: true });
			let end: number;
			while ((end = buffer.indexOf("\n\n")) >= 0) {
				const frame = buffer.slice(0, end);
				buffer = buffer.slice(end + 2);
				const data = frame
					.split("\n")
					.filter((line) => line.startsWith("data:"))
					.map((line) => line.slice(5).trimStart())
					.join("\n");
				if (!data) continue;
				let event: { type?: string; data?: unknown };
				try {
					event = JSON.parse(data) as { type?: string; data?: unknown };
				} catch {
					continue;
				}
				let payload = event.data;
				// llama-swap sends `data` as a JSON string on some versions.
				if (typeof payload === "string") {
					try {
						payload = JSON.parse(payload);
					} catch {
						continue;
					}
				}
				const p = payload as { operation?: string; requests?: unknown } | null;
				if (event.type === "inflight" && p?.operation === "snapshot") {
					void reader.cancel().catch(() => {});
					return Array.isArray(p.requests) ? (p.requests as InflightRequest[]) : [];
				}
			}
		}
	} finally {
		clearTimeout(timer);
		controller.abort();
	}
}

/** The env-configured rules and the events URL for a llama-swap base URL. */
export function llamaSwapOverflowSetup(baseUrl: string, env: Record<string, string | undefined> = process.env): { eventsUrl: string; rules: OverflowRules } {
	const list = (raw: string | undefined) => new Set((raw ?? "").split(",").map((s) => s.trim()).filter(Boolean));
	const parallelModels = new Set<string>();
	const lanes = new Map<string, number>();
	for (const entry of list(env.LH_LLAMA_SWAP_PARALLEL_MODELS)) {
		const counted = /^(.+?)\s*=\s*(\d+)$/.exec(entry);
		const count = counted ? Number(counted[2]) : 0;
		if (counted && count > 0) {
			parallelModels.add(counted[1]!);
			lanes.set(counted[1]!, count);
		} else parallelModels.add(entry);
	}
	return {
		eventsUrl: `${baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "")}/api/events`,
		rules: { cpuModels: list(env.LH_LLAMA_SWAP_CPU_MODELS), parallelModels, lanes },
	};
}

/** One busy check for `model` (unreachable → busy). A background waiter
 *  passes its `watch`, which adds the foreign-lane grace (watchLanes). */
export async function llamaSwapBusy(model: string, setup: { eventsUrl: string; rules: OverflowRules }, fetchImpl?: typeof fetch, watch?: LaneWatch): Promise<BusyVerdict> {
	let requests: InflightRequest[];
	try {
		requests = await inflightSnapshot(setup.eventsUrl, 2000, fetchImpl);
	} catch {
		return { busy: true, unreachable: true, reason: "GPU host unreachable" };
	}
	// Counted right after the snapshot arrives, synchronously with the
	// caller's reservation, so two simultaneous calls cannot both take the
	// last lane.
	const verdict = busyFromSnapshot(requests, model, setup.rules, unseenOwnRequests(model));
	return watch ? watchLanes(watch, requests, model, verdict) : verdict;
}
