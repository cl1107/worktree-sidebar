import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { contains } from './git';
import { record } from './stdioRpc';

const MAX_LOCAL_IMAGE_BYTES = 20 * 1024 * 1024;
const LOCAL_IMAGE_CACHE_LIMIT = 64;
const LOCAL_IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp)$/i;
const localImageCache = new Map<string, string>();

export type ChatImageMime = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';

export interface ChatImage {
	mimeType: ChatImageMime;
	data: string;
}

function imageMime(bytes: Buffer): ChatImageMime | undefined {
	if (bytes.length >= 24 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
		&& bytes.toString('latin1', 12, 16) === 'IHDR') {
		return 'image/png';
	}
	if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
		return 'image/jpeg';
	}
	if (bytes.length >= 13 && /^(?:GIF87a|GIF89a)$/.test(bytes.toString('latin1', 0, 6))) {
		return 'image/gif';
	}
	if (bytes.length >= 16 && bytes.toString('latin1', 0, 4) === 'RIFF'
		&& /^WEBPVP8[ LX]$/.test(bytes.toString('latin1', 8, 16))) {
		return 'image/webp';
	}
	return undefined;
}

function decodeImage(data: string, mimeType: unknown): ChatImage {
	if (!data.length) {
		throw new Error('Attach a valid PNG, JPEG, GIF, or WebP image.');
	}
	const bytes = Buffer.from(data, 'base64');
	const detected = imageMime(bytes);
	if (!detected || detected !== mimeType || bytes.toString('base64') !== data) {
		throw new Error('Attach a valid PNG, JPEG, GIF, or WebP image.');
	}
	return { mimeType: detected, data };
}

export function parseChatImages(value: unknown): ChatImage[] {
	if (value === undefined) {
		return [];
	}
	if (!Array.isArray(value)) {
		throw new Error('Invalid image attachment.');
	}
	return Array.from(value, item => {
		const image = record(item);
		if (typeof image?.data !== 'string') {
			throw new Error('Invalid image attachment.');
		}
		return decodeImage(image.data, image.mimeType);
	});
}

export function chatImageDataUrl(image: ChatImage): string {
	return `data:${image.mimeType};base64,${image.data}`;
}

export function codexImageInput(image: ChatImage): { type: 'image'; url: string } {
	return { type: 'image', url: chatImageDataUrl(image) };
}

export function acpImageInput(image: ChatImage): { type: 'image'; mimeType: ChatImageMime; data: string } {
	return { type: 'image', mimeType: image.mimeType, data: image.data };
}

export function readChatImageDataUrl(value: unknown): string | undefined {
	if (typeof value !== 'string' || !value.startsWith('data:image/')) {
		return undefined;
	}
	const image = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
	if (!image) {
		return undefined;
	}
	try {
		return chatImageDataUrl(decodeImage(image[2], image[1]));
	} catch {
		return undefined;
	}
}

export async function readWorktreeChatImage(cwd: string, source: unknown): Promise<string | undefined> {
	if (typeof source !== 'string' || !source.length || source.length > 4096) {
		return undefined;
	}
	try {
		const target = decodeURIComponent(source);
		if (!target || target.startsWith('#') || /^[\\/]{2}/.test(target)
			|| (/^[a-z][a-z\d+.-]*:/i.test(target) && !path.isAbsolute(target))) {
			return undefined;
		}
		const resolved = path.resolve(cwd, target);
		if (!contains(cwd, resolved)) {
			return undefined;
		}
		const root = await realpath(cwd);
		const file = await realpath(path.resolve(root, path.relative(cwd, resolved)));
		if (!contains(root, file)) {
			return undefined;
		}
		const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const stat = await handle.stat();
			if (!stat.isFile() || stat.size === 0) {
				return undefined;
			}
			const bytes = Buffer.alloc(stat.size + 1);
			let offset = 0;
			while (offset < bytes.length) {
				const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
				if (bytesRead === 0) {
					break;
				}
				offset += bytesRead;
			}
			if (offset !== stat.size || await realpath(file) !== file) {
				return undefined;
			}
			const image = bytes.subarray(0, offset);
			const mimeType = imageMime(image);
			return mimeType ? chatImageDataUrl({ mimeType, data: image.toString('base64') }) : undefined;
		} finally {
			await handle.close();
		}
	} catch {
		return undefined;
	}
}

export interface HydratableUserRow {
	label: string;
	text: string;
	images?: string[];
	imagePaths?: string[];
	localImages?: string[];
}

