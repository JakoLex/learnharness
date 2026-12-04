"use client";

import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import type { ImageContent } from "@earendil-works/pi-ai";
import { ImagePlusIcon, XIcon } from "lucide-react";
import { Hint } from "@/components/ui/hint";
import { useSessionMermaid } from "./session-overlay";

/**
 * Learner images in every input (fork, owner 2026-12-04: "bau ein das man
 * bilder pasten kann" — everywhere the learner talks to a tutor or agent).
 * Three ways in: paste (Ctrl+V), drop an image file, or the image button
 * (file picker; phones offer the camera). Each field holds at most
 * MAX_IMAGES_PER_FIELD images, downscaled in the browser to
 * MAX_IMAGE_EDGE px before upload (the server resizes to the same bound and
 * re-validates the bytes). Unsent images live in memory only.
 */

export {
	MAX_IMAGES_PER_FIELD, MAX_IMAGE_EDGE, INSERT_IMAGE_FILES_EVENT, IMAGE_NOTICES,
	isImageFile, imageFilesOf, fittedSize, imageFileToContent,
} from "./image-files";
import { MAX_IMAGES_PER_FIELD, IMAGE_NOTICES, isImageFile, imageFileToContent } from "./image-files";

// ─── which sessions can send images ──────────────────────────────────────────

/** Whether the session's model accepts images (true while unknown — the
 *  server refuses non-vision models anyway, keeping the input). */
const ImageInputContext = createContext<{ seesImages: boolean }>({ seesImages: true });

export function ImageInputProvider({ seesImages, children }: { seesImages: boolean; children: ReactNode }) {
	return <ImageInputContext.Provider value={{ seesImages }}>{children}</ImageInputContext.Provider>;
}

export function useSeesImages(): boolean {
	return useContext(ImageInputContext).seesImages;
}

// ─── one field's images ──────────────────────────────────────────────────────

export interface ImageAttachments {
	images: readonly ImageContent[];
	/** Read the latest images synchronously (send paths capture through refs). */
	read: () => readonly ImageContent[];
	add: (files: readonly File[]) => Promise<void>;
	remove: (index: number) => void;
	/** Clear — or, given the captured array, clear only if nothing changed since. */
	clear: (captured?: readonly ImageContent[]) => void;
	/** Put already-prepared images back (a refused send restores them). */
	put: (images: readonly ImageContent[]) => void;
	notice: string;
	dismissNotice: () => void;
	seesImages: boolean;
}

/** One field's images. `seesImagesOverride` serves the component that
 *  itself provides the context (the chat view's own composer). */
export function useImageAttachments(seesImagesOverride?: boolean): ImageAttachments {
	const fromContext = useSeesImages();
	const seesImages = seesImagesOverride ?? fromContext;
	const [images, setImages] = useState<readonly ImageContent[]>([]);
	const ref = useRef<readonly ImageContent[]>([]);
	const [notice, setNotice] = useState("");
	const mounted = useRef(true);
	useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
	const set = useCallback((next: readonly ImageContent[]) => { ref.current = next; setImages(next); }, []);
	const add = useCallback(async (files: readonly File[]) => {
		const wanted = files.filter(isImageFile);
		if (!wanted.length) return;
		if (!seesImages) { setNotice(IMAGE_NOTICES.noVision); return; }
		const room = MAX_IMAGES_PER_FIELD - ref.current.length;
		if (room <= 0) { setNotice(IMAGE_NOTICES.tooMany); return; }
		const taken = wanted.slice(0, room);
		const prepared: ImageContent[] = [];
		let failed = false;
		for (const file of taken) {
			try { prepared.push(await imageFileToContent(file)); }
			catch { failed = true; }
		}
		if (!mounted.current) return;
		if (prepared.length) set([...ref.current, ...prepared].slice(0, MAX_IMAGES_PER_FIELD));
		setNotice(failed ? IMAGE_NOTICES.unreadable : wanted.length > room ? IMAGE_NOTICES.tooMany : "");
	}, [seesImages, set]);
	const remove = useCallback((index: number) => set(ref.current.filter((_, i) => i !== index)), [set]);
	const clear = useCallback((captured?: readonly ImageContent[]) => {
		if (captured && captured !== ref.current) return;
		set([]);
		setNotice("");
	}, [set]);
	const read = useCallback(() => ref.current, []);
	const put = useCallback((restored: readonly ImageContent[]) => {
		if (restored.length) set([...restored, ...ref.current].slice(0, MAX_IMAGES_PER_FIELD));
	}, [set]);
	return { images, read, add, remove, clear, put, notice, dismissNotice: () => setNotice(""), seesImages };
}

