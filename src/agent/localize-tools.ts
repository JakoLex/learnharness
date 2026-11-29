/**
 * German tool declarations (fork, owner 2026-11-29): on a German turn the
 * model reads every tool and parameter description in German
 * (core/german.ts — keyed by the exact English text, so an English edit
 * falls back to English instead of a stale translation). Names, parameter
 * names, enums and every other schema field stay as they are.
 *
 * The registry's schemas are shared module constants (quizInputBase is
 * spread into several tools, practice problems reuse one schema), so this
 * CLONES: the English registry is never touched. The clone keeps every own
 * property with its descriptor — TypeBox's symbol keys included — and only
 * swaps `description` strings.
 */

import type { AgentTool } from "@earendil-works/pi-agent-core";
import { localizeDescription } from "../core/german.ts";

function cloneSchema(node: unknown, seen: Map<object, unknown>): unknown {
	if (!node || typeof node !== "object") return node;
	const done = seen.get(node);
	if (done) return done;
	if (Array.isArray(node)) {
		const out: unknown[] = [];
		seen.set(node, out);
		for (const item of node) out.push(cloneSchema(item, seen));
		return out;
	}
	const out = Object.create(Object.getPrototypeOf(node)) as Record<PropertyKey, unknown>;
	seen.set(node, out);
	for (const key of Reflect.ownKeys(node)) {
		const descriptor = Object.getOwnPropertyDescriptor(node, key)!;
		if ("value" in descriptor) {
			descriptor.value = key === "description" && typeof descriptor.value === "string"
				? localizeDescription(descriptor.value)
				: cloneSchema(descriptor.value, seen);
		}
		Object.defineProperty(out, key, descriptor);
	}
	return out;
}

/** The registry as a German turn sees it (same tools, German descriptions). */
export function localizeTools(tools: readonly AgentTool<any>[], language: string | undefined): AgentTool<any>[] {
	if (language !== "de") return [...tools];
	return tools.map((tool) => ({
		...tool,
		description: localizeDescription(tool.description),
		parameters: cloneSchema(tool.parameters, new Map()) as AgentTool<any>["parameters"],
	}));
}
