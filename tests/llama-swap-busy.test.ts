import assert from "node:assert/strict";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, it } from "node:test";
import { createFauxCore, fauxAssistantMessage, normalizeContext, type StreamFunction } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import {
	busyFromSnapshot,
	clearOwnRequests,
	FOREIGN_LANE_GRACE_MS,
	inflightSnapshot,
	llamaSwapBusy,
	llamaSwapOverflowSetup,
	ownRequestEndedSince,
	trackLlamaSwapRequest,
	unseenOwnRequests,
	UNSEEN_OWN_MS,
	watchLanes,
	type BusyVerdict,
	type LaneWatch,
} from "../src/agent/llama-swap-busy.ts";
import { clearFallbackPlaces, clearModelOutages, fallbackPlacesInUse, modelOutages, withModelFallback } from "../src/agent/model-fallback.ts";
import { fallbackBackgroundLimit } from "../src/agent/models.ts";
import { modelFallbackOf } from "../src/core/model-fallback.ts";

// The busy overflow (overflow wave, owner-approved 2026-10-28): a
// llama-swap primary asks whether the GPU is taken — the owner's OWUI
// gpu_overflow rule — waits up to 15 s, then leaves for the slot's
// fallback for the rest of the turn.

const PARALLEL = "ninfer/qwen3.8:27b-3090-rk8v4@256k";
const STRATA = "strata/qwen3.8-flash-next:125b-iq3_s@128k";
const rules = { cpuModels: new Set(["bge:m3-q6_k@8k", "doc-loader"]), parallelModels: new Set([PARALLEL]) };

describe("the busy rule (OWUI gpu_overflow _busy)", () => {
	it("free without GPU requests; CPU models never count", () => {
		assert.deepEqual(busyFromSnapshot([], STRATA, rules), { busy: false });
		assert.deepEqual(busyFromSnapshot([{ model: "bge:m3-q6_k@8k" }, { model: "doc-loader" }], STRATA, rules), { busy: false });
	});
	it("any GPU request makes it busy, naming what runs", () => {
		assert.deepEqual(busyFromSnapshot([{ model: STRATA }], STRATA, rules), { busy: true, reason: `GPU busy (${STRATA})` });
		assert.equal(busyFromSnapshot([{ model: PARALLEL }], STRATA, rules).busy, true);
	});
	it("a parallel model stays free while only it runs", () => {
		assert.equal(busyFromSnapshot([{ model: PARALLEL }], PARALLEL, rules).busy, false);
		assert.equal(busyFromSnapshot([{ model: PARALLEL }, { model: STRATA }], PARALLEL, rules).busy, true);
	});
	it("env lists and the events URL", () => {
		const setup = llamaSwapOverflowSetup("http://gpu.test:8080/v1", {
			LH_LLAMA_SWAP_CPU_MODELS: "bge:m3-q6_k@8k, doc-loader",
			LH_LLAMA_SWAP_PARALLEL_MODELS: PARALLEL,
		});
		assert.equal(setup.eventsUrl, "http://gpu.test:8080/api/events");
		assert.deepEqual([...setup.rules.cpuModels], ["bge:m3-q6_k@8k", "doc-loader"]);
		assert.deepEqual([...setup.rules.parallelModels], [PARALLEL]);
	});
});

