"use client";

import { useCallback, useEffect, useState } from "react";
import type { AgentSettings, LearnerProfileEntry, LearnerProfileKind } from "@/src/core";
import { SettingsGroup, SettingsRow, Toggle } from "./controls.tsx";
import { apiFetch } from "@/components/api-fetch";

/**
 * Settings → Agent → Learner profile (fork, owner 2026-12-04 — core/
 * learner-profile.ts). The switch lives in the settings record
 * (agent.learnerProfile.enabled, absent = on); the entries live in their own
 * file and are read and changed through /api/learner-profile. Changes reach
 * the tutors from the next session on — a running session keeps the
 * snapshot its prompt started with.
 */

export function composeLearnerProfileEnabled(agent: AgentSettings | undefined, on: boolean): AgentSettings {
	return { ...agent, learnerProfile: { enabled: on } };
}

const KINDS: ReadonlyArray<{ kind: LearnerProfileKind; label: string; placeholder: string }> = [
	{ kind: "preference", label: "Learning preferences", placeholder: "e.g. Derivation before formula" },
	{ kind: "stumble", label: "Stumbling blocks", placeholder: "e.g. Mixes up phase and group velocity" },
];

type Loaded = { entries: LearnerProfileEntry[]; max: number; maxText: number };

function formatDate(iso: string): string {
	const d = new Date(iso);
	return Number.isNaN(d.getTime()) || d.getTime() === 0 ? "" : d.toLocaleDateString();
}

function EntryRow({ entry, maxText, onSave, onRemove }: {
	entry: LearnerProfileEntry;
	maxText: number;
	onSave: (text: string) => Promise<boolean>;
	onRemove: () => void;
}) {
	const [draft, setDraft] = useState(entry.text);
	useEffect(() => setDraft(entry.text), [entry.text]);
	const commit = async () => {
		const next = draft.trim();
		if (!next || next === entry.text) { setDraft(entry.text); return; }
		if (!(await onSave(next))) setDraft(entry.text);
	};
	return (
		<div data-testid="learner-profile-entry" className="flex items-center gap-2 pl-3 text-xs">
			<input value={draft} maxLength={maxText} aria-label={`Edit entry ${entry.id}`}
				onChange={(event) => setDraft(event.target.value)}
				onBlur={() => void commit()}
				onKeyDown={(event) => {
					if (event.key === "Enter") { event.preventDefault(); (event.target as HTMLInputElement).blur(); }
					if (event.key === "Escape") { setDraft(entry.text); }
				}}
				className="min-w-0 flex-1 rounded-sm border border-transparent bg-transparent px-1 py-0.5 font-ui hover:border-border focus:border-border focus:bg-background" />
			<span className="shrink-0 text-muted-foreground/70" title={`Written by ${entry.source === "learner" ? "you" : "the tutor"}`}>
				{entry.source === "learner" ? "you" : "tutor"}{formatDate(entry.updatedAt) ? ` · ${formatDate(entry.updatedAt)}` : ""}
			</span>
			<button type="button" aria-label={`Remove entry ${entry.id}`} data-testid="learner-profile-remove" onClick={onRemove}
				className="rounded-sm px-1.5 text-muted-foreground hover:text-foreground">Remove</button>
		</div>
	);
}

export function LearnerProfileGroup({ agent, onSectionChange }: {
	agent: AgentSettings | undefined;
	onSectionChange: (next: AgentSettings) => void;
}) {
	const enabled = agent?.learnerProfile?.enabled ?? true;
	const [loaded, setLoaded] = useState<Loaded | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [drafts, setDrafts] = useState<Record<LearnerProfileKind, string>>({ preference: "", stumble: "" });

	useEffect(() => {
		let cancelled = false;
		apiFetch("/api/learner-profile")
			.then((res) => (res.ok ? res.json() : Promise.reject(new Error(`HTTP ${res.status}`))))
			.then((body: { profile: { entries: LearnerProfileEntry[] }; max: number; maxText: number }) => {
				if (!cancelled) setLoaded({ entries: body.profile.entries, max: body.max, maxText: body.maxText });
			})
			.catch(() => { if (!cancelled) setError("The learner profile could not be loaded."); });
		return () => { cancelled = true; };
	}, []);

	const send = useCallback(async (body: Record<string, unknown>): Promise<boolean> => {
		try {
			const res = await apiFetch("/api/learner-profile", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			});
			const json = await res.json().catch(() => ({}));
			if (!res.ok) { setError(typeof json.error === "string" ? json.error : `HTTP ${res.status}`); return false; }
			setLoaded((prev) => (prev ? { ...prev, entries: json.profile.entries } : prev));
			setError(null);
			return true;
		} catch {
			setError("The change could not be saved.");
			return false;
		}
	}, []);

	const count = loaded?.entries.length ?? 0;
	const full = loaded ? count >= loaded.max : true;

	return (
		<SettingsGroup label="Learner profile" testid="group-learner-profile">
			<SettingsRow
				label="Learner profile"
				hint="What the tutors remember about how you learn — they note entries themselves and tell you in the chat"
				testid="learner-profile-row"
			>
				<Toggle checked={enabled} label="learner profile" onChange={(on) => onSectionChange(composeLearnerProfileEnabled(agent, on))} />
			</SettingsRow>
			<div className={enabled ? "flex flex-col gap-3" : "flex flex-col gap-3 opacity-40"}>
				<p className="text-xs text-muted-foreground/70">
					{loaded ? `${count}/${loaded.max} entries · ` : ""}Changes apply from the next session.
				</p>
				{error && <p role="alert" data-testid="learner-profile-error" className="text-xs text-error">{error}</p>}
				{loaded && KINDS.map(({ kind, label, placeholder }) => {
					const entries = loaded.entries.filter((e) => e.kind === kind);
					const add = async () => {
						const text = drafts[kind].trim();
						if (!text) return;
						if (await send({ action: "add", kind, text })) setDrafts((d) => ({ ...d, [kind]: "" }));
					};
					return (
						<div key={kind} data-testid={`learner-profile-${kind}`} className="flex flex-col gap-1">
							<span className="font-prose text-(length:--lh-prose-size)">{label}</span>
							{entries.length === 0 && <span className="pl-3 text-xs text-muted-foreground/70">None yet.</span>}
							{entries.map((entry) => (
								<EntryRow key={entry.id} entry={entry} maxText={loaded.maxText}
									onSave={(text) => send({ action: "edit", id: entry.id, text })}
									onRemove={() => void send({ action: "remove", id: entry.id })} />
							))}
							<div className="flex gap-2 pl-3">
								<input value={drafts[kind]} maxLength={loaded.maxText} aria-label={`New ${label.toLowerCase()} entry`}
									data-testid={`learner-profile-add-${kind}`} placeholder={placeholder} disabled={full}
									onChange={(event) => setDrafts((d) => ({ ...d, [kind]: event.target.value }))}
									onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); void add(); } }}
									className="min-w-0 flex-1 rounded-sm border border-border bg-background px-2 py-1 font-ui text-xs" />
								<button type="button" disabled={full || !drafts[kind].trim()} onClick={() => void add()}
									className="rounded-sm border border-border px-2 text-xs disabled:opacity-40">Add</button>
							</div>
						</div>
					);
				})}
			</div>
		</SettingsGroup>
	);
}
