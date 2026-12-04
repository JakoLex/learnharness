import type { ImageContent } from "@earendil-works/pi-ai";

/**
 * Learner-image file helpers (fork, owner 2026-12-04) — no React, no UI, so
 * the text editor (path-input) and the drop zone can import them without
 * pulling the viewer in. The UI lives in image-attachments.tsx.
 */

export const MAX_IMAGES_PER_FIELD = 4;
export const MAX_IMAGE_EDGE = 2000;
/** Keep the original bytes below this size when no resize is needed. */
const KEEP_ORIGINAL_BYTES = 3 * 1024 * 1024;
const SENDABLE = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

/** Dispatched at a PathInput (detail: File[]) to hand it dropped image files. */
export const INSERT_IMAGE_FILES_EVENT = "lh:insert-image-files";

export const IMAGE_NOTICES = {
	noVision: "This model can't see images. Pick a model with image input to send pictures.",
	tooMany: `At most ${MAX_IMAGES_PER_FIELD} images per field.`,
	unreadable: "This image could not be read. Try a PNG or JPEG.",
} as const;

/** Is this an image file the browser can try to decode? */
export function isImageFile(file: File): boolean {
	return file.type.startsWith("image/");
}

/** The image files a paste or drop carries. */
export function imageFilesOf(data: DataTransfer | null | undefined): File[] {
	if (!data) return [];
	const files = Array.from(data.files ?? []).filter(isImageFile);
	if (files.length) return files;
	// Some browsers expose a pasted screenshot only as an item.
	const out: File[] = [];
	for (const item of Array.from(data.items ?? [])) {
		if (item.kind !== "file" || !item.type.startsWith("image/")) continue;
		const file = item.getAsFile();
		if (file) out.push(file);
	}
	return out;
}

function blobToBase64(blob: Blob): Promise<string> {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => {
			const url = String(reader.result ?? "");
			resolve(url.slice(url.indexOf(",") + 1));
		};
		reader.onerror = () => reject(reader.error ?? new Error("read failed"));
		reader.readAsDataURL(blob);
	});
}

/** The target size for an image: unchanged when within the bound, else the
 *  long edge at MAX_IMAGE_EDGE (aspect kept, integer pixels). Pure. */
export function fittedSize(width: number, height: number, max = MAX_IMAGE_EDGE): { width: number; height: number; resized: boolean } {
	if (width <= max && height <= max) return { width, height, resized: false };
	const scale = max / Math.max(width, height);
	return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)), resized: true };
}

/** One file → a native image block: decoded (EXIF orientation applied),
 *  downscaled to MAX_IMAGE_EDGE, re-encoded (PNG stays PNG so text stays
 *  sharp; photos become JPEG). Small, in-bound files keep their bytes. */
export async function imageFileToContent(file: File): Promise<ImageContent> {
	const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
	try {
		const size = fittedSize(bitmap.width, bitmap.height);
		// The server applies EXIF orientation to kept originals too.
		if (!size.resized && SENDABLE.has(file.type) && file.size <= KEEP_ORIGINAL_BYTES) {
			return { type: "image", data: await blobToBase64(file), mimeType: file.type };
		}
		const canvas = document.createElement("canvas");
		canvas.width = size.width;
		canvas.height = size.height;
		const context = canvas.getContext("2d");
		if (!context) throw new Error("no canvas");
		const png = file.type === "image/png" || file.type === "image/gif" || file.type === "image/webp";
		if (!png) {
			context.fillStyle = "#ffffff"; // JPEG has no alpha
			context.fillRect(0, 0, size.width, size.height);
		}
		context.drawImage(bitmap, 0, 0, size.width, size.height);
		const mimeType = png ? "image/png" : "image/jpeg";
		const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, mimeType, png ? undefined : 0.9));
		if (!blob) throw new Error("encode failed");
		return { type: "image", data: await blobToBase64(blob), mimeType };
	} finally {
		bitmap.close();
	}
}
