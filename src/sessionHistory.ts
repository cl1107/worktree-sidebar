export type HistoryEntry = { sessionId: string; label: string; description?: string };
export type HistoryPage = { items: HistoryEntry[]; nextCursor?: string };

export function historyTime(timestamp: number): string {
	const date = new Date(timestamp);
	if (!Number.isFinite(date.getTime())) throw new Error('Invalid session update time.');
	const pad = (n: number) => String(n).padStart(2, '0');
	const day = [String(date.getFullYear()).padStart(4, '0'), pad(date.getMonth() + 1), pad(date.getDate())].join('-');
	return day + ' ' + [date.getHours(), date.getMinutes(), date.getSeconds()].map(pad).join(':');
}
