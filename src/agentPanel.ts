import { HistoryPage } from './sessionHistory';
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { realpath } from 'node:fs/promises';
import * as vscode from 'vscode';
import { ChatIdentity, readChatIdentity } from './chatDrafts';
import { contains } from './git';

const viewId = 'worktreeSidebar.agentView';
const dockedSessionKey = 'worktreeSidebar.dockedSession';
const hasDockedContextKey = 'worktreeSidebar.hasDockedAgent';

export type Surface = vscode.WebviewPanel | vscode.WebviewView;
type Options = vscode.WebviewPanelOptions & vscode.WebviewOptions;

export type DockedAgentId = 'codex' | 'agy' | 'freehand' | 'copilot';
export type HistoryAgentId = 'codex' | 'agy' | 'copilot';

export type DockedSessionState =
	| { agent: 'codex' | 'agy'; chat: ChatIdentity }
	| { agent: 'freehand'; state: { cwd: string; hash?: string } }
	| { agent: 'copilot'; chat: ChatIdentity };

export type SidebarWorktreeOption = {
	cwd: string;
	label: string;
	description?: string;
	selected?: boolean;
};

export type SidebarLauncher = {
	restore(view: vscode.WebviewView, state: DockedSessionState): Promise<boolean>;
	worktrees(activeFile?: string): SidebarWorktreeOption[];
	agents(): { id: DockedAgentId; label: string }[];
	historyAgents(): { id: HistoryAgentId; label: string }[];
	openNew(agent: DockedAgentId, cwd: string): Promise<void>;
	listHistory(agent: HistoryAgentId, cwd: string, search: string, cursor: string | undefined, signal: AbortSignal): Promise<HistoryPage>;
	resumeHistory(agent: HistoryAgentId, cwd: string, sessionId: string): Promise<void>;
};

export function readDockedSessionState(value: unknown): DockedSessionState | undefined {
	if (typeof value !== 'object' || value === null || !('agent' in value)) return undefined;
	const raw = value as Record<string, unknown>;
	if (raw.agent === 'codex' || raw.agent === 'agy' || raw.agent === 'copilot') {
		const chat = readChatIdentity(raw);
		return chat ? { agent: raw.agent, chat } : undefined;
	}
	if (raw.agent === 'freehand' && typeof raw.state === 'object' && raw.state !== null) {
		const state = raw.state as Record<string, unknown>;
		if (typeof state.cwd !== 'string' || !state.cwd.trim()) return undefined;
		const hash = typeof state.hash === 'string' && /^#[A-Za-z0-9_.-]*$/.test(state.hash) ? state.hash : undefined;
		return { agent: 'freehand', state: { cwd: state.cwd, hash } };
	}
	return undefined;
}

export class AgentPanel {
	private surface: Surface;
	private listeners: vscode.Disposable[] = [];
	private closed = false;
	private receive?: (value: unknown) => void;
	private changed?: () => void;
	private disposed?: () => void;
	private icon?: vscode.WebviewPanel['iconPath'];
	private ready = false;
	render?: () => string;
	serialize?: () => DockedSessionState | undefined;
	private pendingReferences: string[] = [];
	onFile?: (file: string) => void;
	lastFocus = performance.now();
	chatName?: string;
	working = false;
	unread = false;

	updateSession(name: string | undefined, working: boolean) {
		if (this.closed || (this.chatName === name && this.working === working)) return;
		if (this.working && !working && !this.visible) this.unread = true;
		this.chatName = name;
		this.working = working;
		this.dock?.sessionChanged.fire();
	}

	stateChanged() {
		if (!this.closed && this.inSidebar) {
			this.dock?.persist(this);
		}
	}

	get sessionIcon() { return this.icon; }

	constructor(
		readonly cwd: string, readonly type: string, readonly title: string,
		private readonly options: Options, restored?: Surface,
		private readonly dock?: AgentDock,
	) {
		this.surface = restored ?? this.editor();
		if (restored && !('onDidChangeViewState' in restored)) {
			restored.title = this.title;
			restored.webview.options = this.options;
		}
		this.bind();
		dock?.track(this, !!restored);
	}

	private editor() {
		const panel = vscode.window.createWebviewPanel(this.type, this.title, vscode.ViewColumn.Active, this.options);
		if (this.icon) panel.iconPath = this.icon;
		return panel;
	}

	get webview() { return this.surface.webview; }
	get visible() { return this.surface.visible; }
	get active() { return 'active' in this.surface ? this.surface.active : this.visible; }
	get inSidebar() { return !('onDidChangeViewState' in this.surface); }
	get label() { return this.surface.title ?? this.title; }
	get viewColumn() { return 'viewColumn' in this.surface ? this.surface.viewColumn : undefined; }
	set iconPath(icon: vscode.WebviewPanel['iconPath']) {
		this.icon = icon;
		if ('iconPath' in this.surface) this.surface.iconPath = icon;
	}

