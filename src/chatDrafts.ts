import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { QueuedPrompt } from './chatQueue';
import { ChatImage, parseChatImages } from './chatImages';
import { record } from './stdioRpc';

export type ChatModel = { model: string; effort?: string };

export function readChatModel(value: unknown): ChatModel | undefined {
	const saved = record(value);
	if (typeof saved?.model === 'string' && saved.model) {
		return { model: saved.model, effort: typeof saved.effort === 'string' && saved.effort ? saved.effort : undefined };
	}
}

export type ChatIdentity = { cwd: string; key: string; nativeId?: string };
export type DraftImage = ChatImage & { id: string; name: string };
type Draft = { text: string; files: string[]; time: number; images?: boolean };

export function readDraftImages(value: unknown): DraftImage[] {
	const parsed = parseChatImages(value);
	if (!Array.isArray(value)) {
		return [];
	}
	return parsed.map((image, index) => {
		const item = record(value[index]);
		if (typeof item?.id !== 'string' || item.id.length > 80 || typeof item.name !== 'string' || item.name.length > 300) {
			throw new Error('Invalid draft image metadata.');
		}
		return { ...image, id: item.id, name: item.name };
	});
}

export function newChatIdentity(cwd: string, nativeId?: string): ChatIdentity {
	return { cwd, key: randomUUID(), nativeId };
}

export function readChatIdentity(value: unknown): ChatIdentity | undefined {
	const chat = record(record(value)?.chat);
	if (typeof chat?.cwd !== 'string' || !path.isAbsolute(chat.cwd)
		|| typeof chat.key !== 'string' || !/^[\da-f-]{36}$/i.test(chat.key)
		|| (chat.nativeId !== undefined && (typeof chat.nativeId !== 'string' || !chat.nativeId || chat.nativeId.length > 200))) {
		return;
	}
	return { cwd: chat.cwd, key: chat.key, nativeId: chat.nativeId };
}

export class ChatDrafts {
	private readonly drafts: Map<string, Draft>;
	private timer?: NodeJS.Timeout;

	constructor(private readonly store: vscode.Memento, private readonly log: vscode.LogOutputChannel) {
		this.drafts = new Map(store.get<[string, Draft][]>('chatDrafts', []));
	}

	private key(agent: string, chat: ChatIdentity): string {
		return JSON.stringify([agent, chat.cwd, chat.nativeId ?? chat.key]);
	}

	get(agent: string, chat: ChatIdentity): Draft | undefined {
		return this.drafts.get(this.key(agent, chat)) ?? this.drafts.get(this.key(agent, { ...chat, nativeId: undefined }));
	}

	queue<Input>(agent: string, chat: ChatIdentity): readonly QueuedPrompt<Input>[] {
		return this.store.get<QueuedPrompt<Input>[]>('chatQueue:' + this.key(agent, chat), []);
	}

	saveQueue<Input>(agent: string, chat: ChatIdentity, items: readonly QueuedPrompt<Input>[]): void {
		this.write('chatQueue:' + this.key(agent, chat), items.length ? items : undefined);
	}

	model(agent: string, chat: ChatIdentity): ChatModel | undefined {
		return readChatModel(this.store.get('chatModel:' + this.key(agent, chat)));
	}

	saveModel(agent: string, chat: ChatIdentity, model: ChatModel): void {
		this.write('chatModel:' + this.key(agent, chat), model);
	}

	panelPermission(agent: string, chat: ChatIdentity): unknown {
		return this.store.get(`chatPermission:${agent}:${chat.key}`);
	}

	savePanelPermission(agent: string, chat: ChatIdentity, permission: unknown): void {
		this.write(`chatPermission:${agent}:${chat.key}`, permission);
	}

	name(agent: string, chat: ChatIdentity): string | undefined {
		return this.store.get<string>('chatName:' + this.key(agent, chat));
	}

	rename(agent: string, chat: ChatIdentity, name: string): Thenable<void> {
		return this.store.update('chatName:' + this.key(agent, chat), name);
	}

	clearSession(agent: string, chat: ChatIdentity): void {
		const keys = new Set([this.key(agent, chat)]);
		if (chat.nativeId) {
			keys.add(this.key(agent, { ...chat, nativeId: undefined }));
		}
		let draftRemoved = false;
		for (const key of keys) {
			if (this.drafts.delete(key)) {
				draftRemoved = true;
			}
			this.write('chatQueue:' + key, undefined);
			this.write('chatModel:' + key, undefined);
			this.write('chatName:' + key, undefined);
			this.write(this.imagesKey(key), undefined);
		}
		this.write(`chatPermission:${agent}:${chat.key}`, undefined);
		if (draftRemoved) {
			this.write('chatDrafts', [...this.drafts.entries()]);
		}
	}

	private imagesKey(key: string): string {
		return 'chatImages:' + key;
	}

	getImages(agent: string, chat: ChatIdentity): DraftImage[] {
		const key = this.key(agent, chat);
		const blank = this.key(agent, { ...chat, nativeId: undefined });
		const saved = this.store.get(this.imagesKey(key)) ?? this.store.get(this.imagesKey(blank));
		try {
			return readDraftImages(saved);
		} catch {
			return [];
		}
	}

	saveImages(agent: string, chat: ChatIdentity, images: DraftImage[]): void {
		const key = this.key(agent, chat);
		const blank = this.key(agent, { ...chat, nativeId: undefined });
		this.write(this.imagesKey(key), images.length ? images : undefined);
		if (blank !== key) {
			this.write(this.imagesKey(blank), undefined);
		}
	}

	private write(key: string, value: unknown): void {
		void this.store.update(key, value).then(undefined, error => this.log.error(String(error)));
	}

	save(agent: string, chat: ChatIdentity, text: string, files: string[], images = false): void {
		const key = this.key(agent, chat);
		const previous = this.drafts.get(key);
		if (previous?.text === text && Boolean(previous.images) === images && JSON.stringify(previous.files) === JSON.stringify(files)) {
			return;
		}
		if (chat.nativeId) {
			this.drafts.delete(this.key(agent, { ...chat, nativeId: undefined }));
		}
		if (text || files.length || images) {
			this.drafts.set(key, { text, files, time: Date.now(), images });
		} else {
			this.drafts.delete(key);
		}
		if (!this.timer) {
			this.timer = setTimeout(() => this.flush(), 250);
		}
	}

	private flush(): void {
		clearTimeout(this.timer);
		this.timer = undefined;
		if (this.drafts.size > 100) {
			const oldest = [...this.drafts.entries()].sort((a, b) => a[1].time - b[1].time).slice(0, this.drafts.size - 100);
			for (const [key] of oldest) {
				this.drafts.delete(key);
				this.write(this.imagesKey(key), undefined);
			}
		}
		this.write('chatDrafts', [...this.drafts.entries()]);
	}

	dispose(): void {
		if (this.timer) {
			this.flush();
		}
	}
}