function normalizeLocalImageSource(source: string): string | undefined {
	const trimmed = source.trim();
	if (!trimmed || trimmed.length > 4096) {
		return undefined;
	}
	const location = /(?::(\d+)(?::(\d+))?|#L(\d+)(?:C(\d+))?(?:-L\d+)?)$/.exec(trimmed);
	const destination = location ? trimmed.slice(0, location.index) : trimmed;
	let target: string;
	if (/^file:/i.test(destination)) {
		if (!/^file:\/\/\/[^/\\?#][^\\?#]*$/i.test(destination)) {
			return undefined;
		}
		try {
			target = fileURLToPath(destination);
		} catch {
			return undefined;
		}
	} else {
		if (/^[\\/]{2}/.test(destination) || !path.isAbsolute(destination)) {
			return undefined;
		}
		target = destination;
	}
	return target ? path.normalize(target) : undefined;
}

function setCachedLocalImage(key: string, value: string): void {
	if (localImageCache.has(key)) {
		localImageCache.delete(key);
	} else if (localImageCache.size >= LOCAL_IMAGE_CACHE_LIMIT) {
		const oldest = localImageCache.keys().next().value;
		if (oldest !== undefined) {
			localImageCache.delete(oldest);
		}
	}
	localImageCache.set(key, value);
}

export async function readLocalChatImage(source: unknown): Promise<string | undefined> {
	if (typeof source !== 'string') {
		return undefined;
	}
	const target = normalizeLocalImageSource(source);
	if (!target) {
		return undefined;
	}
	try {
		const file = await realpath(target);
		const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const stat = await handle.stat();
			if (!stat.isFile() || stat.size === 0 || stat.size > MAX_LOCAL_IMAGE_BYTES) {
				return undefined;
			}
			const cacheKey = `${file}\0${stat.mtimeMs}\0${stat.size}`;
			const cached = localImageCache.get(cacheKey);
			if (cached) {
				setCachedLocalImage(cacheKey, cached);
				return cached;
			}
			const bytes = Buffer.alloc(stat.size + 1);
			let offset = 0;
			while (offset < bytes.length) {
				const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
				if (bytesRead === 0) {
					break;
				}
				offset += bytesRead;
			}
			if (offset !== stat.size || await realpath(file) !== file) {
				return undefined;
			}
			const image = bytes.subarray(0, offset);
			const mimeType = imageMime(image);
			if (!mimeType) {
				return undefined;
			}
			const dataUrl = chatImageDataUrl({ mimeType, data: image.toString('base64') });
			setCachedLocalImage(cacheKey, dataUrl);
			return dataUrl;
		} finally {
			await handle.close();
		}
	} catch {
		return undefined;
	}
}

export function extractUserLocalImagePaths(text: string): string[] {
	if (!text) {
		return [];
	}
	const found: string[] = [];
	const seen = new Set<string>();
	const add = (candidate: string | undefined) => {
		if (!candidate) return;
		const normalized = normalizeLocalImageSource(candidate);
		if (!normalized || seen.has(normalized)) return;
		seen.add(normalized);
		found.push(normalized);
	};

	const lines = text.replace(/\r\n?/g, '\n').split('\n');
	let inFence = false;
	for (const line of lines) {
		const trimmed = line.trim();
		if (/^```/.test(trimmed)) {
			inFence = !inFence;
			continue;
		}
		if (inFence) {
			continue;
		}
		const linkRe = /!?\[([^\]\n]*)\]\((file:\/\/\/[^)\n]+)\)/g;
		for (const match of line.matchAll(linkRe)) {
			const label = match[1] ?? '';
			const href = match[2] ?? '';
			const normalized = normalizeLocalImageSource(href);
			if (normalized && (LOCAL_IMAGE_EXT_RE.test(label) || LOCAL_IMAGE_EXT_RE.test(normalized))) {
				add(normalized);
			}
		}
		const atMatch = /^@((?:\/|[A-Za-z]:[\\/])[^\n]+)$/.exec(trimmed);
		if (atMatch) {
			const candidate = atMatch[1].trim();
			if (LOCAL_IMAGE_EXT_RE.test(candidate)) {
				add(candidate);
			}
		}
	}
	return found;
}

export async function hydrateUserRowImages<T extends HydratableUserRow>(rows: Iterable<T>): Promise<T[]> {
	const updated: T[] = [];
	const tasks: Promise<void>[] = [];

	for (const row of rows) {
		if (row.label !== 'You') {
			continue;
		}
		const candidates: string[] = [];
		const seen = new Set<string>();
		for (const raw of [...(row.localImages ?? []), ...extractUserLocalImagePaths(row.text)]) {
			const normalized = normalizeLocalImageSource(raw);
			if (!normalized || seen.has(normalized)) {
				continue;
			}
			seen.add(normalized);
			candidates.push(normalized);
		}
		if (!candidates.length) {
			continue;
		}
		const existingPaths = new Set((row.imagePaths ?? []).map(item => item ? normalizeLocalImageSource(item) ?? item : '').filter(Boolean));
		const pending = candidates.filter(candidate => !existingPaths.has(candidate));
		if (!pending.length) {
			continue;
		}
		tasks.push((async () => {
			const resolved = await Promise.all(pending.map(async candidate => ({
				path: candidate,
				src: await readLocalChatImage(candidate),
			})));
			let changed = false;
			const images = row.images ? [...row.images] : [];
			const imagePaths = row.imagePaths ? [...row.imagePaths] : images.map(() => '');
			while (imagePaths.length < images.length) {
				imagePaths.push('');
			}
			for (const item of resolved) {
				if (!item.src) {
					continue;
				}
				const existingIndex = images.indexOf(item.src);
				if (existingIndex >= 0) {
					if (!imagePaths[existingIndex]) {
						imagePaths[existingIndex] = item.path;
						changed = true;
					}
					continue;
				}
				images.push(item.src);
				imagePaths.push(item.path);
				changed = true;
			}
			if (changed) {
				row.images = images;
				row.imagePaths = imagePaths;
				updated.push(row);
			}
		})());
	}

	await Promise.all(tasks);
	return updated;
}