	onDidDispose(handler: () => void) { this.disposed = handler; }
	onDidChangeViewState(handler: () => void) { this.changed = handler; }
	onMessage(handler: (value: unknown) => void) { this.receive = handler; }

	private bind() {
		const surface = this.surface;
		const change = () => {
			if (this.active) this.lastFocus = performance.now();
			if (this.active && this.unread) {
				this.unread = false;
				this.dock?.sessionChanged.fire();
			}
			this.changed?.();
		};
		this.listeners = [
			surface.onDidDispose(() => this.close()),
			'onDidChangeViewState' in surface ? surface.onDidChangeViewState(change) : surface.onDidChangeVisibility(change),
			surface.webview.onDidReceiveMessage((value: unknown) => {
				if (value && typeof value === 'object' && 'type' in value && value.type === 'ready') {
					this.ready = true;
					this.receive?.(value);
					for (const text of this.pendingReferences.splice(0)) this.addReference(text);
					return;
				}
				this.receive?.(value);
			}),
		];
	}

	addReference(text: string) {
		this.reveal();
		if (!this.ready) this.pendingReferences.push(text);
		else void this.webview.postMessage({ type: 'addReference', text });
	}

	move(view?: vscode.WebviewView, keepEmptyRender = true) {
		if (this.closed || view === this.surface) return;
		const previous = this.surface;
		const next = view ?? this.editor();
		if (view) {
			this.dock?.detachLauncher();
		}
		next.title = this.title;
		next.webview.options = previous.webview.options;
		this.unbind();
		this.surface = next;
		this.ready = false;
		this.bind();
		next.webview.html = this.render?.() ?? previous.webview.html;
		if ('onDidChangeViewState' in previous) {
			previous.dispose();
		} else if (keepEmptyRender) {
			this.dock?.clearDocked(true);
		}
		if (view) {
			this.dock?.persist(this);
			this.dock?.syncContext();
		}
		this.reveal();
		this.dock?.sessionChanged.fire();
		this.changed?.();
	}

	reveal() {
		this.lastFocus = performance.now();
		if ('onDidChangeViewState' in this.surface) this.surface.reveal();
		else this.surface.show(false);
	}

	private unbind() {
		for (const listener of this.listeners.splice(0)) listener.dispose();
	}

	private close() {
		if (this.closed) return;
		this.closed = true;
		this.unbind();
		this.dock?.remove(this);
		this.disposed?.();
	}

	dispose(userInitiated = false) {
		const wasInSidebar = this.inSidebar;
		this.close();
		if ('onDidChangeViewState' in this.surface) {
			this.surface.dispose();
		} else if (wasInSidebar && userInitiated) {
			this.dock?.clearDocked(true);
		}
	}
}

export class AgentDock implements vscode.WebviewViewProvider {
	readonly sessionChanged = new vscode.EventEmitter<void>();

	sessions(cwd: string) {
		return [...this.panels].filter(panel => panel.cwd === cwd);
	}

	private view?: vscode.WebviewView;
	private readonly resolved = new vscode.EventEmitter<void>();
	private readonly panels = new Set<AgentPanel>();
	private opening?: Promise<void>;
	private lastEditor = vscode.window.activeTextEditor;
	private launcher?: SidebarLauncher;
	private launcherListener?: vscode.Disposable;
	private history?: {
		agent: HistoryAgentId; cwd: string; request: number; search: string; cursor?: string;
		controller: AbortController; sessions: Set<string>; loading: boolean; opening: boolean;
	};
	private targetOverride?: 'sidebar' | 'editor';
	private restoring = false;

	constructor(private readonly context: vscode.ExtensionContext) {
		context.subscriptions.push(
			this.resolved, this.sessionChanged,
			vscode.window.registerWebviewViewProvider(viewId, this, { webviewOptions: { retainContextWhenHidden: true } }),
			vscode.window.onDidChangeActiveTextEditor(editor => {
				if (editor) {
					this.lastEditor = editor;
					this.refreshLauncher();
				}
			}),
			this.sessionChanged.event(() => {
				this.syncContext();
				this.refreshLauncher();
			}),
		);
		this.syncContext();
	}

	setLauncher(launcher: SidebarLauncher) {
		this.launcher = launcher;
		if (this.view && !this.current) {
			void this.restoreOrRenderEmpty();
		}
	}

	resolveWebviewView(view: vscode.WebviewView) {
		this.view = view;
		view.webview.options = { enableScripts: true };
		this.resolved.fire();
		view.onDidDispose(() => {
			this.detachLauncher();
			if (this.view === view) {
				this.view = undefined;
			}
		});
		void this.restoreOrRenderEmpty();
	}

	private cancelHistory() {
		this.history?.controller.abort();
		this.history = undefined;
	}

	detachLauncher() {
		this.cancelHistory();
		this.launcherListener?.dispose();
		this.launcherListener = undefined;
	}

