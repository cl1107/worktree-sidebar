import * as vscode from 'vscode';
import {
	agentDisplayName,
	CHAT_AGENTS,
	ChatAgent,
	historyTime,
	relativeHistoryTime,
	SessionAgent,
} from './sessionHistory';
import { SessionManager, SessionSummary } from './sessionManager';
import { WorktreeNode, WorktreeTree, worktreeName } from './tree';

export const DEFAULT_ACTIVE_LIMIT = 5;
export const DEFAULT_HISTORY_LIMIT = 5;
export const HISTORY_PAGE_STEP = 10;

const FILTER_STATE_KEY = 'worktreeSidebar.sessionFilter';

export interface SessionFilterState {
	showActive: boolean;
	showHistory: boolean;
	showArchived: boolean;
	agents: Record<SessionAgent, boolean>;
}

export function defaultSessionFilter(): SessionFilterState {
	return {
		showActive: true,
		showHistory: false,
		showArchived: false,
		agents: {
			codex: true,
			agy: true,
			copilot: true,
			freehand: true,
			terminal: true,
		},
	};
}

export function normalizeSessionFilter(value: unknown): SessionFilterState {
	const fallback = defaultSessionFilter();
	if (!value || typeof value !== 'object') {
		return fallback;
	}
	const raw = value as Record<string, unknown>;
	const rawAgents = (raw.agents && typeof raw.agents === 'object' ? raw.agents : {}) as Record<string, unknown>;
	return {
		showActive: typeof raw.showActive === 'boolean' ? raw.showActive : fallback.showActive,
		showHistory: typeof raw.showHistory === 'boolean' ? raw.showHistory : fallback.showHistory,
		showArchived: typeof raw.showArchived === 'boolean' ? raw.showArchived : fallback.showArchived,
		agents: {
			codex: typeof rawAgents.codex === 'boolean' ? rawAgents.codex : true,
			agy: typeof rawAgents.agy === 'boolean' ? rawAgents.agy : true,
			copilot: typeof rawAgents.copilot === 'boolean' ? rawAgents.copilot : true,
			freehand: typeof rawAgents.freehand === 'boolean' ? rawAgents.freehand : true,
			terminal: typeof rawAgents.terminal === 'boolean' ? rawAgents.terminal : true,
		},
	};
}

export function filterSessionSummaries(items: readonly SessionSummary[], filter: SessionFilterState): SessionSummary[] {
	return items.filter(item => {
		if (item.state === 'active' && !filter.showActive) return false;
		if (item.state === 'history') {
			if (item.archived && !filter.showArchived) return false;
			if (!item.archived && !filter.showHistory) return false;
		}
		return Boolean(filter.agents[item.agent]);
	});
}

export function foldActiveItems<T>(items: readonly T[], expanded: boolean, limit = DEFAULT_ACTIVE_LIMIT): { visible: T[]; hiddenCount: number } {
	if (expanded || items.length <= limit) {
		return { visible: [...items], hiddenCount: 0 };
	}
	return { visible: items.slice(0, limit), hiddenCount: items.length - limit };
}

export type SessionNode = {
	kind: 'session';
	parent: WorktreeNode;
	summary: SessionSummary;
};

export type ExpandActiveNode = {
	kind: 'expandActive';
	parent: WorktreeNode;
	hiddenCount: number;
};

export type HistoryGroupNode = {
	kind: 'historyGroup';
	parent: WorktreeNode;
};

export type ArchivedGroupNode = {
	kind: 'archivedGroup';
	parent: WorktreeNode;
};

export type HistoryMoreNode = {
	kind: 'historyMore';
	parent: WorktreeNode;
	remaining: number;
	hasRemoteMore: boolean;
	archived?: boolean;
};

export type HistoryRetryNode = {
	kind: 'historyRetry';
	parent: WorktreeNode;
	agent: ChatAgent;
	error: string;
	archived?: boolean;
};

export type HistoryEmptyNode = {
	kind: 'historyEmpty';
	parent: WorktreeNode;
	archived?: boolean;
};

export type SessionTreeItem =
	| WorktreeNode
	| SessionNode
	| ExpandActiveNode
	| HistoryGroupNode
	| ArchivedGroupNode
	| HistoryMoreNode
	| HistoryRetryNode
	| HistoryEmptyNode;

export class SessionTree implements vscode.TreeDataProvider<SessionTreeItem> {
	readonly changed = new vscode.EventEmitter<SessionTreeItem | undefined>();
	readonly onDidChangeTreeData = this.changed.event;
	private readonly ids = new WeakMap<object, string>();
	private readonly expandedActive = new Set<string>();
	private readonly historyLimits = new Map<string, number>();
	private readonly archivedLimits = new Map<string, number>();
	private sequence = 0;
	private filterState: SessionFilterState;

