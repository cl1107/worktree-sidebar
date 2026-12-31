import * as vscode from 'vscode';
import { agentIcon } from './agentIcons';
import { AgentDock, AgentPanel } from './agentPanel';
import {
	agentDisplayName,
	ArchivedSessions,
	CHAT_AGENTS,
	ChatAgent,
	HistoryEntry,
	HistoryPage,
	relativeHistoryTime,
	SessionAgent,
	sessionDedupKey,
} from './sessionHistory';
import { message } from './stdioRpc';
import { Terminals } from './terminals';
import { WorktreeNode, worktreeName } from './tree';

export const HISTORY_CACHE_TTL_MS = 60_000;
const AGY_CONCURRENCY_LIMIT = 2;

export interface SessionSummary {
	id: string;
	cwd: string;
	worktreeLabel: string;
	agent: SessionAgent;
	nativeId?: string;
	title: string;
	updatedAt?: number;
	state: 'active' | 'history';
	location?: 'editor' | 'sidebar';
	working: boolean;
	waitingApproval: boolean;
	unread: boolean;
	modelLabel?: string;
	hasNativeName?: boolean;
	rawPreview?: string;
	archived?: boolean;
	panel?: AgentPanel;
	terminal?: vscode.Terminal;
}

export interface HistoryBatchResult {
	items: SessionSummary[];
	hasMore: boolean;
	errors: Partial<Record<ChatAgent, string>>;
}

export interface HistoryProviders {
	listCodex(cwd: string, search: string, cursor?: string, signal?: AbortSignal, archived?: boolean): Promise<HistoryPage>;
	listAgy(cwd: string, signal?: AbortSignal): Promise<HistoryPage>;
	listAgyAll?(signal?: AbortSignal): Promise<HistoryPage>;
	listCopilotAll(signal?: AbortSignal): Promise<HistoryPage>;
}

export interface SessionActions {
	worktrees(): WorktreeNode[];
	resume(agent: ChatAgent, cwd: string, sessionId: string, target?: 'sidebar' | 'editor'): Promise<void>;
	openNew?(agent: ChatAgent, cwd: string, target?: 'sidebar' | 'editor'): Promise<void>;
	generateTitle?(summary: SessionSummary): Promise<string | undefined>;
	backfillCodexTitles?(cwd?: string): Promise<void>;
	archiveSession?(summary: SessionSummary): Promise<boolean>;
	unarchiveSession?(summary: SessionSummary, options?: { silent?: boolean }): Promise<boolean>;
	deleteSession?(summary: SessionSummary): Promise<boolean>;
}

export class ConcurrencyLimiter {
	private active = 0;
	private readonly waiters: (() => void)[] = [];

	constructor(private readonly max: number) {}

	async run<T>(task: () => Promise<T>): Promise<T> {
		if (this.active >= this.max) {
			await new Promise<void>(resolve => this.waiters.push(resolve));
		}
		this.active++;
		try {
			return await task();
		} finally {
			this.active--;
			this.waiters.shift()?.();
		}
	}
}

export function activePriorityRank(item: Pick<SessionSummary, 'waitingApproval' | 'working' | 'unread'>): number {
	if (item.waitingApproval) return 0;
	if (item.working) return 1;
	if (item.unread) return 2;
	return 3;
}