	syncContext() {
		void vscode.commands.executeCommand('setContext', hasDockedContextKey, Boolean(this.current));
	}

	persist(panel?: AgentPanel) {
		const target = panel ?? this.current;
		if (!target || !target.inSidebar) return;
		const state = target.serialize?.();
		if (state) {
			void this.context.workspaceState.update(dockedSessionKey, state);
		}
	}

	clearDocked(renderEmpty: boolean) {
		void this.context.workspaceState.update(dockedSessionKey, undefined);
		this.syncContext();
		if (renderEmpty) {
			this.clear();
		}
	}

	private async restoreOrRenderEmpty() {
		if (!this.view || this.current || this.restoring) return;
		const saved = readDockedSessionState(this.context.workspaceState.get(dockedSessionKey));
		if (saved && this.launcher) {
			this.restoring = true;
			const view = this.view;
			this.detachLauncher();
			view.title = 'Agent';
			view.webview.html = restoringHtml();
			try {
				const ok = await this.launcher.restore(view, saved);
				if (!ok && !this.current && this.view === view) {
					await this.context.workspaceState.update(dockedSessionKey, undefined);
					this.clear();
				}
			} catch {
				await this.context.workspaceState.update(dockedSessionKey, undefined);
				if (!this.current && this.view === view) {
					this.clear();
				}
			} finally {
				this.restoring = false;
				this.syncContext();
			}
			return;
		}
		this.clear();
	}

	clear() {
		if (!this.view || this.current) return;
		this.detachLauncher();
		this.view.title = 'Agent';
		this.view.webview.options = { enableScripts: true };
		this.launcherListener = this.view.webview.onDidReceiveMessage(value => {
			void this.handleLauncherMessage(value).catch(error => {
				void vscode.window.showErrorMessage(String(error));
			});
		});
		this.view.webview.html = launcherHtml();
		this.syncContext();
		this.refreshLauncher();
	}

	private async handleLauncherMessage(value: unknown) {
		if (!value || typeof value !== 'object' || !('type' in value)) return;
		const message = value as Record<string, unknown>;
		if (message.type === 'ready') {
			this.cancelHistory();
			this.refreshLauncher();
			return;
		}
		if (message.type === 'newSession' && typeof message.agent === 'string' && typeof message.cwd === 'string') {
			if (message.agent === 'codex' || message.agent === 'agy' || message.agent === 'freehand' || message.agent === 'copilot') {
				await this.launcher?.openNew(message.agent, message.cwd);
			}
			return;
		}
		if (message.type === 'cancelHistory') {
			this.cancelHistory();
			return;
		}
		if (message.type === 'listHistory' && typeof message.request === 'number' && typeof message.cwd === 'string'
			&& typeof message.search === 'string' && (message.agent === 'codex' || message.agent === 'agy' || message.agent === 'copilot')) {
			if (this.history?.opening || this.history?.request === message.request) return;
			this.cancelHistory();
			this.history = {
				agent: message.agent, cwd: message.cwd, request: message.request, search: message.search,
				controller: new AbortController(), sessions: new Set(), loading: false, opening: false,
			};
			await this.loadHistory();
			return;
		}
		const history = this.history;
		if (history && message.request === history.request && !history.loading && !history.opening) {
			if (message.type === 'moreHistory' && history.cursor) {
				await this.loadHistory();
				return;
			}
			if (message.type === 'resumeHistory' && typeof message.sessionId === 'string' && history.sessions.has(message.sessionId)) {
				history.opening = true;
				try {
					await this.launcher?.resumeHistory(history.agent, history.cwd, message.sessionId);
					if (this.history === history) throw new Error('The session did not open in the sidebar.');
				} catch (error) {
					history.opening = false;
					this.historyError(history.request, error);
				}
				return;
			}
		}
		if (message.type === 'dockPanel' && typeof message.index === 'number') {
			const editors = this.editorPanels();
			const panel = editors[message.index];
			if (panel) {
				await this.show(panel);
			}
		}
	}

	private async loadHistory() {
		const history = this.history;
		if (!history || !this.launcher) return;
		const { agent, cwd, request, search, cursor, controller } = history;
		history.loading = true;
		try {
			const page = await this.launcher.listHistory(agent, cwd, search, cursor, controller.signal);
			if (this.history !== history) return;
			history.cursor = page.nextCursor;
			for (const item of page.items) history.sessions.add(item.sessionId);
			void this.view?.webview.postMessage({ type: 'historyPage', request, items: page.items, more: !!page.nextCursor });
		} catch (error) {
			if (this.history === history) this.historyError(request, error);
		} finally {
			history.loading = false;
		}
	}

	private historyError(request: number, error: unknown) {
		void this.view?.webview.postMessage({ type: 'historyError', request, error: String(error) });
	}

