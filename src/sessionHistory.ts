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
