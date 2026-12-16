import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import * as path from 'node:path';
import { contains } from './git';
import { record } from './stdioRpc';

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
