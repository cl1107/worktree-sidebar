export type ChatAgent = 'codex' | 'agy' | 'copilot';
export type SessionAgent = ChatAgent | 'freehand' | 'terminal';

export type HistoryEntry = {
	sessionId: string;
	label: string;
	description?: string;
	updatedAt?: number;
	agent?: ChatAgent;
	cwd?: string;
	hasNativeName?: boolean;
	rawPreview?: string;
	archived?: boolean;
};

export type HistoryPage = {
	items: HistoryEntry[];
	nextCursor?: string;
};

export const CHAT_AGENTS: readonly ChatAgent[] = ['codex', 'agy', 'copilot'];

export function agentDisplayName(agent: SessionAgent): string {
	switch (agent) {
		case 'codex': return 'Codex';
		case 'agy': return 'Antigravity';
		case 'copilot': return 'Copilot';
		case 'freehand': return 'Freehand';
		case 'terminal': return 'Terminal';
	}
}

export function sessionDedupKey(agent: ChatAgent, cwd: string, nativeId: string): string {
	return `${agent}\0${cwd}\0${nativeId}`;
}

export const ARCHIVED_SESSIONS_KEY = 'worktreeSidebar.archivedSessions';

export type ArchiveMemento = {
	get<T>(key: string, defaultValue: T): T;
	update(key: string, value: unknown): Thenable<void>;
};

export class ArchivedSessions {
	private readonly keys: Set<string>;

	constructor(private readonly store?: ArchiveMemento) {
		const saved = store?.get<unknown>(ARCHIVED_SESSIONS_KEY, []);
		this.keys = new Set(Array.isArray(saved) ? saved.filter((item): item is string => typeof item === 'string' && item.length > 0) : []);
	}

	isArchived(agent: ChatAgent, cwd: string, nativeId: string): boolean {
		return this.keys.has(sessionDedupKey(agent, cwd, nativeId));
	}

	async archive(agent: ChatAgent, cwd: string, nativeId: string): Promise<void> {
		const key = sessionDedupKey(agent, cwd, nativeId);
		if (this.keys.has(key)) return;
		this.keys.add(key);
		await this.persist();
	}

	async unarchive(agent: ChatAgent, cwd: string, nativeId: string): Promise<void> {
		const key = sessionDedupKey(agent, cwd, nativeId);
		if (!this.keys.delete(key)) return;
		await this.persist();
	}

	async remove(agent: ChatAgent, cwd: string, nativeId: string): Promise<void> {
		await this.unarchive(agent, cwd, nativeId);
	}

	private async persist(): Promise<void> {
		if (!this.store) return;
		await this.store.update(ARCHIVED_SESSIONS_KEY, [...this.keys].sort());
	}
}

export function historyTime(timestamp: number): string {
	const date = new Date(timestamp);
	if (!Number.isFinite(date.getTime())) throw new Error('Invalid session update time.');
	const pad = (n: number) => String(n).padStart(2, '0');
	const day = [String(date.getFullYear()).padStart(4, '0'), pad(date.getMonth() + 1), pad(date.getDate())].join('-');
	return day + ' ' + [date.getHours(), date.getMinutes(), date.getSeconds()].map(pad).join(':');
}

export function relativeHistoryTime(timestamp: number | undefined, now = Date.now()): string {
	if (timestamp === undefined || !Number.isFinite(timestamp)) {
		return '';
	}
	const date = new Date(timestamp);
	const current = new Date(now);
	const pad = (n: number) => String(n).padStart(2, '0');
	const startOfToday = new Date(current.getFullYear(), current.getMonth(), current.getDate()).getTime();
	const startOfDay = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
	const dayDiff = Math.round((startOfToday - startOfDay) / 86400000);
	if (dayDiff === 0) {
		return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
	}
	if (dayDiff === 1) {
		return 'Yesterday';
	}
	if (date.getFullYear() === current.getFullYear()) {
		return `${pad(date.getMonth() + 1)}/${pad(date.getDate())}`;
	}
	return `${date.getFullYear()}/${pad(date.getMonth() + 1)}/${pad(date.getDate())}`;
}
