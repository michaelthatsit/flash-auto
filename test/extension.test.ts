import { test } from "node:test";
import assert from "node:assert/strict";
import register, { createRoute, FLOOR_ENTRY, readSettings, type RouteCtx } from "../src/extension.ts";
import { appendDecision } from "../src/log.ts";
import { AUTO_MODELS } from "../src/models.ts";
import type { DecideDeps, RouterState } from "../src/router.ts";
import { fromProbs } from "../src/types.ts";

const FLASH = AUTO_MODELS.find((m) => m.virtualId === "flash-auto")!;
const flash = { provider: "spark", id: "qwen3.8-flash-next" } as any;
const big27b = { provider: "spark", id: "qwen3.8-27b" } as any;
const ctx: RouteCtx = {
	modelRegistry: { find: (p: string, id: string) => (p === "spark" && id === "qwen3.8-flash-next" ? flash : undefined) },
	sessionManager: { getSessionFile: () => "/sessions/s.jsonl" },
};
const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] }) as any;

function setup(level: "off" | "low" | "medium" | "xhigh" = "xhigh") {
	const logs: any[] = [];
	const decideDeps: DecideDeps = {
		isRunning: async () => true,
		classify: async () => fromProbs({ off: 0, low: 0, medium: 0, xhigh: 0, [level]: 1 }, 200),
	};
	return { route: createRoute(FLASH, { decideDeps, log: (e) => logs.push(e) }), logs };
}
const request = (over: Record<string, unknown>) =>
	({ model: { id: "flash-auto" }, thinkingLevel: "medium", reason: "user", messages: [user("fix the race")], ...over }) as any;

test("routes to the physical model at the decided level", async () => {
	const { route } = setup("xhigh");
	const r = await route(request({}), ctx);
	assert.equal(r.model, flash);
	assert.equal(r.thinkingLevel, "xhigh");
	assert.deepEqual(r.state, { level: "xhigh", source: "classified", confidence: 1 });
});

test("continuation after a different model still dispatches to flash", async () => {
	const { route } = setup();
	const r = await route(request({ reason: "continuation", previous: { model: big27b, thinkingLevel: "high" } }), ctx);
	assert.equal(r.model, flash);
	assert.equal(r.thinkingLevel, "xhigh");
});

test("state only changes when the decision changes", async () => {
	const { route } = setup("low");
	const state: RouterState = { level: "low", source: "classified", confidence: 1 };
	const r = await route(request({ state }), ctx);
	assert.equal(r.state, state);
});

test("logs user decisions only, without prompt text", async () => {
	const { route, logs } = setup("low");
	await route(request({}), ctx);
	await route(request({ reason: "continuation", state: { level: "low", source: "classified" } }), ctx);
	assert.equal(logs.length, 1);
	assert.equal(logs[0].level, "low");
	assert.equal(logs[0].session, "/sessions/s.jsonl");
	assert.equal(JSON.stringify(logs[0]).includes("fix the race"), false);
});

test("log failure doesn't break routing", async () => {
	assert.doesNotThrow(() => appendDecision("/proc/nonexistent/dir/x.jsonl", { a: 1 }));
	const decideDeps: DecideDeps = { isRunning: async () => false, classify: async () => fromProbs({ off: 1, low: 0, medium: 0, xhigh: 0 }, 1) };
	const route = createRoute(FLASH, { decideDeps, log: () => appendDecision("/proc/nonexistent/dir/x.jsonl", {}) });
	const r = await route(request({}), ctx);
	assert.equal(r.thinkingLevel, "medium");
});

test("missing physical model names it", async () => {
	const { route } = setup();
	await assert.rejects(route(request({}), { ...ctx, modelRegistry: { find: () => undefined } }), /spark\/qwen3\.8-flash-next/);
});

test("registers the active Qwen router (flash-auto while settings say so, pair-auto with PI_PAIR_AUTO=1 or a pair-auto default) and inkling-auto + caveling-auto beside it", () => {
	const defs: any[] = [];
	const saved = { flash: process.env.PI_FLASH_AUTO, pair: process.env.PI_PAIR_AUTO };
	delete process.env.PI_PAIR_AUTO;
	process.env.PI_FLASH_AUTO = "1";
	try {
		register({ registerVirtualModel: (d: any) => defs.push(d) } as any);
		assert.equal(defs.length, 3);
		assert.deepEqual([defs[0].provider, defs[0].id, defs[0].thinkingLevels, defs[0].contextWindow], ["spark", "flash-auto", ["medium"], 500_000]);
		assert.equal(typeof defs[0].route, "function");
		assert.deepEqual([defs[1].provider, defs[1].id, defs[1].name, defs[1].contextWindow], ["spark", "inkling-auto", "Inkling 2 Mini (auto)", 262_144]);
		assert.deepEqual([defs[2].provider, defs[2].id, defs[2].name, defs[2].contextWindow], ["spark", "caveling-auto", "Caveling 2 Mini (auto)", 262_144]);
		delete process.env.PI_FLASH_AUTO;
		process.env.PI_PAIR_AUTO = "1";
		register({ registerVirtualModel: (d: any) => defs.push(d) } as any);
		assert.equal(defs.length, 6);
		assert.deepEqual([defs[3].id, defs[3].contextWindow, defs[4].id, defs[5].id], ["pair-auto", 262_144, "inkling-auto", "caveling-auto"]);
	} finally {
		for (const [k, v] of [["PI_FLASH_AUTO", saved.flash], ["PI_PAIR_AUTO", saved.pair]] as const) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	}
});