	constructor(
		private readonly tree: WorktreeTree,
		private readonly manager: SessionManager,
		private readonly workspaceState?: vscode.Memento,
	) {
		this.filterState = normalizeSessionFilter(workspaceState?.get(FILTER_STATE_KEY));
	}

	get filter(): SessionFilterState {
		return this.filterState;
	}

	private enabledChatAgents(): ChatAgent[] {
		return CHAT_AGENTS.filter(agent => this.filterState.agents[agent]);
	}

	private activeForWorktree(node: WorktreeNode): SessionSummary[] {
		if (!this.filterState.showActive) {
			return [];
		}
		return this.manager.activeSessions(node.location).filter(item => this.filterState.agents[item.agent]);
	}

	private canShowHistory(): boolean {
		return this.filterState.showHistory && this.enabledChatAgents().length > 0;
	}

	private canShowArchived(): boolean {
		return this.filterState.showArchived && this.enabledChatAgents().length > 0;
	}

	expandWorktreeActive(cwd: string): void {
		this.expandedActive.add(cwd);
		this.changed.fire(undefined);
	}

	async toggleArchived(): Promise<void> {
		this.filterState = {
			...this.filterState,
			showArchived: !this.filterState.showArchived,
		};
		if (this.workspaceState) {
			await this.workspaceState.update(FILTER_STATE_KEY, this.filterState);
		}
		this.changed.fire(undefined);
	}

	async loadMoreHistory(node: WorktreeNode, archived = false): Promise<void> {
		const limits = archived ? this.archivedLimits : this.historyLimits;
		const current = limits.get(node.location) ?? DEFAULT_HISTORY_LIMIT;
		const nextLimit = current + HISTORY_PAGE_STEP;
		limits.set(node.location, nextLimit);
		const agents = this.enabledChatAgents();
		const batch = await this.manager.listHistory(node.location, { agents, archived });
		if (batch.items.length < nextLimit && batch.hasMore && agents.includes('codex')) {
			await this.manager.listHistory(node.location, { agents: ['codex'], loadMoreCodex: true, archived });
		}
		this.changed.fire(undefined);
	}

	retryHistoryAgent(cwd: string, agent: ChatAgent): void {
		this.manager.invalidateHistory(cwd, agent);
		this.changed.fire(undefined);
	}

	refreshAll(): void {
		this.manager.invalidateHistory();
		this.changed.fire(undefined);
	}

	async pickFilter(): Promise<void> {
		type FilterOption = vscode.QuickPickItem & {
			target?: 'showActive' | 'showHistory' | 'showArchived' | SessionAgent;
		};
		const items: FilterOption[] = [
			{ label: 'Active', description: 'Open GUI sessions and managed terminals', picked: this.filterState.showActive, target: 'showActive' },
			{ label: 'History', description: 'Past sessions from Codex, Antigravity, and Copilot', picked: this.filterState.showHistory, target: 'showHistory' },
			{ label: 'Archived', description: 'Archived sessions from Codex, Antigravity, and Copilot', picked: this.filterState.showArchived, target: 'showArchived' },
			{ label: 'Agents', kind: vscode.QuickPickItemKind.Separator },
			{ label: 'Codex', picked: this.filterState.agents.codex, target: 'codex' },
			{ label: 'Antigravity', picked: this.filterState.agents.agy, target: 'agy' },
			{ label: 'Copilot', picked: this.filterState.agents.copilot, target: 'copilot' },
			{ label: 'Freehand', description: 'Active sessions only', picked: this.filterState.agents.freehand, target: 'freehand' },
			{ label: 'Terminal / TUI', description: 'Active sessions only', picked: this.filterState.agents.terminal, target: 'terminal' },
		];

		const selected = await vscode.window.showQuickPick(items, {
			title: 'Filter Sessions',
			canPickMany: true,
			placeHolder: 'Choose which sessions and agents to display',
		});
		if (!selected) {
			return;
		}
		const chosen = new Set(selected.map(item => item.target).filter((t): t is NonNullable<FilterOption['target']> => Boolean(t)));
		this.filterState = {
			showActive: chosen.has('showActive'),
			showHistory: chosen.has('showHistory'),
			showArchived: chosen.has('showArchived'),
			agents: {
				codex: chosen.has('codex'),
				agy: chosen.has('agy'),
				copilot: chosen.has('copilot'),
				freehand: chosen.has('freehand'),
				terminal: chosen.has('terminal'),
			},
		};
		if (this.workspaceState) {
			await this.workspaceState.update(FILTER_STATE_KEY, this.filterState);
		}
		this.changed.fire(undefined);
	}

