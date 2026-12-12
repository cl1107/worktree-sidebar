import { watch, FSWatcher } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { WorktreeStatus } from './changes';
import { available, canonical, commonDir, contains, GitError, Repository, Worktree } from './git';

export type RepoNode = { kind: 'repo'; repo: Repository; worktrees: WorktreeNode[] };
export type WorktreeNode = { kind: 'worktree'; parent: RepoNode; entry: Worktree; location: string; available: boolean; uri: vscode.Uri };
export type FileNode = { kind: 'directory' | 'file'; parent: WorktreeNode | FileNode; uri: vscode.Uri };
export type Node = RepoNode | WorktreeNode | FileNode;
export const branchName = (ref: string) => ref.replace(/^refs\/(heads|remotes)\//, '');
export const worktreeName = (entry: Worktree) => entry.branch ? branchName(entry.branch)
	: entry.detached ? `Detached HEAD (${entry.head?.slice(0, 8) ?? '?'})` : path.basename(entry.path);

export class WorktreeTree implements vscode.TreeDataProvider<Node>, vscode.Disposable {
	readonly changed = new vscode.EventEmitter<Node | undefined>();
	readonly onDidChangeTreeData = this.changed.event;
	repositories: RepoNode[] = [];
	private active?: string;
	private requested = 0;
	private completed = 0;
	private loading?: Promise<void>;
	private disposed = false;
	private readonly expanded = new Set<string>();
	private readonly watchers = new Map<string, FSWatcher>();
	private timer?: ReturnType<typeof setTimeout>;
	private statusTimer?: ReturnType<typeof setTimeout>;
	private statusVersion = 0;
	private statusRunning = false;
	private readonly statuses = new Map<string, Omit<WorktreeStatus, 'changes'> & { count: number }>();

	constructor(
		private readonly log: vscode.LogOutputChannel,
		private readonly terminals: (node: WorktreeNode) => number,
		private readonly gitRoots: () => readonly vscode.Uri[],
		private readonly codexEditors: (node: WorktreeNode) => number,
		private readonly agyEditors: (node: WorktreeNode) => number,
		private readonly freehandEditors: (node: WorktreeNode) => number,
		private readonly copilotEditors: (node: WorktreeNode) => number,
	) {}

	refresh(): Promise<void> {
		this.requested++;
		this.loading ??= this.load().finally(() => { this.loading = undefined; });
		return this.loading;
	}

	private async load(): Promise<void> {
		while (!this.disposed && this.completed !== this.requested) {
			this.completed = this.requested;
			const ids = new Set<string>();
			const folders = [...(vscode.workspace.workspaceFolders ?? []).map(folder => folder.uri), ...this.gitRoots()];
			for (const uri of folders) {
				if (uri.scheme !== 'file') {
					continue;
				}
				try {
					ids.add(await commonDir(uri.fsPath));
				} catch (error) {
					if (!(error instanceof GitError && error.message.includes('not a git repository'))) {
						this.log.error(String(error));
					}
				}
			}
			const results: RepoNode[] = [];
			for (const id of ids) {
				try {
					const repo = new Repository(id);
					const node: RepoNode = { kind: 'repo', repo, worktrees: [] };
					for (const entry of await repo.list()) {
						const exists = !entry.bare && await available(entry.path);
						node.worktrees.push({ kind: 'worktree', parent: node, entry,
							location: exists ? await canonical(entry.path) : entry.path,
							available: exists, uri: vscode.Uri.file(entry.path) });
					}
					results.push(node);
				} catch (error) {
					this.log.error(String(error));
				}
			}
			if (this.disposed) {
				return;
			}
			this.repositories = results;
			const visible = new Set(results.flatMap(repo => repo.worktrees.filter(node => node.available).map(node => node.location)));
			for (const location of this.statuses.keys()) {
				if (!visible.has(location)) {
					this.statuses.delete(location);
				}
			}
			this.scheduleStatus();
			for (const dir of this.expanded) {
				if (results.some(repo => repo.worktrees.some(node => node.available && contains(node.entry.path, dir)))) {
					this.watchDirectory(dir);
				} else {
					this.collapsePath(dir);
				}
			}
			await this.updateActive();
		}
	}

	scheduleStatus(): void {
		if (this.disposed) {
			return;
		}
		this.statusVersion++;
		clearTimeout(this.statusTimer);
		this.statusTimer = setTimeout(() => void this.loadStatuses(), 180);
	}

	private async loadStatuses(): Promise<void> {
		if (this.statusRunning || this.disposed) {
			return;
		}
		this.statusRunning = true;
		const version = this.statusVersion;
		try {
			for (const repo of this.repositories) {
				for (const node of repo.worktrees) {
					if (this.disposed || version !== this.statusVersion) {
						return;
					}
					if (!node.available) {
						continue;
					}
					try {
						const status = await repo.repo.status(node.entry);
						if (!this.disposed && version === this.statusVersion) {
							const { changes, ...branch } = status;
							this.statuses.set(node.location, { ...branch, count: changes.length });
							this.changed.fire(node);
						}
					} catch (error) {
						if (!this.disposed && version === this.statusVersion) {
							this.statuses.delete(node.location);
							this.log.warn(String(error));
							this.changed.fire(node);
						}
					}
				}
			}
		} finally {
			this.statusRunning = false;
			if (version !== this.statusVersion) {
				this.scheduleStatus();
			}
		}
	}

	async updateActive(): Promise<void> {
		const uri = vscode.window.activeTextEditor?.document.uri;
		const active = uri?.scheme === 'file' ? await canonical(uri.fsPath).catch(() => uri.fsPath) : undefined;
		if (vscode.window.activeTextEditor?.document.uri === uri && !this.disposed) {
			this.active = active;
			this.changed.fire(undefined);
		}
	}

	getParent(node: Node): Node | undefined {
		return node.kind === 'repo' ? undefined : node.parent;
	}

	getTreeItem(node: Node): vscode.TreeItem {
		switch (node.kind) {
			case 'repo': {
				const main = node.worktrees[0];
				const item = new vscode.TreeItem(path.basename(main?.entry.path ?? node.repo.id), vscode.TreeItemCollapsibleState.Expanded);
				item.id = node.repo.id;
				item.contextValue = 'repo';
				item.iconPath = new vscode.ThemeIcon('repo');
				item.tooltip = main?.entry.path ?? node.repo.id;
				item.accessibilityInformation = { label: path.basename(main?.entry.path ?? node.repo.id) };
				return item;
			}
			case 'worktree': {
				const entry = node.entry;
				const item = new vscode.TreeItem(worktreeName(entry), node.available ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
				item.id = JSON.stringify([node.parent.repo.id, entry.path]);
				item.contextValue = 'worktree' + (node.available ? 'Available' : 'Unavailable') +
					(entry.main ? 'Main' : entry.locked === undefined ? 'LinkedUnlocked' : 'LinkedLocked') +
					(entry.branch ? 'Branch' : '');
				const count = this.terminals(node);
				const codex = this.codexEditors(node);
				const agy = this.agyEditors(node);
				const freehand = this.freehandEditors(node);
				const copilot = this.copilotEditors(node);
				const status = this.statuses.get(node.location);
				const sync = status?.ahead !== undefined && status.behind !== undefined
					? `↑${status.ahead} ↓${status.behind}`
					: status && entry.branch ? (status.upstream ? 'Upstream unavailable' : 'No upstream') : undefined;
				const states = [
					entry.main && (entry.bare ? 'Bare repository' : 'Main checkout'),
					node.available && this.active && this.activeWorktree(this.active) === node && 'Active file',
					entry.locked !== undefined && 'Locked',
					status && (status.count ? `${status.count} changed` : 'Clean'),
					sync,
					!entry.bare && !node.available && 'Path unavailable',
				].filter(Boolean);
				const sessionDetails = [
					count > 0 && `${count} terminal${count === 1 ? '' : 's'}`,
					codex > 0 && `${codex} Codex editor${codex === 1 ? '' : 's'}`,
					agy > 0 && `${agy} Antigravity editor${agy === 1 ? '' : 's'}`,
					copilot > 0 && `${copilot} Copilot chat${copilot === 1 ? '' : 's'}`,
					freehand > 0 && `${freehand} Freehand editor${freehand === 1 ? '' : 's'}`,
				].filter(Boolean);
				const total = count + codex + agy + copilot + freehand;
				const summary = sessionDetails.length > 1 ? [`${total} sessions`] : sessionDetails;
				item.description = [...states, ...summary].join(' · ');
				states.push(...sessionDetails);
				item.accessibilityInformation = { label: [worktreeName(entry), ...states].join(', ') };
				item.tooltip = [entry.path, entry.head, status?.upstream, ...states, entry.locked, entry.prunable].filter(Boolean).join('\n');
				item.iconPath = new vscode.ThemeIcon(entry.locked !== undefined ? 'lock' : 'git-branch');
				return item;
			}
			case 'directory':
			case 'file': {
				const folder = node.kind === 'directory';
				const item = new vscode.TreeItem(node.uri, folder ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
				item.id = node.uri.toString();
				item.iconPath = folder ? vscode.ThemeIcon.Folder : vscode.ThemeIcon.File;
				item.contextValue = node.kind;
				if (!folder) {
					item.command = { command: 'vscode.open', title: 'Open File', arguments: [node.uri] };
				}
				return item;
			}
		}
	}

	activeWorktree(location: string): WorktreeNode | undefined {
		return this.repositories.flatMap(repo => repo.worktrees)
			.filter(node => node.available && contains(node.location, location))
			.sort((a, b) => b.location.length - a.location.length)[0];
	}

	async resolveFileNode(uri: vscode.Uri): Promise<FileNode> {
		await this.loading;
		const location = await canonical(path.dirname(uri.fsPath));
		const worktree = this.activeWorktree(location);
		if (!worktree) {
			throw new Error('This file is outside the worktrees shown in the Worktrees sidebar.');
		}

		const relative = path.relative(worktree.location, path.join(location, path.basename(uri.fsPath)));
		let node: WorktreeNode | FileNode = worktree;
		for (const name of relative.split(path.sep)) {
			const children: Node[] = await this.getChildren(node);
			const child = children.find(item => 'uri' in item && path.basename(item.uri.fsPath) === name);
			if (child?.kind !== 'directory' && child?.kind !== 'file') {
				throw new Error('This file is hidden or unavailable in the Worktree File Tree.');
			}
			node = child;
		}
		if (node.kind !== 'file') {
			throw new Error('This file is hidden or unavailable in the Worktree File Tree.');
		}
		return node;
	}

	async getChildren(node?: Node): Promise<Node[]> {
		if (!node) {
			await this.loading;
			return this.repositories;
		}
		if (node.kind === 'repo') {
			return node.worktrees;
		}
		if (node.kind === 'file' || (node.kind === 'worktree' && !node.available)) {
			return [];
		}
		try {
			const hidden = vscode.workspace.getConfiguration('worktreeSidebar').get<string[]>('hiddenNames') ?? [];
			const entries = await vscode.workspace.fs.readDirectory(node.uri);
			const directory = (type: vscode.FileType) => type === vscode.FileType.Directory;
			return entries.filter(([name]) => !hidden.includes(name))
				.sort(([a, aType], [b, bType]) => Number(directory(bType)) - Number(directory(aType)) || a.localeCompare(b))
				.map(([name, type]) => ({ kind: directory(type) ? 'directory' : 'file', parent: node, uri: vscode.Uri.joinPath(node.uri, name) }));
		} catch (error) {
			this.log.error(`Reading ${node.uri.fsPath}: ${String(error)}`);
			throw error;
		}
	}

	expand(node: Node): void {
		if (node.kind === 'worktree' || node.kind === 'directory') {
			this.expanded.add(node.uri.fsPath);
			this.watchDirectory(node.uri.fsPath);
		}
	}

	collapse(node: Node): void {
		if (node.kind === 'worktree' || node.kind === 'directory') {
			for (const dir of this.expanded) {
				if (contains(node.uri.fsPath, dir)) {
					this.collapsePath(dir);
				}
			}
		} else if (node.kind === 'repo') {
			for (const child of node.worktrees) {
				this.collapse(child);
			}
		}
	}

	private collapsePath(dir: string): void {
		this.expanded.delete(dir);
		this.watchers.get(dir)?.close();
		this.watchers.delete(dir);
	}

	private watchDirectory(dir: string): void {
		if (this.watchers.has(dir)) {
			return;
		}
		try {
			const watcher = watch(dir, () => {
				clearTimeout(this.timer);
				this.timer = setTimeout(() => {
					this.changed.fire(undefined);
					this.scheduleStatus();
				}, 120);
			});
			this.watchers.set(dir, watcher);
			watcher.on('error', error => {
				this.log.warn(`Watch ${dir}: ${String(error)}`);
				watcher.close();
				this.watchers.delete(dir);
			});
		} catch (error) {
			this.log.warn(`Watch ${dir}: ${String(error)}`);
		}
	}

	dispose(): void {
		this.disposed = true;
		clearTimeout(this.timer);
		clearTimeout(this.statusTimer);
		for (const dir of this.expanded) {
			this.collapsePath(dir);
		}
		this.changed.dispose();
	}
}