test("announces the decision as a status before the reply", async () => {
	const statuses: [string, string | undefined][] = [];
	const ui = { setStatus: (k: string, t: string | undefined) => void statuses.push([k, t]) };
	const { route } = setup("xhigh");
	await route(request({}), { ...ctx, ui });
	await route(request({ reason: "continuation", state: { level: "xhigh", source: "classified" } }), { ...ctx, ui });
	const fb = createRoute(FLASH, { decideDeps: { isRunning: async () => false, classify: async () => fromProbs({ off: 1, low: 0, medium: 0, xhigh: 0 }, 1) }, log: () => {} });
	await fb(request({}), { ...ctx, ui });
	assert.deepEqual(statuses, [["flash-auto", "auto → xhigh"], ["flash-auto", "auto → medium (fallback)"]]);
});

test("a status failure doesn't break routing", async () => {
	const { route } = setup("low");
	const ui = { setStatus: () => { throw new Error("no ui"); } };
	const r = await route(request({}), { ...ctx, ui });
	assert.equal(r.thinkingLevel, "low");
});

test("a flash-auto-floor entry on the session branch keeps the level from going below it", async () => {
	const branch: any[] = [];
	const floorCtx: RouteCtx = { ...ctx, sessionManager: { getSessionFile: () => "/sessions/s.jsonl", getBranch: () => branch } };
	const { route, logs } = setup("off");
	assert.equal((await route(request({}), floorCtx)).thinkingLevel, "off");
	branch.push({ type: "custom", customType: FLOOR_ENTRY, data: { level: "medium" } });
	const r = await route(request({}), floorCtx);
	assert.equal(r.thinkingLevel, "medium");
	assert.equal(r.state?.level, "medium");
	assert.equal(logs.at(-1).level, "medium");
	assert.equal(logs.at(-1).floor, "medium");
	// A higher classification is left alone; the latest entry wins, and null clears the floor.
	assert.equal((await setup("xhigh").route(request({}), floorCtx)).thinkingLevel, "xhigh");
	branch.push({ type: "custom", customType: FLOOR_ENTRY, data: { level: null } });
	assert.equal((await route(request({}), floorCtx)).thinkingLevel, "off");
});

test("inkling-auto never runs with thinking off: an off decision becomes low, and the log keeps what was classified", async () => {
	const INKLING = AUTO_MODELS.find((m) => m.virtualId === "inkling-auto")!;
	const inkling = { provider: "spark", id: "inkling-2-mini" } as any;
	const inklingCtx: RouteCtx = { ...ctx, modelRegistry: { find: (_p: string, id: string) => (id === "inkling-2-mini" ? inkling : undefined) } };
	const logs: any[] = [];
	const routeAt = (level: "off" | "low" | "xhigh") =>
		createRoute(INKLING, {
			decideDeps: { isRunning: async () => true, classify: async () => fromProbs({ off: 0, low: 0, medium: 0, xhigh: 0, [level]: 1 }, 200) },
			log: (e) => logs.push(e),
		});
	const r = await routeAt("off")(request({}), inklingCtx);
	assert.equal(r.model, inkling);
	assert.equal(r.thinkingLevel, "low");
	assert.equal(r.state?.level, "low");
	assert.equal(logs.at(-1).level, "low");
	assert.equal(logs.at(-1).classified, "off");
	assert.equal(logs.at(-1).floor, "low");
	// A continuation that inherits "off" from before the floor existed is lifted too; higher levels are left alone.
	assert.equal((await routeAt("off")(request({ reason: "continuation", state: { level: "off", source: "classified" } }), inklingCtx)).thinkingLevel, "low");
	assert.equal((await routeAt("xhigh")(request({}), inklingCtx)).thinkingLevel, "xhigh");
	// The Qwen routers keep off.
	assert.equal((await setup("off").route(request({}), ctx)).thinkingLevel, "off");
});

test("pair-auto routes a low decision to the MoE and an xhigh one to the pi tune; a failed decision goes to the pi tune at medium", async () => {
	const pair = AUTO_MODELS.find((m) => m.virtualId === "pair-auto")!;
	const moe = { provider: "spark", id: "qwen3.6-35b-a3b-sglang" } as any;
	const tune = { provider: "spark", id: "qwen3.8-27b-pi" } as any;
	const pairCtx: RouteCtx = { modelRegistry: { find: (_p: string, id: string) => (id === moe.id ? moe : id === tune.id ? tune : undefined) }, sessionManager: { getSessionFile: () => "/sessions/p.jsonl" } };
	const mk = (level: "off" | "low" | "medium" | "xhigh", ok = true) =>
		createRoute(pair, {
			decideDeps: { isRunning: async () => true, classify: async () => (ok ? fromProbs({ off: 0, low: 0, medium: 0, xhigh: 0, [level]: 1 }, 200) : { ok: false, error: "http", detail: "500", latencyMs: 1 }) },
			log: () => {},
		});
	let r = await mk("low")(request({ model: { id: "pair-auto" } }), pairCtx);
	assert.equal(r.model, moe);
	assert.equal(r.thinkingLevel, "low");
	r = await mk("xhigh")(request({ model: { id: "pair-auto" } }), pairCtx);
	assert.equal(r.model, tune);
	assert.equal(r.thinkingLevel, "xhigh");
	r = await mk("low", false)(request({ model: { id: "pair-auto" } }), pairCtx);
	assert.equal(r.model, tune);
	assert.equal(r.thinkingLevel, "medium");
	assert.equal(r.state?.source, "fallback");
});

test("readSettings returns pi's settings object, or undefined when the file is unreadable", () => {
	assert.equal(readSettings("/proc/nonexistent/settings.json"), undefined);
	const s = readSettings() as { defaultModel?: unknown } | undefined;
	assert.ok(s === undefined || typeof s === "object");
});
