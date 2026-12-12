import * as vscode from 'vscode';
import { AgentDock, AgentPanel } from './agentPanel';
import { Terminals } from './terminals';
import { WorktreeNode, WorktreeTree, worktreeName } from './tree';

export type SessionNode = {
	kind: 'session';
	parent: WorktreeNode;
	target: AgentPanel | vscode.Terminal;
};
type Item = WorktreeNode | SessionNode;

export class SessionTree implements vscode.TreeDataProvider<Item> {
	readonly changed = new vscode.EventEmitter<void>();
	readonly onDidChangeTreeData = this.changed.event;
	private readonly ids = new WeakMap<SessionNode['target'], string>();
	private sequence = 0;

	constructor(
		private readonly tree: WorktreeTree,
		private readonly dock: AgentDock,
		private readonly terminals: Terminals,
	) {}

	private targets(node: WorktreeNode) {
		return [...this.dock.sessions(node.location), ...this.terminals.openTerminals(node)];
	}

	getChildren(node?: Item): Item[] {
		if (!node) {
			return this.tree.repositories.flatMap(repo => repo.worktrees).filter(worktree => this.targets(worktree).length > 0);
		}
		if (node.kind === 'session') return [];
		return this.targets(node).map(target => ({ kind: 'session', parent: node, target }));
	}

	getTreeItem(node: Item): vscode.TreeItem {
		if (node.kind === 'worktree') {
			const item = new vscode.TreeItem(worktreeName(node.entry), vscode.TreeItemCollapsibleState.Expanded);
			item.id = node.location;
			item.contextValue = 'sessionGroup';
			item.iconPath = new vscode.ThemeIcon('git-branch');
			item.description = String(this.targets(node).length);
			item.tooltip = node.entry.path;
			return item;
		}

		const target = node.target;
		const panel = target instanceof AgentPanel ? target : undefined;
		const title = target instanceof AgentPanel ? target.title : target.name;
		const item = new vscode.TreeItem(panel?.chatName || title);
		if (!this.ids.has(target)) this.ids.set(target, 'session-' + ++this.sequence);
		item.id = this.ids.get(target);
		item.contextValue = 'terminalSession';
		item.iconPath = new vscode.ThemeIcon('terminal');
		if (panel) {
			item.contextValue = panel.inSidebar ? 'sidebarSession' : 'editorSession';
			item.iconPath = panel.sessionIcon ?? new vscode.ThemeIcon('copilot');
			const details = [];
			if (panel.working) details.push('Working');
			if (panel.unread) details.push('Unread');
			if (panel.inSidebar) details.push('Side Bar');
			item.description = details.join(' · ');
		}
		item.tooltip = [panel?.chatName, title, node.parent.entry.path].filter(Boolean).join('\n');
		item.command = { command: 'worktreeSidebar.focusSession', title: 'Focus Session', arguments: [node] };
		return item;
	}
}