	filterBadge(): string | undefined {
		const parts: string[] = [];
		const sections: string[] = [];
		if (this.filterState.showActive) sections.push('Active');
		if (this.filterState.showHistory) sections.push('History');
		if (this.filterState.showArchived) sections.push('Archived');
		if (sections.length === 0) {
			parts.push('None');
		} else if (sections.length > 1 || !this.filterState.showActive) {
			parts.push(sections.join(' + '));
		}
		const allAgents: SessionAgent[] = ['codex', 'agy', 'copilot', 'freehand', 'terminal'];
		const enabled = allAgents.filter(agent => this.filterState.agents[agent]);
		if (enabled.length < allAgents.length) {
			parts.push(enabled.length ? enabled.map(agentDisplayName).join(', ') : 'No agents');
		}
		return parts.length ? parts.join(' · ') : undefined;
	}

	async getChildren(node?: SessionTreeItem): Promise<SessionTreeItem[]> {
		if (!node) {
			const allWorktrees = this.tree.repositories.flatMap(repo => repo.worktrees);
			const showHistory = this.canShowHistory();
			const showArchived = this.canShowArchived();
			return allWorktrees.filter(worktree => {
				if (this.activeForWorktree(worktree).length > 0) return true;
				return (showHistory || showArchived) && worktree.available;
			});
		}

		if (node.kind === 'worktree') {
			const active = this.activeForWorktree(node);
			const { visible, hiddenCount } = foldActiveItems(active, this.expandedActive.has(node.location));
			const children: SessionTreeItem[] = visible.map(summary => ({ kind: 'session', parent: node, summary }));
			if (hiddenCount > 0) {
				children.push({ kind: 'expandActive', parent: node, hiddenCount });
			}
			if (this.canShowHistory() && node.available) {
				children.push({ kind: 'historyGroup', parent: node });
			}
			if (this.canShowArchived() && node.available) {
				children.push({ kind: 'archivedGroup', parent: node });
			}
			return children;
		}

		if (node.kind === 'historyGroup' || node.kind === 'archivedGroup') {
			const archived = node.kind === 'archivedGroup';
			const agents = this.enabledChatAgents();
			const limits = archived ? this.archivedLimits : this.historyLimits;
			const limit = limits.get(node.parent.location) ?? DEFAULT_HISTORY_LIMIT;
			const batch = await this.manager.listHistory(node.parent.location, { agents, archived });
			const items: SessionTreeItem[] = [];
			const visible = batch.items.slice(0, limit);
			for (const summary of visible) {
				items.push({ kind: 'session', parent: node.parent, summary });
			}
			const remaining = Math.max(0, batch.items.length - visible.length);
			if (remaining > 0 || batch.hasMore) {
				items.push({
					kind: 'historyMore',
					parent: node.parent,
					remaining,
					hasRemoteMore: batch.hasMore,
					archived,
				});
			}
			for (const [agent, err] of Object.entries(batch.errors) as [ChatAgent, string][]) {
				items.push({
					kind: 'historyRetry',
					parent: node.parent,
					agent,
					error: err,
					archived,
				});
			}
			if (!items.length) {
				items.push({ kind: 'historyEmpty', parent: node.parent, archived });
			}
			return items;
		}

		return [];
	}

	private stableId(target: object, prefix: string): string {
		let id = this.ids.get(target);
		if (!id) {
			id = `${prefix}-${++this.sequence}`;
			this.ids.set(target, id);
		}
		return id;
	}

