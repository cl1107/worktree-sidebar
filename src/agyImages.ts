import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chatImageDataUrl, parseChatImages } from './chatImages';
import type { Row } from './codexTranscript';

// agy CLI stores user steps as protobuf. Only read length-delimited fields,
// skipping scalar values and never following embedded attachment file paths.
function fields(bytes: Buffer, number: number): Buffer[] {
	let offset = 0;
	const result: Buffer[] = [];
	function varint(): number {
		let value = 0;
		for (let shift = 0; shift < 64 && offset < bytes.length; shift += 7) {
			const byte = bytes[offset++];
			value += (byte & 127) * 2 ** shift;
			if (byte < 128) return value;
		}
		throw new Error('Invalid Antigravity step varint.');
	}
	while (offset < bytes.length) {
		const tag = varint();
		switch (tag & 7) {
			case 0: varint(); break;
			case 1: offset += 8; break;
			case 2: {
				const length = varint();
				if (tag >>> 3 === number) result.push(bytes.subarray(offset, offset + length));
				offset += length;
				break;
			}
			case 5: offset += 4; break;
			default: throw new Error('Unsupported Antigravity step format.');
		}
		if (offset > bytes.length) throw new Error('Truncated Antigravity step.');
	}
	return result;
}

// agy 1.5.31 ACP replays only text. Require an exact transcript match, including
// repeated prompts, before supplementing it from the local CLI database.
export function restoreAgyImages(cwd: string, sessionId: string, rows: Iterable<Row>,
	directory = path.join(homedir(), '.gemini', 'antigravity-cli', 'conversations')): Row[] {
	if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(sessionId)) return [];
	const file = path.join(directory, sessionId + '.db');
	if (!existsSync(file)) return [];
	const users = [...rows].filter(row => row.label === 'You');
	if (!users.length || users.some(row => row.images?.length)) return [];
	const sqlite = process.getBuiltinModule?.('node:sqlite');
	if (!sqlite) throw new Error('This extension host lacks SQLite support for Antigravity images.');
	const db = new sqlite.DatabaseSync(file, { readOnly: true });
	const matches = new Map<Row, string[]>();
	try {
		const steps = db.prepare('SELECT step_payload, step_format FROM steps WHERE step_type = 14 ORDER BY idx');
		let index = 0;
		for (const step of steps.iterate()) {
			const row = users[index++];
			if (!row || step.step_format !== 0 || !(step.step_payload instanceof Uint8Array)) return [];
			const [input] = fields(Buffer.from(step.step_payload), 19);
			if (!input || fields(input, 2)[0]?.toString() !== row.text) return [];
			const images = fields(input, 9);
			if (!images.length) continue;
			const [context] = fields(input, 12);
			if (!context || fields(context, 12)[0]?.toString() !== pathToFileURL(cwd).href) continue;
			const attachments = parseChatImages(images.map(image => ({
				mimeType: fields(image, 1)[0]?.toString(), data: fields(image, 2)[0]?.toString('base64'),
			})));
			matches.set(row, attachments.map(chatImageDataUrl));
		}
		if (index !== users.length) return [];
	} finally {
		db.close();
	}
	for (const [row, images] of matches) row.images = images;
	return [...matches.keys()];
}