export function sortActiveSummaries<T extends Pick<SessionSummary, 'waitingApproval' | 'working' | 'unread' | 'updatedAt'>>(items: readonly T[]): T[] {
	return [...items].sort((a, b) => {
		const rankDiff = activePriorityRank(a) - activePriorityRank(b);
		if (rankDiff !== 0) return rankDiff;
		return (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
	});
}

export function deduplicateAndSortHistory(
	entries: readonly HistoryEntry[],
	activeKeys: ReadonlySet<string>,
	worktreeLabelForCwd: (cwd: string) => string,
): SessionSummary[] {
	const seen = new Set<string>();
	const result: SessionSummary[] = [];
	for (const entry of entries) {
		const agent = entry.agent;
		const cwd = entry.cwd;
		if (!agent || !cwd) continue;
		const key = sessionDedupKey(agent, cwd, entry.sessionId);
		if (activeKeys.has(key) || seen.has(key)) {
			continue;
		}
		seen.add(key);
		result.push({
			id: key,
			cwd,
			worktreeLabel: worktreeLabelForCwd(cwd),
			agent,
			nativeId: entry.sessionId,
			title: entry.label,
			updatedAt: entry.updatedAt,
			state: 'history',
			working: false,
			waitingApproval: false,
			unread: false,
			hasNativeName: entry.hasNativeName,
			rawPreview: entry.rawPreview,
			archived: entry.archived,
		});
	}
	return result.sort((a, b) => {
		const aTime = a.updatedAt;
		const bTime = b.updatedAt;
		if (aTime !== undefined && bTime !== undefined && aTime !== bTime) {
			return bTime - aTime;
		}
		if (aTime !== undefined && bTime === undefined) return -1;
		if (aTime === undefined && bTime !== undefined) return 1;
		return a.title.localeCompare(b.title);
	});
}

export function matchesSessionSearch(item: Pick<SessionSummary, 'title' | 'agent' | 'worktreeLabel' | 'nativeId'>, query: string): boolean {
	const term = query.trim().toLowerCase();
	if (!term) return true;
	const tokens = term.split(/\s+/).filter(Boolean);
	const haystack = [
		item.title,
		agentDisplayName(item.agent),
		item.agent,
		item.worktreeLabel,
		item.nativeId ?? '',
	].join(' ').toLowerCase();
	return tokens.every(token => haystack.includes(token));
}

type CacheEntry<T> = {
	value: T;
	expiresAt: number;
};

type CodexCacheState = {
	items: HistoryEntry[];
	nextCursor?: string;
	expiresAt: number;
};

type HistoryRequest = {
	agent: ChatAgent;
	cwd?: string;
	controller: AbortController;
	promise: Promise<unknown>;
	subscribers: number;
};

export class SessionHistoryCache {
	private readonly codexCache = new Map<string, CodexCacheState>();
	private readonly agyCache = new Map<string, CacheEntry<HistoryEntry[]>>();
	private agyAllCache?: CacheEntry<Map<string, HistoryEntry[]>>;
	private copilotCache?: CacheEntry<Map<string, HistoryEntry[]>>;
	private readonly inflight = new Map<string, HistoryRequest>();
	private readonly agyLimiter = new ConcurrencyLimiter(AGY_CONCURRENCY_LIMIT);

	constructor(
		private readonly providers: HistoryProviders,
		private readonly now: () => number = () => Date.now(),
		private readonly ttlMs: number = HISTORY_CACHE_TTL_MS,
	) {}

	private codexKey(cwd: string, search: string, archived = false): string {
		return JSON.stringify([cwd, search.trim(), archived]);
	}

	invalidate(cwd?: string, agent?: ChatAgent): void {
		for (const [key, request] of this.inflight) {
			if (agent && request.agent !== agent) continue;
			if (cwd && request.cwd && cwd !== request.cwd) continue;
			this.inflight.delete(key);
			request.controller.abort();
		}
		if (!agent || agent === 'codex') {
			if (!cwd) {
				this.codexCache.clear();
			} else {
				const prefix = JSON.stringify([cwd]).slice(0, -1) + ',';
				for (const key of this.codexCache.keys()) {
					if (key.startsWith(prefix)) {
						this.codexCache.delete(key);
					}
				}
			}
		}
		if (!agent || agent === 'agy') {
			this.agyAllCache = undefined;
			if (!cwd) this.agyCache.clear();
			else this.agyCache.delete(cwd);
		}
		if (!agent || agent === 'copilot') {
			this.copilotCache = undefined;
		}
	}

	private async coalesce<T>(
		key: string, agent: ChatAgent, cwd: string | undefined, signal: AbortSignal | undefined,
		loader: (signal: AbortSignal) => Promise<T>,
	): Promise<T> {
		signal?.throwIfAborted();
		let request = this.inflight.get(key);
		if (!request) {
			const controller = new AbortController();
			const promise = loader(controller.signal).finally(() => {
				if (this.inflight.get(key)?.controller === controller) this.inflight.delete(key);
			});
			request = { agent, cwd, controller, promise, subscribers: 0 };
			this.inflight.set(key, request);
		}

		// A quick pick, sidebar and tree can share a request. Only the last
		// subscriber leaving should cancel the underlying agent query.
		const shared = request;
		shared.subscribers++;
		return new Promise<T>((resolve, reject) => {
			const onAbort = () => {
				if (--shared.subscribers === 0 && this.inflight.get(key) === shared) {
					this.inflight.delete(key);
					shared.controller.abort();
				}
				reject(signal?.reason);
			};
			signal?.addEventListener('abort', onAbort, { once: true });
			(shared.promise as Promise<T>).then(resolve, reject)
				.finally(() => signal?.removeEventListener('abort', onAbort));
		});
	}

	async getCodex(
		cwd: string,
		search = '',
		options?: { force?: boolean; loadMore?: boolean; signal?: AbortSignal; archived?: boolean },
	): Promise<{ items: HistoryEntry[]; hasMore: boolean }> {
		const archived = Boolean(options?.archived);
		const key = this.codexKey(cwd, search, archived);
		const cached = this.codexCache.get(key);
		const now = this.now();

		if (options?.loadMore && cached && cached.nextCursor) {
			const cursor = cached.nextCursor;
			return this.coalesce(`codex:more:${key}:${cursor}`, 'codex', cwd, options?.signal, async signal => {
				const page = await this.providers.listCodex(cwd, search, cursor, signal, archived);
				signal.throwIfAborted();
				const seen = new Set(cached.items.map(item => item.sessionId));
				const merged = [...cached.items];
				for (const item of page.items) {
					if (!seen.has(item.sessionId)) {
						seen.add(item.sessionId);
						merged.push({ ...item, agent: 'codex', cwd: item.cwd ?? cwd, archived: archived || item.archived || undefined });
					}
				}
				const next: CodexCacheState = {
					items: merged,
					nextCursor: page.nextCursor,
					expiresAt: this.now() + this.ttlMs,
				};
				this.codexCache.set(key, next);
				return { items: next.items, hasMore: Boolean(next.nextCursor) };
			});
		}

		if (!options?.force && cached && cached.expiresAt > now) {
			return { items: cached.items, hasMore: Boolean(cached.nextCursor) };
		}

		return this.coalesce(`codex:${key}`, 'codex', cwd, options?.signal, async signal => {
			const page = await this.providers.listCodex(cwd, search, undefined, signal, archived);
			signal.throwIfAborted();
			const items = page.items.map(item => ({
				...item,
				agent: 'codex' as const,
				cwd: item.cwd ?? cwd,
				archived: archived || item.archived || undefined,
			}));
			const next: CodexCacheState = {
				items,
				nextCursor: page.nextCursor,
				expiresAt: this.now() + this.ttlMs,
			};
			this.codexCache.set(key, next);
			return { items: next.items, hasMore: Boolean(next.nextCursor) };
		});
	}

	async getAgy(cwd: string, options?: { force?: boolean; signal?: AbortSignal }): Promise<HistoryEntry[]> {
		if (this.providers.listAgyAll) {
			const grouped = await this.getAgyGrouped(options);
			return grouped.get(cwd) ?? [];
		}
		const cached = this.agyCache.get(cwd);
		const now = this.now();
		if (!options?.force && cached && cached.expiresAt > now) {
			return cached.value;
		}
		return this.coalesce(`agy:${cwd}`, 'agy', cwd, options?.signal, signal => this.agyLimiter.run(async () => {
			signal.throwIfAborted();
			const page = await this.providers.listAgy(cwd, signal);
			signal.throwIfAborted();
			const items = page.items.map(item => ({ ...item, agent: 'agy' as const, cwd: item.cwd ?? cwd }));
			this.agyCache.set(cwd, { value: items, expiresAt: this.now() + this.ttlMs });
			return items;
		}));
	}

	async getAgyGrouped(options?: { force?: boolean; signal?: AbortSignal }): Promise<Map<string, HistoryEntry[]>> {
		const now = this.now();
		if (!options?.force && this.agyAllCache && this.agyAllCache.expiresAt > now) {
			return this.agyAllCache.value;
		}
		return this.coalesce('agy:all', 'agy', undefined, options?.signal, async signal => {
			const page = await this.providers.listAgyAll!(signal);
			signal.throwIfAborted();
			const grouped = new Map<string, HistoryEntry[]>();
			for (const item of page.items) {
				const itemCwd = item.cwd;
				if (!itemCwd) continue;
				const bucket = grouped.get(itemCwd) ?? [];
				bucket.push({ ...item, agent: 'agy', cwd: itemCwd });
				grouped.set(itemCwd, bucket);
			}
			this.agyAllCache = { value: grouped, expiresAt: this.now() + this.ttlMs };
			return grouped;
		});
	}

	async getCopilot(cwd: string, options?: { force?: boolean; signal?: AbortSignal }): Promise<HistoryEntry[]> {
		const grouped = await this.getCopilotGrouped(options);
		return grouped.get(cwd) ?? [];
	}

	async getCopilotGrouped(options?: { force?: boolean; signal?: AbortSignal }): Promise<Map<string, HistoryEntry[]>> {
		const now = this.now();
		if (!options?.force && this.copilotCache && this.copilotCache.expiresAt > now) {
			return this.copilotCache.value;
		}
		return this.coalesce('copilot:all', 'copilot', undefined, options?.signal, async signal => {
			const page = await this.providers.listCopilotAll(signal);
			signal.throwIfAborted();
			const grouped = new Map<string, HistoryEntry[]>();
			for (const item of page.items) {
				const itemCwd = item.cwd;
				if (!itemCwd) continue;
				const bucket = grouped.get(itemCwd) ?? [];
				bucket.push({ ...item, agent: 'copilot', cwd: itemCwd });
				grouped.set(itemCwd, bucket);
			}
			this.copilotCache = { value: grouped, expiresAt: this.now() + this.ttlMs };
			return grouped;
		});
	}

	hasMoreCodex(cwd: string, search = '', archived = false): boolean {
		const cached = this.codexCache.get(this.codexKey(cwd, search, archived));
		return Boolean(cached?.nextCursor);
	}
}

export class SessionManager implements vscode.Disposable {
	readonly changed = new vscode.EventEmitter<void>();
	readonly onDidChange = this.changed.event;
	readonly historyCache: SessionHistoryCache;
	readonly archivedStore: ArchivedSessions;
	private readonly resuming = new Map<string, Promise<void>>();
	private readonly listeners: vscode.Disposable[] = [];

	constructor(
		private readonly extension: vscode.Uri,
		private readonly dock: AgentDock,
		private readonly terminals: Terminals,
		providers: HistoryProviders,
		private readonly actions: SessionActions,
		private readonly log: vscode.LogOutputChannel,
		archivedStore?: ArchivedSessions,
	) {
		this.historyCache = new SessionHistoryCache(providers);
		this.archivedStore = archivedStore ?? new ArchivedSessions();
		this.listeners.push(
			this.changed,
			dock.sessionChanged.event(() => this.changed.fire()),
		);
	}

	worktreeLabel(cwd: string): string {
		const node = this.actions.worktrees().find(item => item.location === cwd);
		return node ? worktreeName(node.entry) : cwd;
	}

	iconForAgent(agent: SessionAgent): vscode.ThemeIcon | { light: vscode.Uri; dark: vscode.Uri } {
		if (agent !== 'terminal') {
			return agentIcon(this.extension, agent);
		}
		return new vscode.ThemeIcon('terminal');
	}

	panelAgent(panel: AgentPanel): ChatAgent | 'freehand' {
		if (panel.agentId) return panel.agentId;
		if (panel.type === 'worktreeSidebar.codexGui') return 'codex';
		if (panel.type === 'worktreeSidebar.agyGui') return 'agy';
		if (panel.type === 'worktreeSidebar.copilotGui') return 'copilot';
		if (panel.type === 'worktreeSidebar.freehandGui') return 'freehand';
		return 'codex';
	}

	activeSessions(cwd?: string): SessionSummary[] {
		const worktrees = this.actions.worktrees();
		const worktreeMap = new Map(worktrees.map(node => [node.location, node]));
		const items: SessionSummary[] = [];

		const panels = cwd ? this.dock.sessions(cwd) : this.dock.allSessions();
		for (const panel of panels) {
			const agent = this.panelAgent(panel);
			items.push({
				id: panel.nativeId && agent !== 'freehand'
					? sessionDedupKey(agent, panel.cwd, panel.nativeId)
					: `panel:${panel.id}`,
				cwd: panel.cwd,
				worktreeLabel: this.worktreeLabel(panel.cwd),
				agent,
				nativeId: panel.nativeId,
				title: panel.chatName || panel.title,
				updatedAt: panel.lastActivityAt,
				state: 'active',
				location: panel.inBackground ? undefined : panel.inSidebar ? 'sidebar' : 'editor',
				working: panel.working,
				waitingApproval: panel.waitingApproval,
				unread: panel.unread,
				modelLabel: panel.modelLabel,
				panel,
			});
		}

		const targetWorktrees = cwd
			? (worktreeMap.has(cwd) ? [worktreeMap.get(cwd)!] : [])
			: worktrees;
		for (const node of targetWorktrees) {
			for (const terminal of this.terminals.openTerminals(node)) {
				items.push({
					id: `terminal:${node.location}:${terminal.name}`,
					cwd: node.location,
					worktreeLabel: worktreeName(node.entry),
					agent: 'terminal',
					title: terminal.name,
					updatedAt: 0,
					state: 'active',
					working: false,
					waitingApproval: false,
					unread: false,
					terminal,
				});
			}
		}

		return sortActiveSummaries(items);
	}

	activeNativeKeys(cwd?: string): Set<string> {
		const keys = new Set<string>();
		const panels = cwd ? this.dock.sessions(cwd) : this.dock.allSessions();
		for (const panel of panels) {
			const agent = this.panelAgent(panel);
			if (agent !== 'freehand' && panel.nativeId) {
				keys.add(sessionDedupKey(agent, panel.cwd, panel.nativeId));
			}
		}
		return keys;
	}

	findActivePanel(agent: ChatAgent, cwd: string, nativeId: string): AgentPanel | undefined {
		for (const panel of this.dock.sessions(cwd)) {
			if (this.panelAgent(panel) === agent && panel.nativeId === nativeId) {
				return panel;
			}
		}
		return undefined;
	}

	findBlankUnifiedPanel(cwd: string): AgentPanel | undefined {
		return this.dock.sessions(cwd)
			.filter(panel => panel.isBlank && this.panelAgent(panel) !== 'freehand')
			.sort((a, b) => b.lastFocus - a.lastFocus)[0];
	}

	async listHistory(
		cwd: string,
		options?: {
			agents?: readonly ChatAgent[];
			search?: string;
			force?: boolean;
			loadMoreCodex?: boolean;
			archived?: boolean;
			signal?: AbortSignal;
			onProgress?: (batch: HistoryBatchResult) => void;
		},
	): Promise<HistoryBatchResult> {
		const agents = options?.agents ?? CHAT_AGENTS;
		const search = options?.search ?? '';
		const archived = Boolean(options?.archived);
		const entries: HistoryEntry[] = [];
		const errors: Partial<Record<ChatAgent, string>> = {};
		let hasMore = false;

		const buildResult = (): HistoryBatchResult => {
			const activeKeys = this.activeNativeKeys(cwd);
			let items = deduplicateAndSortHistory(entries, activeKeys, c => this.worktreeLabel(c));
			if (search.trim()) {
				items = items.filter(item => matchesSessionSearch(item, search));
			}
			return { items, hasMore, errors: { ...errors } };
		};

		await Promise.all(agents.map(async agent => {
			try {
				if (agent === 'codex') {
					const result = await this.historyCache.getCodex(cwd, search, {
						force: options?.force,
						loadMore: options?.loadMoreCodex,
						archived,
						signal: options?.signal,
					});
					entries.push(...result.items);
					hasMore = result.hasMore;
				} else if (agent === 'agy') {
					const items = await this.historyCache.getAgy(cwd, {
						force: options?.force,
						signal: options?.signal,
					});
					for (const item of items) {
						const isArch = this.archivedStore.isArchived('agy', item.cwd ?? cwd, item.sessionId);
						if (isArch === archived) {
							entries.push({ ...item, archived: isArch || undefined });
						}
					}
				} else if (agent === 'copilot') {
					const items = await this.historyCache.getCopilot(cwd, {
						force: options?.force,
						signal: options?.signal,
					});
					for (const item of items) {
						const isArch = Boolean(item.archived) || this.archivedStore.isArchived('copilot', item.cwd ?? cwd, item.sessionId);
						if (isArch === archived) {
							entries.push({ ...item, archived: isArch || undefined });
						}
					}
				}
			} catch (error) {
				if (options?.signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
					return;
				}
				const text = message(error);
				errors[agent] = text;
				this.log.warn(`History query failed (${agent} @ ${cwd}): ${text}`);
			} finally {
				if (options?.onProgress && !options.signal?.aborted) {
					options.onProgress(buildResult());
				}
			}
		}));

		return buildResult();
	}

	/** Query the same cached history as Recent Sessions, without opening a QuickPick. */
	async browseSessions(
		options: { cwd?: string; query: string; archived?: boolean; force?: boolean; loadMore?: boolean; signal: AbortSignal },
		onUpdate: (state: HistoryBatchResult) => void,
	): Promise<HistoryBatchResult> {
		const { cwd, query, force, loadMore, signal } = options;
		const archived = Boolean(options.archived);
		const targets = [...new Set(this.actions.worktrees()
			.filter(node => node.available && (!cwd || node.location === cwd)).map(node => node.location))];
		const allowed = new Set(targets);
		const batches = new Map<string, HistoryBatchResult>();
		const snapshot = (): HistoryBatchResult => {
			const allActive = archived ? [] : this.activeSessions(cwd).filter(item => allowed.has(item.cwd));
			const activeIds = new Set(allActive.map(item => item.id));
			const errors: HistoryBatchResult['errors'] = {};
			const history = [...batches.values()].flatMap(batch => {
				Object.assign(errors, batch.errors);
				return batch.items;
			}).filter(item => allowed.has(item.cwd) && !activeIds.has(item.id))
				.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || a.title.localeCompare(b.title));
			const unique = new Map(history.map(item => [item.id, item]));
			return {
				items: [...allActive.filter(item => matchesSessionSearch(item, query)), ...unique.values()],
				errors,
				hasMore: [...batches.values()].some(batch => batch.hasMore),
			};
		};
		const update = (target: string, batch: HistoryBatchResult) => {
			if (signal.aborted) return;
			batches.set(target, batch);
			onUpdate(snapshot());
		};
		if (!signal.aborted && !loadMore && !force) onUpdate(snapshot());
		// Bound simultaneous worktrees; grouped Antigravity/Copilot and Codex pages use the existing cache.
		const limiter = new ConcurrencyLimiter(4);
		await Promise.all(targets.map(target => limiter.run(async () => {
			if (signal.aborted) return;
			const result = await this.listHistory(target, {
				search: query, archived, force, loadMoreCodex: loadMore, signal,
				onProgress: loadMore || force ? undefined : partial => update(target, partial),
			});
			if (loadMore || force) batches.set(target, result);
		})));
		return snapshot();
	}

	async recentSessions(
		cwd: string,
		limit = 5,
		signal?: AbortSignal,
		onUpdate?: (partial: { items: SessionSummary[]; errors: Partial<Record<ChatAgent, string>> }) => void,
	): Promise<{ items: SessionSummary[]; errors: Partial<Record<ChatAgent, string>> }> {
		const active = this.activeSessions(cwd).filter(item => item.agent !== 'terminal');
		const history = await this.listHistory(cwd, {
			signal,
			onProgress: onUpdate ? partial => {
				onUpdate({
					items: [...active, ...partial.items].slice(0, limit),
					errors: partial.errors,
				});
			} : undefined,
		});
		const merged: SessionSummary[] = [...active, ...history.items].slice(0, limit);
		return { items: merged, errors: history.errors };
	}

	invalidateHistory(cwd?: string, agent?: ChatAgent): void {
		this.historyCache.invalidate(cwd, agent);
		this.changed.fire();
	}

	async focusSession(summary: SessionSummary, target?: 'sidebar' | 'editor'): Promise<void> {
		if (summary.panel) {
			if (target === 'sidebar' && !summary.panel.inSidebar) {
				await this.dock.show(summary.panel);
			} else if (target === 'editor' && summary.panel.inSidebar) {
				summary.panel.move();
			} else {
				summary.panel.reveal();
			}
			return;
		}
		if (summary.terminal) {
			summary.terminal.show();
			return;
		}
		if (summary.state === 'history' && summary.nativeId && summary.agent !== 'freehand' && summary.agent !== 'terminal') {
			if (summary.archived && this.actions.unarchiveSession) {
				await this.actions.unarchiveSession(summary, { silent: true });
			}
			await this.resumeHistory(summary.agent, summary.cwd, summary.nativeId, target);
		}
	}

	async resumeHistory(agent: ChatAgent, cwd: string, sessionId: string, target?: 'sidebar' | 'editor'): Promise<void> {
		const existing = this.findActivePanel(agent, cwd, sessionId);
		if (existing) {
			if (target === 'sidebar' && !existing.inSidebar) {
				await this.dock.show(existing);
			} else if (target === 'editor' && (existing.inSidebar || existing.inBackground)) {
				existing.move();
			} else {
				existing.reveal();
			}
			return;
		}
		const key = sessionDedupKey(agent, cwd, sessionId);
		const inflight = this.resuming.get(key);
		if (inflight) {
			return inflight;
		}
		const run = this.actions.resume(agent, cwd, sessionId, target).finally(() => {
			if (this.resuming.get(key) === run) {
				this.resuming.delete(key);
			}
		});
		this.resuming.set(key, run);
		return run;
	}

	async pickSessionSearch(options?: {
		cwd?: string;
		target?: 'sidebar' | 'editor';
		title?: string;
		includeActive?: boolean;
		agents?: readonly ChatAgent[];
		archived?: boolean;
	}): Promise<void> {
		const dockButton: vscode.QuickInputButton = {
			iconPath: new vscode.ThemeIcon('layout-sidebar-right'),
			tooltip: 'Open in Secondary Side Bar',
		};
		const nameButton: vscode.QuickInputButton = {
			iconPath: new vscode.ThemeIcon('sparkle'),
			tooltip: 'Generate Title with AI',
		};
		const archiveButton: vscode.QuickInputButton = {
			iconPath: new vscode.ThemeIcon('archive'),
			tooltip: 'Archive Session',
		};
		const unarchiveButton: vscode.QuickInputButton = {
			iconPath: new vscode.ThemeIcon('inbox'),
			tooltip: 'Unarchive Session',
		};
		const deleteButton: vscode.QuickInputButton = {
			iconPath: new vscode.ThemeIcon('trash'),
			tooltip: 'Delete Session',
		};
		const backfillButton: vscode.QuickInputButton = {
			iconPath: new vscode.ThemeIcon('sparkle'),
			tooltip: 'Generate Titles for Unnamed Codex History',
		};
		const showArchivedButton: vscode.QuickInputButton = {
			iconPath: new vscode.ThemeIcon('archive'),
			tooltip: 'Show Archived Sessions',
		};
		const showRegularButton: vscode.QuickInputButton = {
			iconPath: new vscode.ThemeIcon('history'),
			tooltip: 'Show Active & History Sessions',
		};
		const refreshButton: vscode.QuickInputButton = {
			iconPath: new vscode.ThemeIcon('refresh'),
			tooltip: 'Refresh History',
		};

		type SearchPickItem = vscode.QuickPickItem & (
			| { kindType: 'session'; summary: SessionSummary }
			| { kindType: 'retry'; agent: ChatAgent; cwds: string[] }
		);

		let showArchived = Boolean(options?.archived);
		const baseTitle = options?.title ?? (options?.cwd ? `Sessions · ${this.worktreeLabel(options.cwd)}` : 'Search All Sessions');
		const picker = vscode.window.createQuickPick<SearchPickItem>();
		const syncPickerChrome = () => {
			picker.title = showArchived ? `${baseTitle} (Archived)` : baseTitle;
			picker.placeholder = showArchived
				? 'Search archived sessions by title, agent, or worktree…'
				: 'Search by title, agent, or worktree…';
			const buttons: vscode.QuickInputButton[] = [];
			if (!showArchived && this.actions.backfillCodexTitles) {
				buttons.push(backfillButton);
			}
			buttons.push(showArchived ? showRegularButton : showArchivedButton);
			buttons.push(refreshButton);
			picker.buttons = buttons;
		};
		picker.matchOnDescription = true;
		picker.matchOnDetail = true;
		syncPickerChrome();

		const includeActive = options?.includeActive !== false;
		const agents = options?.agents ?? CHAT_AGENTS;
		const targetWorktrees = options?.cwd
			? [options.cwd]
			: this.actions.worktrees().filter(node => node.available).map(node => node.location);

		let revision = 0;
		let debounce: NodeJS.Timeout | undefined;
		let controller: AbortController | undefined;
		let closed = false;
		let historyItems: SessionSummary[] = [];
		let failedAgents = new Map<ChatAgent, string>();

		const toPickItem = (summary: SessionSummary): SearchPickItem => {
			const statusParts: string[] = [agentDisplayName(summary.agent), summary.worktreeLabel];
			if (summary.state === 'active') {
				if (summary.waitingApproval) statusParts.push('Waiting approval');
				else if (summary.working) statusParts.push('Working');
				else if (summary.unread) statusParts.push('Unread');
				else statusParts.push('Active');
				if (summary.location === 'sidebar') statusParts.push('Side Bar');
			} else {
				const time = relativeHistoryTime(summary.updatedAt);
				if (time) statusParts.push(time);
				if (summary.archived) statusParts.push('Archived');
			}
			const isChat = summary.agent !== 'terminal' && summary.agent !== 'freehand';
			const canDock = summary.agent !== 'terminal';
			const canName = Boolean(this.actions.generateTitle && isChat && !summary.archived);
			const canManage = Boolean(isChat && summary.nativeId);
			const buttons: vscode.QuickInputButton[] = [];
			if (canName) buttons.push(nameButton);
			if (canManage && summary.archived && this.actions.unarchiveSession) buttons.push(unarchiveButton);
			if (canManage && !summary.archived && this.actions.archiveSession) buttons.push(archiveButton);
			if (canManage && this.actions.deleteSession) buttons.push(deleteButton);
			if (canDock) buttons.push(dockButton);
			return {
				kindType: 'session',
				summary,
				label: summary.title,
				description: statusParts.join(' · '),
				iconPath: this.iconForAgent(summary.agent),
				buttons: buttons.length ? buttons : undefined,
				alwaysShow: true,
			};
		};

		const renderItems = (query: string) => {
			if (closed) return;
			const items: SearchPickItem[] = [];
			const active = !showArchived && includeActive
				? this.activeSessions(options?.cwd).filter(item => matchesSessionSearch(item, query))
				: [];
			if (active.length) {
				items.push({ kindType: 'session', summary: active[0], label: 'Active Sessions', kind: vscode.QuickPickItemKind.Separator });
				for (const item of active) {
					items.push(toPickItem(item));
				}
			}

			const activeKeys = this.activeNativeKeys(options?.cwd);
			const filteredHistory = historyItems.filter(item => {
				if (item.nativeId && item.agent !== 'freehand' && item.agent !== 'terminal') {
					if (activeKeys.has(sessionDedupKey(item.agent, item.cwd, item.nativeId))) {
						return false;
					}
				}
				return matchesSessionSearch(item, query);
			});

			if (filteredHistory.length) {
				items.push({
					kindType: 'session',
					summary: filteredHistory[0],
					label: showArchived ? 'Archived' : 'History',
					kind: vscode.QuickPickItemKind.Separator,
				});
				for (const item of filteredHistory) {
					items.push(toPickItem(item));
				}
			}

			if (failedAgents.size) {
				for (const [agent, err] of failedAgents) {
					items.push({
						kindType: 'retry',
						agent,
						cwds: targetWorktrees,
						label: `$(warning) Retry ${agentDisplayName(agent)} history`,
						description: err.slice(0, 100),
						alwaysShow: true,
					});
				}
			}

			picker.items = items;
		};

		const runQuery = (query: string, force = false, onlyAgent?: ChatAgent) => {
			const myRevision = ++revision;
			controller?.abort();
			controller = new AbortController();
			const signal = controller.signal;

			if (!onlyAgent) {
				failedAgents = new Map();
			} else {
				failedAgents.delete(onlyAgent);
			}

			const currentMap = new Map<string, SessionSummary>();
			if (onlyAgent) {
				for (const existing of historyItems) {
					currentMap.set(existing.id, existing);
				}
			} else {
				historyItems = [];
			}

			renderItems(query);
			if (!targetWorktrees.length) {
				picker.busy = false;
				return;
			}
			picker.busy = true;

			const activeKeys = this.activeNativeKeys(options?.cwd);
			const queryAgents = onlyAgent ? [onlyAgent] : agents;
			const tasks: Promise<void>[] = [];

			const publishIncremental = () => {
				if (closed || myRevision !== revision) return;
				historyItems = [...currentMap.values()].sort((a, b) => {
					if (a.updatedAt !== undefined && b.updatedAt !== undefined && a.updatedAt !== b.updatedAt) {
						return b.updatedAt - a.updatedAt;
					}
					if (a.updatedAt !== undefined && b.updatedAt === undefined) return -1;
					if (a.updatedAt === undefined && b.updatedAt !== undefined) return 1;
					return a.title.localeCompare(b.title);
				});
				renderItems(picker.value);
			};

			const addEntries = (entries: readonly HistoryEntry[]) => {
				const deduped = deduplicateAndSortHistory(entries, activeKeys, c => this.worktreeLabel(c));
				for (const entry of deduped) {
					currentMap.set(entry.id, entry);
				}
				publishIncremental();
			};

			if (queryAgents.includes('copilot')) {
				tasks.push((async () => {
					try {
						const grouped = await this.historyCache.getCopilotGrouped({ force, signal });
						if (closed || myRevision !== revision) return;
						const entries: HistoryEntry[] = [];
						for (const cwd of targetWorktrees) {
							for (const item of grouped.get(cwd) ?? []) {
								const isArch = Boolean(item.archived) || this.archivedStore.isArchived('copilot', item.cwd ?? cwd, item.sessionId);
								if (isArch === showArchived) {
									entries.push({ ...item, archived: isArch || undefined });
								}
							}
						}
						addEntries(entries);
					} catch (error) {
						if (!signal.aborted && myRevision === revision && !(error instanceof Error && error.name === 'AbortError')) {
							failedAgents.set('copilot', message(error));
							publishIncremental();
						}
					}
				})());
			}

			for (const cwd of targetWorktrees) {
				if (queryAgents.includes('codex')) {
					tasks.push((async () => {
						try {
							const page = await this.historyCache.getCodex(cwd, query, { force, signal, archived: showArchived });
							if (closed || myRevision !== revision) return;
							addEntries(page.items);
						} catch (error) {
							if (!signal.aborted && myRevision === revision && !(error instanceof Error && error.name === 'AbortError')) {
								failedAgents.set('codex', message(error));
								publishIncremental();
							}
						}
					})());
				}
				if (queryAgents.includes('agy')) {
					tasks.push((async () => {
						try {
							const items = await this.historyCache.getAgy(cwd, { force, signal });
							if (closed || myRevision !== revision) return;
							const filtered: HistoryEntry[] = [];
							for (const item of items) {
								const isArch = this.archivedStore.isArchived('agy', item.cwd ?? cwd, item.sessionId);
								if (isArch === showArchived) {
									filtered.push({ ...item, archived: isArch || undefined });
								}
							}
							addEntries(filtered);
						} catch (error) {
							if (!signal.aborted && myRevision === revision && !(error instanceof Error && error.name === 'AbortError')) {
								failedAgents.set('agy', message(error));
								publishIncremental();
							}
						}
					})());
				}
			}

			void Promise.allSettled(tasks).then(() => {
				if (!closed && myRevision === revision) {
					picker.busy = false;
					renderItems(picker.value);
				}
			});
		};

		let shouldBackfill = false;
		let pendingMutation: { kind: 'archive' | 'unarchive' | 'delete'; summary: SessionSummary } | undefined;
		const chosen = await new Promise<{ item: SearchPickItem; sidebar: boolean } | undefined>(resolve => {
			let settled = false;
			const finish = (value?: { item: SearchPickItem; sidebar: boolean }) => {
				if (settled) return;
				settled = true;
				resolve(value);
				picker.hide();
			};
			picker.onDidTriggerButton(button => {
				if (button === refreshButton) {
					this.invalidateHistory(options?.cwd);
					runQuery(picker.value, true);
				} else if (button === showArchivedButton || button === showRegularButton) {
					showArchived = !showArchived;
					syncPickerChrome();
					runQuery(picker.value);
				} else if (button === backfillButton && this.actions.backfillCodexTitles) {
					shouldBackfill = true;
					finish(undefined);
				}
			});
			picker.onDidChangeValue(value => {
				renderItems(value);
				clearTimeout(debounce);
				debounce = setTimeout(() => runQuery(value), 250);
			});
			picker.onDidAccept(() => {
				const selected = picker.selectedItems[0];
				if (!selected) return;
				if (selected.kindType === 'retry') {
					this.invalidateHistory(options?.cwd, selected.agent);
					runQuery(picker.value, true, selected.agent);
					return;
				}
				finish({ item: selected, sidebar: options?.target === 'sidebar' });
			});
			picker.onDidTriggerItemButton(event => {
				if (event.item.kindType !== 'session') return;
				const targetSummary = event.item.summary;
				if (event.button === nameButton && this.actions.generateTitle) {
					picker.busy = true;
					void this.actions.generateTitle(targetSummary).then(title => {
						if (title && !closed) {
							targetSummary.title = title;
							renderItems(picker.value);
						}
					}).catch(error => {
						this.log.error(message(error));
						void vscode.window.showErrorMessage(`Could not generate title: ${message(error)}`);
					}).finally(() => {
						if (!closed) {
							picker.busy = false;
						}
					});
					return;
				}
				if (event.button === archiveButton && this.actions.archiveSession) {
					if (targetSummary.working || targetSummary.waitingApproval) {
						pendingMutation = { kind: 'archive', summary: targetSummary };
						finish(undefined);
						return;
					}
					picker.busy = true;
					void this.actions.archiveSession(targetSummary).then(ok => {
						if (ok && !closed) {
							historyItems = historyItems.filter(item => item.id !== targetSummary.id);
							renderItems(picker.value);
						}
					}).catch(error => {
						this.log.error(message(error));
						void vscode.window.showErrorMessage(`Could not archive session: ${message(error)}`);
					}).finally(() => {
						if (!closed) picker.busy = false;
					});
					return;
				}
				if (event.button === unarchiveButton && this.actions.unarchiveSession) {
					picker.busy = true;
					void this.actions.unarchiveSession(targetSummary).then(ok => {
						if (ok && !closed) {
							historyItems = historyItems.filter(item => item.id !== targetSummary.id);
							renderItems(picker.value);
						}
					}).catch(error => {
						this.log.error(message(error));
						void vscode.window.showErrorMessage(`Could not unarchive session: ${message(error)}`);
					}).finally(() => {
						if (!closed) picker.busy = false;
					});
					return;
				}
				if (event.button === deleteButton && this.actions.deleteSession) {
					pendingMutation = { kind: 'delete', summary: targetSummary };
					finish(undefined);
					return;
				}
				finish({ item: event.item, sidebar: true });
			});
			picker.onDidHide(() => finish(undefined));
			picker.show();
			runQuery('');
		});

		closed = true;
		clearTimeout(debounce);
		controller?.abort();
		picker.dispose();

		if (pendingMutation) {
			if (pendingMutation.kind === 'archive' && this.actions.archiveSession) {
				await this.actions.archiveSession(pendingMutation.summary);
			} else if (pendingMutation.kind === 'delete' && this.actions.deleteSession) {
				await this.actions.deleteSession(pendingMutation.summary);
			}
			return;
		}
		if (shouldBackfill && this.actions.backfillCodexTitles) {
			await this.actions.backfillCodexTitles(options?.cwd);
			return;
		}
		if (chosen?.item.kindType === 'session') {
			await this.focusSession(chosen.item.summary, chosen.sidebar ? 'sidebar' : options?.target);
		}
	}

	dispose(): void {
		this.historyCache.invalidate();
		for (const listener of this.listeners.splice(0)) {
			listener.dispose();
		}
	}
}