	getTreeItem(node: SessionTreeItem): vscode.TreeItem {
		switch (node.kind) {
			case 'worktree': {
				const activeCount = this.activeForWorktree(node).length;
				const item = new vscode.TreeItem(
					worktreeName(node.entry),
					vscode.TreeItemCollapsibleState.Expanded,
				);
				item.id = 'wt:' + node.location;
				item.contextValue = 'sessionGroup';
				item.iconPath = new vscode.ThemeIcon('git-branch');
				item.description = activeCount > 0 ? String(activeCount) : undefined;
				item.tooltip = node.entry.path;
				return item;
			}
			case 'expandActive': {
				const item = new vscode.TreeItem(`Show ${node.hiddenCount} more…`, vscode.TreeItemCollapsibleState.None);
				item.id = `expand:${node.parent.location}`;
				item.contextValue = 'expandActive';
				item.iconPath = new vscode.ThemeIcon('chevron-down');
				item.command = {
					command: 'worktreeSidebar.expandWorktreeSessions',
					title: 'Show More Sessions',
					arguments: [node.parent.location],
				};
				return item;
			}
			case 'historyGroup': {
				const item = new vscode.TreeItem('History', vscode.TreeItemCollapsibleState.Collapsed);
				item.id = `history:${node.parent.location}`;
				item.contextValue = 'historyGroup';
				item.iconPath = new vscode.ThemeIcon('history');
				return item;
			}
			case 'archivedGroup': {
				const item = new vscode.TreeItem('Archived', vscode.TreeItemCollapsibleState.Collapsed);
				item.id = `archived:${node.parent.location}`;
				item.contextValue = 'archivedGroup';
				item.iconPath = new vscode.ThemeIcon('archive');
				return item;
			}
			case 'historyMore': {
				const label = node.remaining > 0 ? `Load more… (${node.remaining}${node.hasRemoteMore ? '+' : ''})` : 'Load more…';
				const item = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.None);
				item.id = `${node.archived ? 'archivedMore' : 'historyMore'}:${node.parent.location}`;
				item.contextValue = 'historyMore';
				item.iconPath = new vscode.ThemeIcon('ellipsis');
				item.command = {
					command: 'worktreeSidebar.loadMoreHistory',
					title: node.archived ? 'Load More Archived Sessions' : 'Load More History',
					arguments: [node.parent, Boolean(node.archived)],
				};
				return item;
			}
			case 'historyRetry': {
				const item = new vscode.TreeItem(`Retry ${agentDisplayName(node.agent)} history`, vscode.TreeItemCollapsibleState.None);
				item.id = `${node.archived ? 'archivedRetry' : 'historyRetry'}:${node.parent.location}:${node.agent}`;
				item.contextValue = 'historyRetry';
				item.iconPath = new vscode.ThemeIcon('warning');
				item.description = 'Unavailable';
				item.tooltip = node.error;
				item.command = {
					command: 'worktreeSidebar.retryHistoryAgent',
					title: 'Retry History',
					arguments: [node.parent.location, node.agent],
				};
				return item;
			}
			case 'historyEmpty': {
				const item = new vscode.TreeItem(node.archived ? 'No archived sessions' : 'No history sessions', vscode.TreeItemCollapsibleState.None);
				item.id = `${node.archived ? 'archivedEmpty' : 'historyEmpty'}:${node.parent.location}`;
				item.contextValue = 'historyEmpty';
				return item;
			}
			case 'session': {
				const { summary } = node;
				const item = new vscode.TreeItem(summary.title, vscode.TreeItemCollapsibleState.None);
				if (summary.panel) {
					item.id = this.stableId(summary.panel, 'panel');
					item.contextValue = summary.panel.inSidebar ? 'sidebarSession' : 'editorSession';
					item.iconPath = summary.panel.sessionIcon ?? this.manager.iconForAgent(summary.agent);
					const details: string[] = [];
					if (summary.waitingApproval) details.push('Approval');
					else if (summary.working) details.push('⟳ Working');
					if (summary.unread) details.push('●');
					if (summary.location === 'sidebar') details.push('Side Bar');
					item.description = details.join(' · ');
				} else if (summary.terminal) {
					item.id = this.stableId(summary.terminal, 'term');
					item.contextValue = 'terminalSession';
					item.iconPath = new vscode.ThemeIcon('terminal');
				} else {
					item.id = `${summary.archived ? 'arch' : 'hist'}:${summary.id}`;
					item.contextValue = summary.archived ? 'archivedSession' : 'historySession';
					item.iconPath = this.manager.iconForAgent(summary.agent);
					item.description = relativeHistoryTime(summary.updatedAt) || agentDisplayName(summary.agent);
				}

				const tooltipLines = [
					summary.title,
					`Agent: ${agentDisplayName(summary.agent)}${summary.modelLabel ? ` (${summary.modelLabel})` : ''}`,
					`Worktree: ${summary.worktreeLabel}`,
					`Path: ${summary.cwd}`,
				];
				if (summary.state === 'active') {
					const status = summary.waitingApproval
						? 'Waiting for approval'
						: summary.working
							? 'Working'
							: summary.unread
								? 'Unread'
								: 'Idle';
					tooltipLines.push(`Status: ${status}${summary.location === 'sidebar' ? ' · Secondary Side Bar' : ''}`);
				} else {
					if (summary.archived) tooltipLines.push('Status: Archived');
					if (summary.updatedAt !== undefined) {
						tooltipLines.push(`Updated: ${historyTime(summary.updatedAt)}`);
					}
				}
				item.tooltip = tooltipLines.join('\n');
				item.command = {
					command: 'worktreeSidebar.focusSession',
					title: summary.state === 'history' ? 'Resume Session' : 'Focus Session',
					arguments: [node],
				};
				return item;
			}
		}
	}
}
