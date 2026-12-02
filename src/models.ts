import type { Level } from "./levels.ts";
import { PAIR_TARGETS, type Target } from "./targets.ts";

/** One entry per auto-routed model. A readout model judges each request; the level picks the target. */
export interface AutoModel {
	virtualId: string;
	name: string;
	provider: string;
	/** The engine a decision dispatches to when `targets` has no say (and the fallback engine). */
	physicalId: string;
	/** llama-swap front: used for the /running check and the readout. */
	baseUrl: string;
	/** Model name as llama-swap reports it in /running: the readout refuses to run unless this is ready. */
	swapModel: string;
	/** Model the one-token readout runs on. */
	readoutModel: string;
	/** The smaller context window of the engines a decision can reach. */
	contextWindow: number;
	/** Level → engine and thinking level; absent means every level goes to `physicalId`. */
	targets?: Record<Level, Target>;
	/** The lowest level this model ever runs at; a lower decision is raised to it. Absent means `off` is allowed. */
	minLevel?: Level;
}

export const AUTO_MODELS: AutoModel[] = [
	{
		virtualId: "pair-auto",
		name: "Spark pair (auto)",
		provider: "spark",
		physicalId: "qwen3.8-27b-pi",
		baseUrl: "http://localhost:9000",
		// The readout runs on the orchestrator engine (measured 2026-11-11: 73% exact / 100% within one, p50 321 ms,
		// vs 55% / 94% on the 35B), and that engine never queues behind worker prefills on the 35B.
		swapModel: "qwen3.8-27b-pi",
		readoutModel: "qwen3.8-27b-pi",
		contextWindow: 262_144,
		targets: PAIR_TARGETS,
	},
	{
		virtualId: "flash-auto",
		name: "Qwen3.8 Flash-Next (auto)",
		provider: "spark",
		physicalId: "qwen3.8-flash-next",
		baseUrl: "http://localhost:9000",
		swapModel: "qwen3.8-flash-next",
		readoutModel: "qwen3.8-flash-next",
		contextWindow: 500_000,
	},
	{
		// Inkling 2 Mini (Thinking Machines, 26B looped MoE) on vLLM: one engine for every level. The readout renders the
		// template itself and reads the letter from /v1/completions (src/inkling.ts). Benchmarked 2026-11-22: see README.
		virtualId: "inkling-auto",
		name: "Inkling 2 Mini (auto)",
		provider: "spark",
		physicalId: "inkling-2-mini",
		baseUrl: "http://localhost:9000",
		swapModel: "inkling-2-mini",
		readoutModel: "inkling-2-mini",
		contextWindow: 262_144,
		// Inkling never runs with thinking off (Michael, 2026-11-27): an `off` readout runs at low.
		minLevel: "low",
	},
	{
		// Caveling 2 Mini (Caveman post-train of Inkling 2 Mini, 26B looped MoE NVFP4) on vLLM: identical chat template
		// and one-token /v1/completions readout (src/inkling.ts) with the same low minimum thinking level.
		virtualId: "caveling-auto",
		name: "Caveling 2 Mini (auto)",
		provider: "spark",
		physicalId: "caveling-2-mini",
		baseUrl: "http://localhost:9000",
		swapModel: "caveling-2-mini",
		readoutModel: "caveling-2-mini",
		contextWindow: 262_144,
		minLevel: "low",
	},
];

/** The virtual models to register: the Qwen router pi's settings make the default (`defaultModel` ending in
 *  `pair-auto` selects the pair; anything else, or no settings, keeps flash-auto), with `PI_PAIR_AUTO=1` /
 *  `PI_FLASH_AUTO=1` as overrides, never both: each router's fallback dispatches to its own engine, and flash-next and
 *  the pair are exclusive in llama-swap, so registering the wrong one would swap the serving group on the first prompt.
 *  inkling-auto and caveling-auto are registered as well: each is only reached by picking it, swapping llama-swap cleanly. */
export function activeAutoModels(env: Record<string, string | undefined> = process.env, settings?: unknown): AutoModel[] {
	const defaultModel = (settings as { defaultModel?: unknown } | undefined)?.defaultModel;
	const pair = env.PI_FLASH_AUTO === "1" ? false : env.PI_PAIR_AUTO === "1" ? true : typeof defaultModel === "string" && defaultModel.endsWith("pair-auto");
	const want = pair ? "pair-auto" : "flash-auto";
	return AUTO_MODELS.filter((m) => m.virtualId === want || m.virtualId === "inkling-auto" || m.virtualId === "caveling-auto");
}