/** A fake llama-swap /api/events: modelStatus first, then the snapshot. */
async function fakeSwap(frames: string[], hold = false): Promise<{ url: string; close: () => Promise<void> }> {
	const server = http.createServer((_req, res) => {
		res.writeHead(200, { "Content-Type": "text/event-stream" });
		for (const frame of frames) res.write(`event: message\ndata: ${frame}\n\n`);
		if (!hold) res.end();
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}/api/events`,
		close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
	};
}

describe("reading llama-swap's in-flight snapshot", () => {
	it("skips other events and returns the snapshot's requests", async () => {
		const swap = await fakeSwap([
			JSON.stringify({ type: "modelStatus", data: [{ id: STRATA, state: "ready" }] }),
			JSON.stringify({ type: "inflight", data: { operation: "snapshot", requests: [{ id: "906", model: STRATA, elapsed_ms: 8826 }] } }),
		], true);
		try {
			const requests = await inflightSnapshot(swap.url, 2000);
			assert.deepEqual(requests.map((r) => r.model), [STRATA]);
		} finally {
			await swap.close();
		}
	});
	it("accepts the payload as a JSON string too", async () => {
		const swap = await fakeSwap([JSON.stringify({ type: "inflight", data: JSON.stringify({ operation: "snapshot", requests: [] }) })], true);
		try {
			assert.deepEqual(await inflightSnapshot(swap.url, 2000), []);
		} finally {
			await swap.close();
		}
	});
	it("no snapshot within the budget, or nobody home → busy (unreachable)", async () => {
		const silent = await fakeSwap([], true);
		try {
			const started = Date.now();
			const verdict = await llamaSwapBusy(STRATA, { eventsUrl: silent.url, rules });
			assert.equal(verdict.busy, true);
			assert.equal(verdict.unreachable, true);
			assert.ok(Date.now() - started < 4000);
		} finally {
			await silent.close();
		}
		const closed = await llamaSwapBusy(STRATA, { eventsUrl: "http://127.0.0.1:9/api/events", rules });
		assert.deepEqual(closed, { busy: true, unreachable: true, reason: "GPU host unreachable" });
	});
});

describe("the overflow in the fallback stream", () => {
	afterEach(() => clearModelOutages());
	const context = normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 0 }] });

	function engine(verdicts: BusyVerdict[], waitMs = 200) {
		const primary = createFauxCore({ provider: "llama-swap", models: [{ id: "big" }] });
		primary.setResponses(Array.from({ length: 5 }, () => fauxAssistantMessage("from the GPU")));
		const backup = createFauxCore({ provider: "slopgate", models: [{ id: "small" }] });
		backup.setResponses(Array.from({ length: 5 }, () => fauxAssistantMessage("from the fallback")));
		let checks = 0;
		let primaryCalls = 0;
		const primaryStream: StreamFunction = (m, c, o) => {
			primaryCalls++;
			return primary.streamSimple(m, c, o);
		};
		const streamFn = withModelFallback(
			{
				key: "llama-swap:big",
				stream: primaryStream,
				overflow: { check: async () => verdicts[Math.min(checks++, verdicts.length - 1)]!, waitMs, pollMs: 20 },
			},
			{ key: "slopgate:small", model: backup.getModel(), stream: backup.streamSimple },
		);
		const call = async () => (await streamFn(primary.getModel(), context, {})).result();
		return { call, checks: () => checks, primaryCalls: () => primaryCalls };
	}

	it("a free GPU answers; one check", async () => {
		const e = engine([{ busy: false }]);
		const result = await e.call();
		assert.equal(result.provider, "llama-swap");
		assert.equal(e.checks(), 1);
	});

	it("waits while busy and stays on the GPU when it frees up in time", async () => {
		const e = engine([{ busy: true, reason: "GPU busy (x)" }, { busy: true, reason: "GPU busy (x)" }, { busy: false }]);
		const result = await e.call();
		assert.equal(result.provider, "llama-swap");
		assert.equal(e.checks(), 3);
	});

	it("still busy after the wait → the fallback answers, noted as busy, no outage; the rest of the turn stays there", async () => {
		const e = engine([{ busy: true, reason: "GPU busy (strata)" }], 100);
		const first = await e.call();
		assert.equal(first.provider, "slopgate");
		assert.deepEqual(modelFallbackOf(first), { from: "llama-swap:big", to: "slopgate:small", reason: "GPU busy (strata)", skipped: true, busy: true });
		assert.deepEqual(modelOutages(), [], "busy is not an outage");
		const checksAfterFirst = e.checks();
		const second = await e.call();
		assert.equal(second.provider, "slopgate", "the next tool round stays on the fallback");
		assert.equal(e.checks(), checksAfterFirst, "no new check, no new wait");
		assert.equal(e.primaryCalls(), 0);
	});

	it("an unreachable GPU host is left at once and marked down", async () => {
		const e = engine([{ busy: true, unreachable: true, reason: "GPU host unreachable" }], 5000);
		const started = Date.now();
		const result = await e.call();
		assert.ok(Date.now() - started < 1000, "no waiting on a dead host");
		assert.equal(result.provider, "slopgate");
		assert.equal(modelFallbackOf(result)?.busy, undefined, "unavailable, not busy");
		assert.deepEqual(modelOutages().map((o) => o.model), ["llama-swap:big"]);
	});

	it("a new turn (a new engine) asks again", async () => {
		const busyTurn = engine([{ busy: true, reason: "GPU busy (x)" }], 50);
		assert.equal((await busyTurn.call()).provider, "slopgate");
		const nextTurn = engine([{ busy: false }]);
		assert.equal((await nextTurn.call()).provider, "llama-swap");
	});
});

// ─── Lanes (owner, 2026-12-01): fill NInfer's two lanes, then Slopgate ──────

const laneRules = { ...rules, lanes: new Map([[PARALLEL, 2]]) };

describe("the lane rule", () => {
	it("a parallel model with a lane count is free only while fewer requests than lanes run", () => {
		assert.deepEqual(busyFromSnapshot([], PARALLEL, laneRules), { busy: false });
		assert.deepEqual(busyFromSnapshot([{ model: PARALLEL }], PARALLEL, laneRules), { busy: false });
		const full = busyFromSnapshot([{ model: PARALLEL }, { model: PARALLEL }], PARALLEL, laneRules);
		assert.equal(full.busy, true);
		assert.equal(full.lanesFull, true);
		assert.match(full.reason ?? "", /all 2 lanes/);
	});
	it("LH's own requests llama-swap does not list yet take a lane too", () => {
		assert.equal(busyFromSnapshot([], PARALLEL, laneRules, 1).busy, false);
		assert.equal(busyFromSnapshot([{ model: PARALLEL }], PARALLEL, laneRules, 1).lanesFull, true);
	});
	it("another GPU model is plain busy, not full lanes; CPU models never count", () => {
		const other = busyFromSnapshot([{ model: STRATA }], PARALLEL, laneRules);
		assert.equal(other.busy, true);
		assert.equal(other.lanesFull, undefined);
		assert.equal(busyFromSnapshot([{ model: PARALLEL }, { model: "doc-loader" }], PARALLEL, laneRules).busy, false);
	});
	it("without a lane count a parallel model stays unlimited (the rule before 2026-12-01)", () => {
		assert.equal(busyFromSnapshot([{ model: PARALLEL }, { model: PARALLEL }, { model: PARALLEL }], PARALLEL, rules, 2).busy, false);
	});
	it("env: a parallel entry may carry its lane count", () => {
		const setup = llamaSwapOverflowSetup("http://gpu.test:8080/v1", {
			LH_LLAMA_SWAP_PARALLEL_MODELS: `${PARALLEL}=2, other:model`,
		});
		assert.deepEqual([...setup.rules.parallelModels], [PARALLEL, "other:model"]);
		assert.deepEqual([...(setup.rules.lanes ?? new Map())], [[PARALLEL, 2]]);
	});
	it("env: the background limit on a fallback (default 2, 0 = none)", () => {
		assert.equal(fallbackBackgroundLimit({}), 2);
		assert.equal(fallbackBackgroundLimit({ LH_FALLBACK_BACKGROUND_LIMIT: "3" }), 3);
		assert.equal(fallbackBackgroundLimit({ LH_FALLBACK_BACKGROUND_LIMIT: "0" }), undefined);
		assert.equal(fallbackBackgroundLimit({ LH_FALLBACK_BACKGROUND_LIMIT: "x" }), 2);
	});
});

describe("LH's own requests and the foreign-lane grace", () => {
	afterEach(() => clearOwnRequests());

	it("a fresh own request counts as unseen for UNSEEN_OWN_MS; its end is remembered", () => {
		let now = 1_000_000;
		const release = trackLlamaSwapRequest(PARALLEL, () => now);
		assert.equal(unseenOwnRequests(PARALLEL, now), 1);
		assert.equal(unseenOwnRequests(STRATA, now), 0);
		assert.equal(unseenOwnRequests(PARALLEL, now + UNSEEN_OWN_MS), 0, "by then llama-swap lists it");
		now += 5_000;
		release();
		release();
		assert.equal(ownRequestEndedSince(PARALLEL, now - 1), true);
		assert.equal(ownRequestEndedSince(PARALLEL, now + 1), false);
	});

	it("a lane another client just freed stays busy for the grace; then it is taken", () => {
		const watch: LaneWatch = {};
		const t0 = 5_000_000;
		const full = busyFromSnapshot([{ model: PARALLEL, id: 1 }, { model: PARALLEL, id: 2 }], PARALLEL, laneRules);
		assert.equal(watchLanes(watch, [{ model: PARALLEL, id: 1 }, { model: PARALLEL, id: 2 }], PARALLEL, full, t0).busy, true);
		// request 2 (a chat's tool round) ended — not one of LH's
		const free = busyFromSnapshot([{ model: PARALLEL, id: 1 }], PARALLEL, laneRules);
		const held = watchLanes(watch, [{ model: PARALLEL, id: 1 }], PARALLEL, free, t0 + 500);
		assert.equal(held.busy, true);
		assert.equal(held.lanesFull, true);
		assert.equal(watchLanes(watch, [{ model: PARALLEL, id: 1 }], PARALLEL, free, t0 + 500 + FOREIGN_LANE_GRACE_MS).busy, false);
	});

	it("a lane LH itself just freed is taken at once", () => {
		const watch: LaneWatch = {};
		const t0 = Date.now();
		const full = busyFromSnapshot([{ model: PARALLEL, id: 1 }, { model: PARALLEL, id: 2 }], PARALLEL, laneRules);
		watchLanes(watch, [{ model: PARALLEL, id: 1 }, { model: PARALLEL, id: 2 }], PARALLEL, full, t0);
		trackLlamaSwapRequest(PARALLEL, () => t0 - 60_000)();
		const free = busyFromSnapshot([{ model: PARALLEL, id: 1 }], PARALLEL, laneRules);
		assert.equal(watchLanes(watch, [{ model: PARALLEL, id: 1 }], PARALLEL, free, t0 + 500).busy, true, "release stamped before the poll window");
		const watch2: LaneWatch = {};
		watchLanes(watch2, [{ model: PARALLEL, id: 1 }, { model: PARALLEL, id: 2 }], PARALLEL, full, t0);
		const release = trackLlamaSwapRequest(PARALLEL, () => t0 + 200);
		release();
		assert.equal(watchLanes(watch2, [{ model: PARALLEL, id: 1 }], PARALLEL, free, t0 + 500).busy, false);
	});

	it("a busy verdict passes through the watch unchanged", () => {
		const watch: LaneWatch = {};
		const other: BusyVerdict = { busy: true, reason: "GPU busy (strata)" };
		assert.deepEqual(watchLanes(watch, [{ model: STRATA, id: 9 }], PARALLEL, other, 1), other);
	});
});

describe("the fallback stream with lanes and background places", () => {
	afterEach(() => {
		clearModelOutages();
		clearFallbackPlaces();
	});
	const context = normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 0 }] });

	/** A stream function whose calls wait for `gate` before answering. */
	function gated(base: StreamFunction, gate: Promise<void>): StreamFunction {
		return (m, c, o) => {
			const out = new AssistantMessageEventStream();
			void (async () => {
				await gate;
				for await (const event of base(m, c, o)) out.push(event);
				out.end();
			})();
			return out;
		};
	}

	function laneEngine(opts: {
		verdict: (n: number) => BusyVerdict;
		background: boolean;
		limit?: number;
		waitMs?: number;
		fallbackGate?: Promise<void>;
	}) {
		const primary = createFauxCore({ provider: "llama-swap", models: [{ id: "ninfer" }] });
		primary.setResponses(Array.from({ length: 8 }, () => fauxAssistantMessage("from NInfer")));
		const backup = createFauxCore({ provider: "slopgate", models: [{ id: "big" }] });
		backup.setResponses(Array.from({ length: 8 }, () => fauxAssistantMessage("from Slopgate")));
		let checks = 0;
		let reserved = 0;
		let released = 0;
		const streamFn = withModelFallback(
			{
				key: "llama-swap:ninfer",
				stream: primary.streamSimple,
				overflow: {
					check: async () => opts.verdict(checks++),
					waitMs: opts.waitMs ?? 60,
					pollMs: 10,
					reserve: () => {
						reserved++;
						return () => { released++; };
					},
				},
			},
			{
				key: "slopgate:big",
				model: backup.getModel(),
				stream: opts.fallbackGate ? gated(backup.streamSimple, opts.fallbackGate) : backup.streamSimple,
				backgroundLimit: opts.limit,
			},
			{ background: () => opts.background },
		);
		const call = (signal?: AbortSignal) => streamFn(primary.getModel(), context, { signal }).result();
		return { call, checks: () => checks, reserved: () => reserved, released: () => released };
	}
	const FULL: BusyVerdict = { busy: true, lanesFull: true, reason: "GPU busy (all 2 lanes of ninfer)" };
	// The result resolves with the done event; the bookkeeping follows a tick later.
	const settle = () => new Promise((resolve) => setImmediate(resolve));
	const FREE: BusyVerdict = { busy: false };

	it("a call that goes to the primary reserves a lane and releases it when it ends", async () => {
		const e = laneEngine({ verdict: () => FREE, background: true, limit: 2 });
		assert.equal((await e.call()).provider, "llama-swap");
		await settle();
		assert.equal(e.reserved(), 1);
		assert.equal(e.released(), 1);
	});

	it("full lanes: background work goes to a free place on the fallback and gives it back", async () => {
		let open!: () => void;
		const gate = new Promise<void>((resolve) => { open = resolve; });
		const e = laneEngine({ verdict: () => FULL, background: true, limit: 2, fallbackGate: gate });
		const pending = e.call();
		await new Promise((resolve) => setTimeout(resolve, 150));
		assert.equal(fallbackPlacesInUse("slopgate:big"), 1, "the place is held while Slopgate answers");
		open();
		const result = await pending;
		await settle();
		assert.equal(result.provider, "slopgate");
		assert.equal(modelFallbackOf(result)?.busy, true);
		assert.equal(fallbackPlacesInUse("slopgate:big"), 0);
		assert.equal(e.reserved(), 0);
	});

	it("full lanes and every place taken: background work waits and takes the lane that frees first", async () => {
		let open!: () => void;
		const gate = new Promise<void>((resolve) => { open = resolve; });
		const holder = laneEngine({ verdict: () => FULL, background: true, limit: 1, fallbackGate: gate });
		const holding = holder.call();
		await new Promise((resolve) => setTimeout(resolve, 120));
		assert.equal(fallbackPlacesInUse("slopgate:big"), 1);
		const waiter = laneEngine({ verdict: (n) => (n < 12 ? FULL : FREE), background: true, limit: 1 });
		const result = await waiter.call();
		assert.equal(result.provider, "llama-swap", "the lane freed while Slopgate was still full");
		assert.ok(waiter.checks() >= 13);
		open();
		await holding;
	});

	it("full lanes and every place taken: a place that frees first wins", async () => {
		let open!: () => void;
		const gate = new Promise<void>((resolve) => { open = resolve; });
		const holder = laneEngine({ verdict: () => FULL, background: true, limit: 1, fallbackGate: gate });
		const holding = holder.call();
		await new Promise((resolve) => setTimeout(resolve, 120));
		const waiter = laneEngine({ verdict: () => FULL, background: true, limit: 1 });
		const waiting = waiter.call();
		await new Promise((resolve) => setTimeout(resolve, 150));
		assert.equal(fallbackPlacesInUse("slopgate:big"), 1, "the waiter holds nothing yet");
		open();
		await holding;
		const result = await waiting;
		await settle();
		assert.equal(result.provider, "slopgate");
		assert.equal(fallbackPlacesInUse("slopgate:big"), 0);
	});

	it("a foreground turn ignores the places: after the wait it goes to the fallback", async () => {
		let open!: () => void;
		const gate = new Promise<void>((resolve) => { open = resolve; });
		const holder = laneEngine({ verdict: () => FULL, background: true, limit: 1, fallbackGate: gate });
		const holding = holder.call();
		await new Promise((resolve) => setTimeout(resolve, 120));
		const turn = laneEngine({ verdict: () => FULL, background: false, limit: 1 });
		assert.equal((await turn.call()).provider, "slopgate");
		assert.equal(fallbackPlacesInUse("slopgate:big"), 1, "only the background holder counts");
		open();
		await holding;
	});

	it("an answer already running on the primary stays there when the lanes fill up", async () => {
		const e = laneEngine({ verdict: (n) => (n === 0 ? FREE : FULL), background: false, waitMs: 40 });
		assert.equal((await e.call()).provider, "llama-swap");
		const second = await e.call();
		assert.equal(second.provider, "llama-swap", "the next tool round waits for a lane instead of switching");
		assert.equal(e.reserved(), 2);
	});

	it("another GPU model still moves a running answer (the rule since 2026-10-28)", async () => {
		const e = laneEngine({ verdict: (n) => (n === 0 ? FREE : { busy: true, reason: "GPU busy (strata)" }), background: false, waitMs: 40 });
		assert.equal((await e.call()).provider, "llama-swap");
		assert.equal((await e.call()).provider, "slopgate");
	});

	it("an abort while waiting for a place ends the call as aborted and holds nothing", async () => {
		let open!: () => void;
		const gate = new Promise<void>((resolve) => { open = resolve; });
		const holder = laneEngine({ verdict: () => FULL, background: true, limit: 1, fallbackGate: gate });
		const holding = holder.call();
		await new Promise((resolve) => setTimeout(resolve, 120));
		const controller = new AbortController();
		const waiter = laneEngine({ verdict: () => FULL, background: true, limit: 1 });
		const waiting = waiter.call(controller.signal);
		await new Promise((resolve) => setTimeout(resolve, 120));
		controller.abort();
		const result = await waiting;
		assert.equal(result.stopReason, "aborted");
		assert.equal(fallbackPlacesInUse("slopgate:big"), 1);
		open();
		await holding;
		await settle();
		assert.equal(fallbackPlacesInUse("slopgate:big"), 0);
	});
});