	private editorPanels(): AgentPanel[] {
		return [...this.panels]
			.filter(panel => !panel.inSidebar)
			.sort((a, b) => b.lastFocus - a.lastFocus);
	}

	refreshLauncher() {
		if (!this.view || this.current || !this.launcher) return;
		const activeFile = (vscode.window.activeTextEditor ?? this.lastEditor)?.document.uri.scheme === 'file'
			? (vscode.window.activeTextEditor ?? this.lastEditor)?.document.uri.fsPath
			: undefined;
		void this.view.webview.postMessage({
			type: 'launcherState',
			worktrees: this.launcher.worktrees(activeFile),
			agents: this.launcher.agents(),
			historyAgents: this.launcher.historyAgents(),
			openPanels: this.editorPanels().map(panel => ({ title: panel.title, cwd: panel.cwd })),
		});
	}

	track(panel: AgentPanel, restored: boolean) {
		this.panels.add(panel);
		if (panel.inSidebar) {
			this.detachLauncher();
			this.syncContext();
			this.persist(panel);
			return;
		}
		const wantsSidebar = this.targetOverride
			? this.targetOverride === 'sidebar'
			: vscode.workspace.getConfiguration('worktreeSidebar').get('guiLocation') === 'sidebar';
		if (!restored && wantsSidebar) {
			this.opening = this.show(panel).catch(error => {
				void vscode.window.showErrorMessage(String(error));
			});
		}
	}

	async open(create: () => void, target?: 'sidebar' | 'editor') {
		const previous = this.targetOverride;
		this.targetOverride = target;
		try {
			create();
		} finally {
			this.targetOverride = previous;
		}
		await this.opening;
	}

	remove(panel: AgentPanel) {
		this.panels.delete(panel);
		this.syncContext();
		this.refreshLauncher();
	}

	get current() { return [...this.panels].find(panel => panel.inSidebar); }

	closeCurrent() {
		this.current?.dispose(true);
	}

	async showFromContext(resource?: unknown, context?: unknown) {
		const target = this.resolveContext(resource, context);
		return this.show(target.panel, target.candidates);
	}

	private resolveContext(resource?: unknown, context?: unknown): { panel?: AgentPanel; candidates?: AgentPanel[] } {
		const editors = [...this.panels].filter(item => !item.inSidebar);
		const editorIndex = readEditorIndex(context);
		if (editorIndex === undefined) return {};
		const resourceName = resource instanceof vscode.Uri && resource.scheme === 'webview-panel'
			? path.posix.basename(resource.path) : undefined;
		const matchingTypes = resourceName
			? new Set(editors.map(item => item.type).filter(type => resourceName.startsWith(`webview-${type}-`)))
			: undefined;
		const matches: AgentPanel[] = [];
		const seen = new Set<AgentPanel>();
		for (const group of vscode.window.tabGroups.all) {
			const tab = group.tabs[editorIndex];
			if (!tab || !(tab.input instanceof vscode.TabInputWebview)) continue;
			const tabViewType = tab.input.viewType;
			for (const panel of editors) {
				if (seen.has(panel)) continue;
				if (matchingTypes?.size && !matchingTypes.has(panel.type)) continue;
				if (tabViewType !== panel.type && tabViewType !== `mainThreadWebview-${panel.type}`) continue;
				if (panel.label !== tab.label) continue;
				if (panel.viewColumn !== undefined && panel.viewColumn !== group.viewColumn) continue;
				seen.add(panel);
				matches.push(panel);
			}
		}
		if (matches.length === 1) return { panel: matches[0] };
		if (matches.length > 1) return { candidates: matches };
		return {};
	}

	async show(panel?: AgentPanel, candidates?: AgentPanel[]) {
		const editors = candidates ?? [...this.panels].filter(item => !item.inSidebar);
		if (!candidates) {
			panel ??= editors.find(item => item.active);
		}
		if (!panel) {
			if (!editors.length) {
				void vscode.window.showInformationMessage('No open Agent editors to move to the Secondary Side Bar.');
				return;
			}
			const choice = await vscode.window.showQuickPick(editors.map(item => ({ label: item.title, description: item.cwd, item })),
				{ title: 'Move Agent to Secondary Side Bar' });
			panel = choice?.item;
		}
		if (!panel) return;
		if (panel.inSidebar) {
			panel.reveal();
			return;
		}
		await vscode.commands.executeCommand(viewId + '.focus');
		if (!this.view) {
			await new Promise<void>((resolve, reject) => {
				const listener = this.resolved.event(() => {
					listener.dispose();
					clearTimeout(timer);
					resolve();
				});
				const timer = setTimeout(() => {
					listener.dispose();
					reject(new Error('The Agent view did not open.'));
				}, 5000);
			});
		}
		if (!this.view) return;
		if (!this.panels.has(panel) || panel.inSidebar) return;
		this.current?.move(undefined, false);
		panel.move(this.view);
	}