// ─── UI ──────────────────────────────────────────────────────────────────────

/** Thumbnails of a field's unsent images, each with a remove button; a
 *  click opens the session's fullscreen viewer. Renders nothing when empty
 *  and no notice is up. */
export function ImageTray({ attachments, className }: { attachments: ImageAttachments; className?: string }) {
	const viewer = useSessionMermaid();
	const { images, notice } = attachments;
	if (!images.length && !notice) return null;
	return (
		<div className={className ?? "flex flex-wrap items-center gap-2 px-2.5 pt-2"} data-testid="image-tray">
			{images.map((image, index) => {
				const src = `data:${image.mimeType};base64,${image.data}`;
				return (
					<span key={`${index}-${image.data.length}`} className="relative inline-flex" data-testid="image-tray-item">
						<button type="button" aria-label={`Open attached image ${index + 1}`} className="block cursor-zoom-in overflow-hidden rounded-md border border-border"
							onClick={(event) => {
								const element = event.currentTarget.querySelector("img");
								if (element?.naturalWidth && element.naturalHeight) viewer?.openImage?.({ src, width: element.naturalWidth, height: element.naturalHeight });
							}}>
							{/* Local, unsent bytes — no remote optimization applies. */}
							{/* eslint-disable-next-line @next/next/no-img-element */}
							<img src={src} alt={`Attached image ${index + 1}`} draggable={false} className="block size-14 object-cover" />
						</button>
						<button type="button" aria-label={`Remove attached image ${index + 1}`} data-testid="image-tray-remove"
							onClick={() => attachments.remove(index)}
							className="absolute -right-1.5 -top-1.5 flex size-5 items-center justify-center rounded-full border border-border bg-card text-muted-foreground shadow-sm hover:text-foreground">
							<XIcon className="size-3" aria-hidden />
						</button>
					</span>
				);
			})}
			{notice && (
				<span role="status" data-testid="image-tray-notice" className="flex items-center gap-1 text-xs text-muted-foreground">
					{notice}
					<button type="button" aria-label="Dismiss image notice" onClick={attachments.dismissNotice} className="rounded-sm p-0.5 hover:bg-accent">
						<XIcon className="size-3" aria-hidden />
					</button>
				</span>
			)}
		</div>
	);
}

/** The image button: a file picker for images (phones offer the camera). */
export function AttachImageButton({ attachments, size = "md" }: { attachments: ImageAttachments; size?: "md" | "sm" }) {
	const picker = useRef<HTMLInputElement>(null);
	const full = attachments.images.length >= MAX_IMAGES_PER_FIELD;
	const disabled = !attachments.seesImages || full;
	const label = !attachments.seesImages ? IMAGE_NOTICES.noVision : full ? IMAGE_NOTICES.tooMany : "Attach an image (or paste / drop one)";
	return (
		<span className="relative shrink-0">
			<input ref={picker} type="file" accept="image/*" multiple hidden data-testid="attach-image-input"
				onChange={(event) => {
					const files = Array.from(event.currentTarget.files ?? []);
					event.currentTarget.value = ""; // allow re-picking the same file
					void attachments.add(files);
				}} />
			<Hint label={label}>
				<button type="button" aria-label="Attach image" aria-disabled={disabled} data-testid="attach-image"
					onClick={() => { if (!disabled) picker.current?.click(); }}
					className={(size === "sm" ? "flex size-7 rounded-md" : "flex size-10 rounded-[10px]") +
						" shrink-0 items-center justify-center text-muted-foreground transition-colors hover:bg-accent hover:text-foreground aria-disabled:cursor-default aria-disabled:opacity-40 aria-disabled:hover:bg-transparent aria-disabled:hover:text-muted-foreground"}>
					<ImagePlusIcon className="size-4" />
				</button>
			</Hint>
		</span>
	);
}
