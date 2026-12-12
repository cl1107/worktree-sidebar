import * as path from 'node:path';
import { realpath } from 'node:fs/promises';
import * as vscode from 'vscode';
import { contains } from './git';

const viewId = 'worktreeSidebar.agentView';
type Surface = vscode.WebviewPanel | vscode.WebviewView;
type Options = vscode.WebviewPanelOptions & vscode.WebviewOptions;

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

	get sessionIcon() { return this.icon; }

	constructor(
		readonly cwd: string, readonly type: string, readonly title: string,
		private readonly options: Options, restored?: vscode.WebviewPanel,
		private readonly dock?: AgentDock,
	) {
		this.surface = restored ?? this.editor();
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

	move(view?: vscode.WebviewView) {
		if (this.closed || view === this.surface) return;
		const previous = this.surface;
		const next = view ?? this.editor();
		next.title = this.title;
		next.webview.options = previous.webview.options;
		this.unbind();
		this.surface = next;
		this.ready = false;
		this.bind();
		next.webview.html = this.render?.() ?? previous.webview.html;
		if ('onDidChangeViewState' in previous) previous.dispose();
		else this.dock?.clear();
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

	dispose() {
		this.close();
		if ('onDidChangeViewState' in this.surface) this.surface.dispose();
		else this.dock?.clear();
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

	constructor(context: vscode.ExtensionContext) {
		context.subscriptions.push(
			this.resolved, this.sessionChanged,
			vscode.window.registerWebviewViewProvider(viewId, this, { webviewOptions: { retainContextWhenHidden: true } }),
			vscode.window.onDidChangeActiveTextEditor(editor => {
				if (editor) this.lastEditor = editor;
			}),
		);
	}

	resolveWebviewView(view: vscode.WebviewView) {
		this.view = view;
		this.resolved.fire();
		view.onDidDispose(() => { this.view = undefined; });
		this.clear();
	}

	clear() {
		if (!this.view) return;
		this.view.title = 'Agent';
		this.view.webview.html = '<!DOCTYPE html><html><body><p>Use “Move Agent to Secondary Side Bar” from an Agent editor.</p></body></html>';
	}

	track(panel: AgentPanel, restored: boolean) {
		this.panels.add(panel);
		if (!restored && vscode.workspace.getConfiguration('worktreeSidebar').get('guiLocation') === 'sidebar') {
			this.opening = this.show(panel).catch(error => {
				void vscode.window.showErrorMessage(String(error));
			});
		}
	}

	async open(create: () => void) {
		create();
		await this.opening;
	}

	remove(panel: AgentPanel) { this.panels.delete(panel); }
	get current() { return [...this.panels].find(panel => panel.inSidebar); }

	async show(panel?: AgentPanel) {
		const editors = [...this.panels].filter(item => !item.inSidebar);
		panel ??= editors.find(item => item.active);
		if (!panel) {
			const choice = await vscode.window.showQuickPick(editors.map(item => ({ label: item.title, description: item.cwd, item })),
				{ title: 'Move Agent to Secondary Side Bar' });
			panel = choice?.item;
		}
		if (!panel) return;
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
		this.current?.move();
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
