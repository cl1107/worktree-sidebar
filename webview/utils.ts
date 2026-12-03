import type { DraftImage, EffortTier, EntryRecord, StatusTone } from './types';

export const RING_CIRCUMFERENCE = 2 * Math.PI * 6;
export const MAX_IMAGES = 4;
export const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
export const MAX_TOTAL_IMAGE_BYTES = 8 * 1024 * 1024;

export const ALLOWED_IMAGE_MIMES = new Set<DraftImage['mimeType']>([
	'image/png',
	'image/jpeg',
	'image/gif',
	'image/webp',
]);

export const IMAGE_EXTENSIONS = new Map<string, DraftImage['mimeType']>([
	['png', 'image/png'],
	['jpg', 'image/jpeg'],
	['jpeg', 'image/jpeg'],
	['gif', 'image/gif'],
	['webp', 'image/webp'],
]);

export const IMAGE_ACCEPT = [
	...ALLOWED_IMAGE_MIMES,
	...Array.from(IMAGE_EXTENSIONS.keys(), ext => '.' + ext),
].join(',');

export const DATA_IMAGE_URL_RE = /^data:image\/(?:png|jpeg|gif|webp);base64,/;

export function imageDataUrl(image: Pick<DraftImage, 'mimeType' | 'data'>): string {
	return `data:${image.mimeType};base64,${image.data}`;
}

export function base64ByteLength(data: string): number {
	return (data.length * 3) / 4 - (data.endsWith('==') ? 2 : Number(data.endsWith('=')));
}

export function supportedImageMime(file: File): DraftImage['mimeType'] | undefined {
	if (ALLOWED_IMAGE_MIMES.has(file.type as DraftImage['mimeType'])) {
		return file.type as DraftImage['mimeType'];
	}
	if (!file.type || file.type === 'application/octet-stream') {
		const ext = file.name.split('.').pop()?.toLowerCase();
		return ext ? IMAGE_EXTENSIONS.get(ext) : undefined;
	}
	return undefined;
}

export function isImageFile(file: File): boolean {
	return file.type.startsWith('image/') || supportedImageMime(file) !== undefined;
}

export function readFileAsBase64(file: File): Promise<string> {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.addEventListener(
			'load',
			() => {
				const result = reader.result;
				if (typeof result !== 'string' || !result.includes(',')) {
					reject(new Error('Could not read the image file.'));
					return;
				}
				resolve(result.slice(result.indexOf(',') + 1));
			},
			{ once: true },
		);
		reader.addEventListener('error', () => reject(reader.error ?? new Error('Could not read the image file.')), { once: true });
		reader.readAsDataURL(file);
	});
}

export function restoreValidImages(saved: unknown): DraftImage[] {
	if (!Array.isArray(saved) || saved.length > MAX_IMAGES) {
		return [];
	}
	const images: DraftImage[] = [];
	let total = 0;
	for (const candidate of saved) {
		if (!candidate || typeof candidate !== 'object') {
			continue;
		}
		const image = candidate as Partial<DraftImage>;
		if (
			typeof image.id !== 'string'
			|| typeof image.name !== 'string'
			|| !image.mimeType
			|| !ALLOWED_IMAGE_MIMES.has(image.mimeType)
			|| typeof image.data !== 'string'
			|| image.data.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4
			|| image.data.length % 4 !== 0
			|| !/^[A-Za-z0-9+/]+={0,2}$/.test(image.data)
		) {
			continue;
		}
		const size = base64ByteLength(image.data);
		if (size > MAX_IMAGE_BYTES || total + size > MAX_TOTAL_IMAGE_BYTES) {
			continue;
		}
		images.push({ id: image.id, name: image.name, mimeType: image.mimeType, data: image.data });
		total += size;
	}
	return images;
}

export function withFileReferences(text: string, files: readonly string[]): string {
	return files.length
		? `${text}\n\nWorktree file references:\n${files.map(file => '- ' + JSON.stringify(file)).join('\n')}`
		: text;
}

export function normalizeEffortTier(value: string | undefined): EffortTier {
	if (!value) {
		return '';
	}
	const lower = value.toLowerCase().trim();
	if (lower === 'none' || lower === 'off') {
		return 'none';
	}
	if (lower === 'minimal' || lower === 'min') {
		return 'minimal';
	}
	if (lower === 'low') {
		return 'low';
	}
	if (lower === 'medium' || lower === 'med' || lower === 'balanced' || lower === 'default') {
		return 'medium';
	}
	if (lower === 'high') {
		return 'high';
	}
	if (lower === 'xhigh' || lower === 'extra_high' || lower === 'extra high' || lower === 'max' || lower === 'maximum') {
		return 'max';
	}
	return 'medium';
}

export function statusCategory(text: string | undefined): StatusTone {
	if (!text) {
		return '';
	}
	const lower = text.toLowerCase();
	if (lower.includes('fail') || lower.includes('error') || lower.includes('declin') || lower.includes('cancel') || lower.includes('interrupt')) {
		return 'error';
	}
	if (lower.includes('progress') || lower.includes('running') || lower.includes('pending')) {
		return 'running';
	}
	if (lower.includes('complet') || lower.includes('done') || lower.includes('success')) {
		return 'done';
	}
	return 'neutral';
}

export function activityDescription(entry: Pick<EntryRecord, 'label' | 'text' | 'activityKind'>, tone: StatusTone): string {
	const kind = entry.activityKind;
	let action = entry.label;
	if (kind === 'search' || entry.label === 'Web search') {
		action = tone === 'running' ? 'Searching' : 'Search';
	} else if (kind === 'read') {
		action = tone === 'running' ? 'Reading' : 'Read';
	} else if (kind === 'listFiles') {
		action = tone === 'running' ? 'Listing files' : 'List files';
	} else if (entry.label === 'Command' || kind === 'execute') {
		action = tone === 'running' ? 'Running' : 'Command';
	} else if (entry.label === 'Reasoning' && tone === 'running') {
		action = 'Thinking…';
	}
	const text = entry.label === 'Reasoning' || entry.label === 'Plan progress'
		? ''
		: entry.text.trim().split('\n', 1)[0] ?? '';
	return text ? `${action} · ${text}` : action;
}

export function elapsedLabel(ms: number): string {
	const seconds = Math.floor(Math.max(0, ms) / 1000);
	const minutes = Math.floor(seconds / 60);
	const hours = Math.floor(minutes / 60);
	if (hours) {
		return `${hours}h ${minutes % 60}m ${seconds % 60}s`;
	}
	return minutes ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
}

export const TURN_OUTCOME = new Map<string, string>([
	['interrupted', 'Stopped'],
	['cancelled', 'Stopped'],
	['disconnected', 'Disconnected'],
]);

export function isAnswerEntry(entry: EntryRecord): boolean {
	return !entry.folded && entry.label !== 'You' && entry.label !== 'Plan' && Boolean(entry.text || entry.images.length);
}