	async reference(selection: boolean, worktreeForFile: (file: string) => string | undefined) {
		const editor = vscode.window.activeTextEditor ?? this.lastEditor;
		if (!editor || editor.document.isClosed || editor.document.uri.scheme !== 'file') {
			throw new Error('Open a local file first.');
		}
		const { document } = editor;
		const ranges = editor.selections.filter(range => !range.isEmpty);
		if (selection && !ranges.length) throw new Error('Select code in the editor first.');
		const snippets = ranges.map(range => ({
			start: range.start.line + 1, end: range.end.line + (range.end.character ? 1 : 0), text: document.getText(range),
		}));
		const file = await realpath(document.uri.fsPath);
		const cwd = worktreeForFile(file);
		if (!cwd || !contains(cwd, file)) throw new Error('Open a file in a Worktrees checkout.');
		const candidates = [...this.panels].filter(panel => panel.cwd === cwd)
			.sort((a, b) => b.lastFocus - a.lastFocus);
		if (!candidates.length) throw new Error('Open an Agent GUI in this worktree first.');
		const target = candidates.length === 1 ? candidates[0] : (await vscode.window.showQuickPick(
			candidates.map(panel => ({ label: panel.title, panel })), { title: 'Add Reference to Agent' }))?.panel;
		if (!target || !this.panels.has(target)) return;
		if (!selection && target.onFile) {
			target.reveal();
			target.onFile(file);
			return;
		}
		const name = path.relative(cwd, file).split(path.sep).join('/');
		const text = selection ? snippets.map(({ start, end, text }) => {
			let length = 3;
			for (const match of text.matchAll(/`+/g)) length = Math.max(length, match[0].length + 1);
			const fence = '`'.repeat(length);
			return `@${name}#L${start}-L${end}\n${fence}${document.languageId}\n${text}\n${fence}`;
		}).join('\n') : '@' + JSON.stringify(name);
		target.addReference(text);
	}
}

function readEditorIndex(value: unknown): number | undefined {
	if (!value || typeof value !== 'object' || !('editorIndex' in value)) return undefined;
	const index = value.editorIndex;
	return typeof index === 'number' && Number.isInteger(index) && index >= 0 ? index : undefined;
}

function restoringHtml(): string {
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<style>
html, body { margin: 0; padding: 0; width: 100%; height: 100%; background: var(--vscode-sideBar-background, var(--vscode-editor-background)); color: var(--vscode-descriptionForeground); font-family: var(--vscode-font-family, sans-serif); font-size: var(--vscode-font-size, 13px); display: flex; align-items: center; justify-content: center; }
</style>
</head>
<body>Restoring agent session…</body>
</html>`;
}

function launcherHtml(): string {
	const nonce = randomUUID();
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'">
<style nonce="${nonce}">
* { box-sizing: border-box; }
html, body {
	margin: 0;
	padding: 0;
	width: 100%;
	min-height: 100%;
	background: var(--vscode-sideBar-background, var(--vscode-editor-background));
	color: var(--vscode-foreground);
	font-family: var(--vscode-font-family, sans-serif);
	font-size: var(--vscode-font-size, 13px);
	line-height: 1.45;
}
.shell {
	--line: var(--vscode-contrastBorder, color-mix(in srgb, currentColor 15%, transparent));
	padding: 14px;
	display: grid;
	grid-template-columns: minmax(0, 1fr);
	gap: 20px;
}
.section {
	display: grid;
	grid-template-columns: minmax(0, 1fr);
	gap: 8px;
}
.label {
	font-size: 11px;
	font-weight: 600;
	text-transform: uppercase;
	letter-spacing: .06em;
	color: var(--vscode-descriptionForeground);
}
.picker {
	position: relative;
	display: flex;
	align-items: center;
}
svg {
	width: 16px;
	height: 16px;
	fill: none;
	stroke: currentColor;
	stroke-width: 1.6;
	stroke-linecap: round;
	stroke-linejoin: round;
	flex: none;
}
.picker svg {
	position: absolute;
	pointer-events: none;
}
.branch { left: 10px; color: var(--vscode-textLink-foreground); }
.chevron { right: 9px; }
select, button {
	appearance: none;
	font: inherit;
	cursor: pointer;
	border: 1px solid var(--line);
	border-radius: 6px;
}
select {
	width: 100%;
	padding: 8px 32px 8px 34px;
	text-overflow: ellipsis;
	background: var(--vscode-dropdown-background, var(--vscode-input-background));
	color: var(--vscode-dropdown-foreground, var(--vscode-input-foreground));
}
:is(button, select):focus-visible {
	outline: 1px solid var(--vscode-focusBorder);
	outline-offset: 2px;
}
.grid {
	display: grid;
	grid-template-columns: repeat(auto-fit, minmax(min(100%, max(9.6em, 45%)), 1fr));
	gap: 8px;
}
button {
	display: flex;
	align-items: center;
	gap: 8px;
	color: inherit;
	text-align: left;
	background: transparent;
	overflow-wrap: anywhere;
}
.primary {
	padding: 10px;
	font-weight: 500;
	background: color-mix(in srgb, currentColor 5%, transparent);
}
.primary svg {
	box-sizing: content-box;
	padding: 5px;
	border-radius: 6px;
	color: var(--accent);
	background: color-mix(in srgb, currentColor 12%, transparent);
}
.primary::after {
	content: '+';
	margin-left: auto;
	font-size: 16px;
	color: var(--vscode-descriptionForeground);
}
[data-agent="codex"] { --accent: var(--vscode-charts-blue); }
[data-agent="agy"] { --accent: var(--vscode-charts-purple); }
[data-agent="freehand"] { --accent: var(--vscode-charts-green); }
[data-agent="copilot"] { --accent: var(--vscode-charts-orange); }
.stack {
	border-radius: 6px;
	border: 1px solid var(--line);
}
.secondary {
	width: 100%;
	padding: 8px 10px;
	border: none;
	border-radius: 5px;
}
.secondary:not(:first-child) {
	border-top: 1px solid var(--line);
	border-top-left-radius: 0;
	border-top-right-radius: 0;
}
.secondary:not(:last-child) {
	border-bottom-left-radius: 0;
	border-bottom-right-radius: 0;
}
.secondary svg { color: var(--accent); }
.secondary .badge { margin-left: auto; }
.secondary:enabled:hover .badge { color: inherit; }
button:enabled:hover {
	background: var(--vscode-list-hoverBackground);
	color: var(--vscode-list-hoverForeground, inherit);
}
.primary:enabled:hover, select:hover {
	border-color: var(--vscode-focusBorder);
}
button:disabled {
	opacity: .5;
	cursor: default;
}
@media (max-width: 350px) {
	.primary { padding: 8px; gap: 6px; }
	.primary::after { display: none; }
}
#empty-worktrees:not(.hidden) {
	display: grid;
	justify-items: center;
	gap: 8px;
	padding: 22px 12px;
	text-align: center;
	border: 1px dashed var(--line);
	border-radius: 8px;
}
#empty-worktrees svg {
	width: 26px;
	height: 26px;
	color: var(--vscode-textLink-foreground);
}
.muted {
	color: var(--vscode-descriptionForeground);
	font-size: 12px;
}
.panel-title {
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}
.badge {
	font-size: 11px;
	color: var(--vscode-descriptionForeground);
	flex-shrink: 0;
}
#history-browser { gap: 10px; }
.history-heading { display: flex; align-items: center; gap: 8px; }
.history-heading button { padding: 5px; border: none; }
#history-search {
	width: 100%; padding: 7px 9px; font: inherit; border-radius: 4px;
	background: var(--vscode-input-background); color: var(--vscode-input-foreground);
	border: 1px solid var(--vscode-input-border, var(--line));
}
#history-search:focus { outline: 1px solid var(--vscode-focusBorder); }
#history-results:empty, #history-status:empty, .hidden { display: none; }
#history-results .secondary { display: grid; grid-template-columns: minmax(0, 1fr); gap: 3px; }
#history-results .badge { margin: 0; font-variant-numeric: tabular-nums; }
#history-status { overflow-wrap: anywhere; }
#history-status.error { color: var(--vscode-errorForeground); }
#history-more { justify-content: center; padding: 6px; }
</style>
</head>
<body>
<div class="shell" id="launcher">
	<div class="section">
		<label class="label" for="worktree">Worktree</label>
		<div class="picker">
			<svg class="branch" viewBox="0 0 20 20" aria-hidden="true"><path d="M5 3v11m0 0c0-6 10-2 10-8"/><circle cx="5" cy="16" r="2"/><circle cx="15" cy="4" r="2"/></svg>
			<select id="worktree"></select>
			<svg class="chevron" viewBox="0 0 20 20" aria-hidden="true"><path d="m5 8 5 5 5-5"/></svg>
		</div>
		<div id="empty-worktrees" class="muted hidden">
			<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 6a2 2 0 0 1 2-2h5l3 3h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2zM9 13h6m-3-3v6"/></svg>
			Open a local Git worktree to start a session.
		</div>
	</div>
	<div class="section" id="new-section">
		<div class="label">New Session</div>
		<div id="agents" class="grid"></div>
	</div>
	<div class="section" id="history-section">
		<div class="label">Session History</div>
		<div id="history-agents" class="stack"></div>
	</div>
	<div class="section hidden" id="open-section">
		<div class="label">Move Open Editor Here</div>
		<div id="open-panels" class="stack"></div>
	</div>
</div>
<div class="shell hidden" id="history-browser">
	<div class="history-heading">
		<button type="button" id="history-back" title="Back (Esc)" aria-label="Back">
			<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M16 10H4m6-6-6 6 6 6"/></svg>
		</button>
		<strong class="panel-title" id="history-title"></strong>
	</div>
	<input type="search" id="history-search" aria-label="Search sessions" autocomplete="off">
	<div id="history-results" class="stack"></div>
	<div id="history-status" class="muted" role="status"></div>
	<button type="button" class="hidden" id="history-more"></button>
</div>
<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
const select = document.getElementById('worktree');
const emptyWorktrees = document.getElementById('empty-worktrees');
const newSection = document.getElementById('new-section');
const agentsEl = document.getElementById('agents');
const historySection = document.getElementById('history-section');
const historyEl = document.getElementById('history-agents');
const openSection = document.getElementById('open-section');
const openEl = document.getElementById('open-panels');
let selectedCwd = '';

select.addEventListener('change', () => {
	selectedCwd = select.value;
});

const launcher = document.getElementById('launcher');
const browser = document.getElementById('history-browser');
const back = document.getElementById('history-back');
const search = document.getElementById('history-search');
const results = document.getElementById('history-results');
const statusEl = document.getElementById('history-status');
const more = document.getElementById('history-more');
let browsing;
let revision = 0;
let debounce;

function showHistory(agent) {
	if (!selectedCwd || browsing) return;
	browsing = { agent: agent.id, cwd: selectedCwd, items: [] };
	launcher.classList.add('hidden');
	browser.classList.remove('hidden');
	document.getElementById('history-title').textContent = agent.label + ' History · ' + select.selectedOptions[0].textContent;
	search.placeholder = agent.id !== 'codex' ? 'Search by title or session ID' : 'Search session titles';
	search.value = '';
	search.focus();
	loadHistory(false);
}

function closeHistory() {
	if (!browsing || browsing.opening) return;
	clearTimeout(debounce);
	vscode.postMessage({ type: 'cancelHistory' });
	browser.classList.add('hidden');
	launcher.classList.remove('hidden');
	results.replaceChildren();
	historyEl.querySelector('[data-agent="' + browsing.agent + '"]')?.focus();
	browsing = undefined;
}

function loadHistory(append, delay = 0) {
	clearTimeout(debounce);
	browsing.loading = true;
	statusEl.classList.remove('error');
	statusEl.textContent = 'Loading sessions…';
	more.classList.add('hidden');
	results.inert = true;
	if (append) {
		vscode.postMessage({ type: 'moreHistory', request: revision });
		return;
	}
	browsing.more = false;
	browsing.items = [];
	results.replaceChildren();
	const message = { type: 'listHistory', request: ++revision, agent: browsing.agent, cwd: browsing.cwd, search: search.value };
	if (delay) debounce = setTimeout(() => vscode.postMessage(message), delay);
	else vscode.postMessage(message);
}

function renderHistory() {
	const term = search.value.trim().toLowerCase();
	const fragment = document.createDocumentFragment();
	for (const item of browsing.items) {
		if (browsing.agent !== 'codex' && term && !(item.label + ' ' + item.sessionId).toLowerCase().includes(term)) continue;
		const button = document.createElement('button');
		button.className = 'secondary';
		button.title = item.label + ' · ' + item.sessionId;
		const label = document.createElement('span');
		label.className = 'panel-title';
		label.textContent = item.label;
		button.append(label);
		if (item.description) {
			const time = document.createElement('span');
			time.className = 'badge';
			time.textContent = item.description;
			button.append(time);
		}
		button.onclick = () => {
			if (browsing.loading || browsing.opening) return;
			browsing.opening = true;
			search.disabled = back.disabled = results.inert = true;
			more.classList.add('hidden');
			label.textContent = 'Opening…';
			vscode.postMessage({ type: 'resumeHistory', request: revision, sessionId: item.sessionId });
		};
		fragment.append(button);
	}
	results.replaceChildren(fragment);
	statusEl.textContent = '';
	if (!results.childElementCount && !browsing.more) {
		statusEl.textContent = term ? 'No matching sessions.' : 'No sessions in this worktree.';
	}
	more.textContent = 'Load more sessions…';
	more.classList.toggle('hidden', !browsing.more);
}

back.onclick = closeHistory;
more.onclick = () => loadHistory(browsing.more);
search.oninput = () => {
	if (browsing.agent === 'codex') loadHistory(false, 250);
	else if (!browsing.loading && (browsing.items.length || !statusEl.classList.contains('error'))) {
		statusEl.classList.remove('error');
		renderHistory();
	}
};
document.addEventListener('keydown', event => {
	if (!browsing || event.isComposing) return;
	if (event.key === 'Escape') {
		event.preventDefault();
		closeHistory();
	} else if (event.target === search && event.key === 'Enter') {
		results.firstElementChild?.click();
	} else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
		const down = event.key === 'ArrowDown';
		if (event.target === search && down) results.firstElementChild?.focus();
		else if (results.contains(event.target)) {
			event.preventDefault();
			if (down) event.target.nextElementSibling?.focus();
			else (event.target.previousElementSibling || search).focus();
		}
	}
});

const icons = {
	codex: 'M3 5h14v11H3z M6 8l2.5 2.5L6 13m5 0h3',
	agy: 'M2 15C6 15 7 4 10 4s4 11 8 11M7 15l3-3 3 3',
	freehand: 'M3 17l1-4L14 3a2.1 2.1 0 0 1 3 3L7 16z M12 5l3 3M11 17h6',
	copilot: 'M10 3v3M5 6h10q2 0 2 2v6q0 2-2 2H5q-2 0-2-2V8q0-2 2-2M7 10v2m6-2v2M1 10v2m18-2v2',
};
function icon(name) {
	const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
	svg.setAttribute('viewBox', '0 0 20 20');
	svg.setAttribute('aria-hidden', 'true');
	const path = document.createElementNS(svg.namespaceURI, 'path');
	path.setAttribute('d', icons[name]);
	svg.append(path);
	return svg;
}

function render(state) {
	const worktrees = Array.isArray(state.worktrees) ? state.worktrees : [];
	const hasCurrent = worktrees.some(item => item.cwd === selectedCwd);
	if (!hasCurrent) {
		const preferred = worktrees.find(item => item.selected) || worktrees[0];
		selectedCwd = preferred ? preferred.cwd : '';
	}
	select.textContent = '';
	for (const item of worktrees) {
		const option = document.createElement('option');
		option.value = item.cwd;
		option.textContent = item.description ? item.label + ' — ' + item.description : item.label;
		option.selected = item.cwd === selectedCwd;
		select.appendChild(option);
	}
	const hasWorktree = worktrees.length > 0;
	select.parentElement.classList.toggle('hidden', !hasWorktree);
	emptyWorktrees.classList.toggle('hidden', hasWorktree);

	const agents = Array.isArray(state.agents) ? state.agents : [];
	agentsEl.textContent = '';
	newSection.classList.toggle('hidden', !hasWorktree || !agents.length);
	for (const agent of agents) {
		const button = document.createElement('button');
		button.type = 'button';
		button.className = 'primary';
		button.dataset.agent = agent.id;
		button.setAttribute('aria-label', 'New ' + agent.label + ' session');
		button.append(icon(agent.id), agent.label);
		button.addEventListener('click', () => {
			if (selectedCwd) vscode.postMessage({ type: 'newSession', agent: agent.id, cwd: selectedCwd });
		});
		agentsEl.appendChild(button);
	}

	const historyAgents = Array.isArray(state.historyAgents) ? state.historyAgents : [];
	historyEl.textContent = '';
	historySection.classList.toggle('hidden', !hasWorktree || !historyAgents.length);
	for (const agent of historyAgents) {
		const button = document.createElement('button');
		button.type = 'button';
		button.className = 'secondary';
		button.dataset.agent = agent.id;
		const name = document.createElement('span');
		name.textContent = agent.label;
		const hint = document.createElement('span');
		hint.className = 'badge';
		hint.textContent = 'Resume ›';
		button.append(icon(agent.id), name, hint);
		button.addEventListener('click', () => {
			showHistory(agent);
		});
		historyEl.appendChild(button);
	}

	const openPanels = Array.isArray(state.openPanels) ? state.openPanels : [];
	openEl.textContent = '';
	openSection.classList.toggle('hidden', !openPanels.length);
	openPanels.forEach((panel, index) => {
		const button = document.createElement('button');
		button.type = 'button';
		button.className = 'secondary';
		const title = document.createElement('span');
		title.className = 'panel-title';
		title.textContent = panel.title;
		const badge = document.createElement('span');
		badge.className = 'badge';
		badge.textContent = 'Dock';
		button.append(title, badge);
		button.addEventListener('click', () => {
			vscode.postMessage({ type: 'dockPanel', index });
		});
		openEl.appendChild(button);
	});
}

window.addEventListener('message', event => {
	if (event.data && event.data.type === 'launcherState') {
		render(event.data);
		if (browsing && browsing.cwd !== selectedCwd) closeHistory();
		return;
	}
	const data = event.data;
	if (!browsing || data?.request !== revision) return;
	if (data.type === 'historyPage') {
		results.inert = browsing.loading = false;
		browsing.items = browsing.items.concat(data.items);
		browsing.more = data.more;
		renderHistory();
	} else if (data.type === 'historyError') {
		results.inert = browsing.loading = false;
		if (browsing.opening) {
			browsing.opening = false;
			search.disabled = back.disabled = false;
			renderHistory();
		} else {
			more.textContent = 'Retry';
			more.classList.remove('hidden');
		}
		statusEl.classList.add('error');
		statusEl.textContent = data.error;
	}
});
vscode.postMessage({ type: 'ready' });
</script>
</body>
</html>`;
}
