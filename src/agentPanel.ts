import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { realpath } from 'node:fs/promises';
import * as vscode from 'vscode';
import { agentEditorHtml } from './agentEditor';
import { ChatIdentity, ChatModel, DraftImage, readChatIdentity, readDraftImages } from './chatDrafts';
import type { ModelPickerState } from './codexModel';
import type { PermissionPickerState } from './chatComposer';
import { contains } from './git';
import { ChatAgent, SessionAgent } from './sessionHistory';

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

export type SidebarRecentItem = {
	id: string;
	cwd: string;
	worktreeLabel: string;
	agent: SessionAgent;
	nativeId?: string;
	title: string;
	timeLabel?: string;
	state: 'active' | 'history';
	archived?: boolean;
	location?: 'editor' | 'sidebar';
	working: boolean;
	waitingApproval: boolean;
	unread: boolean;
};

type SessionBrowserOptions = { cwd?: string; query: string; archived?: boolean; force?: boolean; loadMore?: boolean; signal: AbortSignal };
type SidebarSessionResults = {
	items: SidebarRecentItem[];
	errors: Partial<Record<ChatAgent, string>>;
	hasMore: boolean;
};

export type SidebarLauncher = {
	restore(view: vscode.WebviewView, state: DockedSessionState): Promise<boolean>;
	worktrees(activeFile?: string): SidebarWorktreeOption[];
	agents(): { id: ChatAgent; label: string }[];
	modelPicker?(agent: ChatAgent, cwd: string, signal: AbortSignal, selection?: ChatModel): Promise<ModelPickerState | undefined>;
	permissionPicker?(agent: ChatAgent, cwd: string, signal: AbortSignal): Promise<PermissionPickerState | undefined>;
	activeRecent?(cwd: string): SidebarRecentItem[];
	recentSessions?(
		cwd: string,
		signal: AbortSignal,
		onUpdate?: (partial: { items: SidebarRecentItem[]; errors: Partial<Record<ChatAgent, string>> }) => void,
	): Promise<{ items: SidebarRecentItem[]; errors: Partial<Record<ChatAgent, string>> }>;
	startTask?(cwd: string, agent: ChatAgent, text: string, model?: string, effort?: string, images?: DraftImage[], initialPermission?: string): Promise<void>;
	openRecent?(item: { id: string; state: 'active' | 'history'; agent: SessionAgent; cwd: string; nativeId?: string; archived?: boolean }, target?: 'sidebar' | 'editor'): Promise<void>;
	browseSessions?(options: SessionBrowserOptions, onUpdate: (result: SidebarSessionResults) => void): Promise<SidebarSessionResults>;
	archiveSession?(item: SidebarRecentItem): Promise<boolean>;
	unarchiveSession?(item: SidebarRecentItem): Promise<boolean>;
	deleteSession?(item: SidebarRecentItem): Promise<boolean>;
	openTui?(cwd: string): Promise<void>;
	openFreehand?(cwd: string): Promise<void>;
	retryHistory?(cwd: string, agent: ChatAgent): void;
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

export type AgentPanelMeta = {
	waitingApproval?: boolean;
	nativeId?: string;
	isBlank?: boolean;
	agentId?: ChatAgent | 'freehand';
	modelLabel?: string;
};

export class AgentPanel {
	private surface?: Surface;
	private snapshot?: Pick<vscode.Webview, 'html' | 'options' | 'postMessage' | 'cspSource' | 'asWebviewUri'>;
	readonly id = randomUUID();
	sidebarId?: string;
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
	lastActivityAt = Date.now();
	chatName?: string;
	working = false;
	waitingApproval = false;
	unread = false;
	nativeId?: string;
	isBlank = false;
	agentId?: ChatAgent | 'freehand';
	modelLabel?: string;

	updateSession(name: string | undefined, working: boolean, meta?: AgentPanelMeta) {
		if (this.closed) return;
		const nextWaiting = meta?.waitingApproval ?? this.waitingApproval;
		const nextNativeId = meta && 'nativeId' in meta ? meta.nativeId : this.nativeId;
		const nextBlank = meta && 'isBlank' in meta ? Boolean(meta.isBlank) : this.isBlank;
		const nextAgent = meta?.agentId ?? this.agentId;
		const nextModel = meta && 'modelLabel' in meta ? meta.modelLabel : this.modelLabel;
		const unchanged = this.chatName === name
			&& this.working === working
			&& this.waitingApproval === nextWaiting
			&& this.nativeId === nextNativeId
			&& this.isBlank === nextBlank
			&& this.agentId === nextAgent
			&& this.modelLabel === nextModel;
		if (unchanged) return;
		if (this.working && !working && !this.visible) this.unread = true;
		if (this.working !== working || this.waitingApproval !== nextWaiting || this.chatName !== name) {
			this.lastActivityAt = Date.now();
		}
		this.chatName = name;
		this.working = working;
		this.waitingApproval = nextWaiting;
		this.nativeId = nextNativeId;
		this.isBlank = nextBlank;
		this.agentId = nextAgent;
		this.modelLabel = nextModel;
		if (this.surface && (!this.inSidebar || name)) {
			this.surface.title = name || this.title;
		}
		this.dock?.sessionChanged.fire();
	}

	setPresentation(title: string, icon?: vscode.WebviewPanel['iconPath']) {
		if (this.closed) return;
		this.title = title;
		if (this.surface) this.surface.title = this.chatName || title;
		// A provider without a panel icon must not inherit the previous provider's badge.
		this.iconPath = icon;
		this.dock?.sessionChanged.fire();
	}

	stateChanged() {
		if (!this.closed && this.inSidebar) {
			this.dock?.persist(this);
		}
	}

	get sessionIcon() { return this.icon; }

	constructor(
		readonly cwd: string, readonly type: string, public title: string,
		private readonly options: Options, restored?: Surface,
		private readonly dock?: AgentDock,
	) {
		restored ??= dock?.takeSidebar();
		this.surface = restored ?? this.editor();
		if (restored) {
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

	get webview() { return this.surface?.webview ?? this.snapshot!; }
	get isReady() { return this.ready; }
	get visible() { return this.surface ? this.surface.visible : false; }
	get active() { return this.surface && 'active' in this.surface ? this.surface.active : this.visible; }
	get inSidebar() { return !!this.surface && !('onDidChangeViewState' in this.surface); }
	get inBackground() { return !this.surface; }
	get label() { return this.surface?.title ?? this.title; }
	get viewColumn() { return this.surface && 'viewColumn' in this.surface ? this.surface.viewColumn : undefined; }
	set iconPath(icon: vscode.WebviewPanel['iconPath']) {
		this.icon = icon;
		if (this.surface && 'iconPath' in this.surface) this.surface.iconPath = icon;
	}

	onDidDispose(handler: () => void) { this.disposed = handler; }
	onDidChangeViewState(handler: () => void) { this.changed = handler; }
	onMessage(handler: (value: unknown) => void) { this.receive = handler; }

	private bind() {
		const surface = this.surface!;
		this.sidebarId = this.inSidebar && this.type !== 'worktreeSidebar.freehandGui' ? randomUUID() : undefined;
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
				if (this.sidebarId && this.dock) {
					if (!value || typeof value !== 'object' || !('sidebarId' in value) || value.sidebarId !== this.sidebarId) return;
					if (this.dock.handleChatNavigation(this, value as Record<string, unknown>)) return;
				}
				if (value && typeof value === 'object' && 'type' in value && value.type === 'ready') {
					this.ready = true;
					this.dock?.chatReady(this);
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

	// Keep the driver alive without retaining a writable reference to the shared view.
	background() {
		if (!this.surface) return;
		const surface = this.surface;
		const { options, html } = this.webview;
		this.unbind();
		this.snapshot = {
			options, html, postMessage: async () => false,
			cspSource: '', asWebviewUri: () => { throw new Error('No active WebView'); },
		};
		this.surface = undefined;
		this.ready = false;
		this.sidebarId = undefined;
		this.changed?.();
		return surface;
	}

	move(view?: vscode.WebviewView) {
		if (this.closed || (view && view === this.surface)) return;
		const previous = this.surface;
		const previousWebview = this.webview;
		const next = view ?? this.editor();
		if (view || this.inSidebar) this.dock?.detachLauncher();
		next.title = this.chatName || this.title;
		next.webview.options = previousWebview.options;
		this.unbind();
		this.surface = next;
		this.snapshot = undefined;
		this.ready = false;
		this.unread = false;
		this.bind();
		next.webview.html = this.render?.() ?? previousWebview.html;
		if (previous && 'onDidChangeViewState' in previous) {
			previous.dispose();
		} else if (previous) {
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
		if (this.closed) return;
		this.lastFocus = performance.now();
		if (!this.surface) void this.dock?.show(this);
		else if ('onDidChangeViewState' in this.surface) this.surface.reveal();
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
		if (this.surface && 'onDidChangeViewState' in this.surface) {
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

	allSessions(): AgentPanel[] {
		return [...this.panels];
	}

	private view?: vscode.WebviewView;
	private readonly resolved = new vscode.EventEmitter<void>();
	private readonly panels = new Set<AgentPanel>();
	private nextView?: vscode.WebviewView;
	private pendingHistory?: { cwd?: string };
	private lastEditor = vscode.window.activeTextEditor;
	private launcher?: SidebarLauncher;
	private launcherListener?: vscode.Disposable;
	private homeReady = false;
	private homeSelectedCwd = '';
	private homeSelectedAgent: ChatAgent = 'codex';
	private homeModelPicker?: ModelPickerState;
	private homePermissionPicker?: PermissionPickerState;
	private readonly homeModels = new Map<string, ChatModel>();
	private readonly homePermissions = new Map<string, string>();
	private permissionRequest = 0;
	private homeRecent: SidebarRecentItem[] = [];
	private homeRecentExpanded = false;
	private homeRecentLoadedCwd = '';
	private homeRecentCwd = '';
	private homeRecentLoading = false;
	private homeRecentErrors: Partial<Record<ChatAgent, string>> = {};
	private homeError = '';
	private recentRequest = 0;
	private recentController?: AbortController;
	private modelsRequest = 0;
	private modelsController?: AbortController;
	private openingRecent = false;
	private mutatingSession = false;
	private sessionBrowser?: {
		request: number;
		controller: AbortController;
		items: Map<string, SidebarRecentItem>;
	};
	private startingTask = false;
	private creating = false;
	private restoring?: Promise<boolean>;
	private returnToFreehand?: AgentPanel;

	constructor(private readonly context: vscode.ExtensionContext, private readonly media?: vscode.Uri) {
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
		this.refreshLauncher();
	}

	resolveWebviewView(view: vscode.WebviewView) {
		this.view = view;
		view.webview.options = this.homeWebviewOptions();
		this.resolved.fire();
		view.onDidDispose(() => {
			this.detachLauncher();
			if (this.view === view) {
				this.view = undefined;
			}
		});
		void this.restoreOrRenderEmpty();
	}

	private homeWebviewOptions(): vscode.WebviewOptions {
		return this.media
			? { enableScripts: true, localResourceRoots: [this.media] }
			: { enableScripts: true };
	}

	private cancelHomeRequests() {
		this.permissionRequest++;
		this.recentRequest++;
		this.recentController?.abort();
		this.recentController = undefined;
		this.modelsRequest++;
		this.modelsController?.abort();
		this.modelsController = undefined;
		this.openingRecent = false;
		this.mutatingSession = false;
	}

	detachLauncher() {
		this.returnToFreehand = undefined;
		this.closeSessionBrowser();
		this.startingTask = false;
		this.homeReady = false;
		this.homeRecentExpanded = false;
		this.homeRecentLoadedCwd = '';
		this.homeRecentCwd = '';
		this.homeRecent = [];
		this.homeRecentLoading = false;
		this.homeRecentErrors = {};
		this.cancelHomeRequests();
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
			const view = this.view;
			this.detachLauncher();
			view.title = 'Agent';
			view.webview.html = restoringHtml();
			try {
				this.restoring = this.launcher.restore(view, saved);
				const ok = await this.restoring;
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
				this.restoring = undefined;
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
		this.view.webview.options = this.homeWebviewOptions();
		const sidebarId = this.media ? randomUUID() : undefined;
		this.launcherListener = this.view.webview.onDidReceiveMessage(value => {
			if (sidebarId && value?.sidebarId !== sidebarId) return;
			void this.handleLauncherMessage(value).catch(error => {
				this.homeError = error instanceof Error ? error.message : String(error);
				this.postHomeState();
			});
		});
		this.view.webview.html = this.media
			? agentEditorHtml(this.view.webview, this.media, '', this.homeSelectedCwd, {
				key: 'home', sidebarId, agent: 'Agent', agentId: this.homeSelectedAgent, mode: 'home',
			})
			: fallbackHomeHtml();
		this.syncContext();
	}

	private activeFile(): string | undefined {
		const editor = vscode.window.activeTextEditor ?? this.lastEditor;
		return editor?.document.uri.scheme === 'file' ? editor.document.uri.fsPath : undefined;
	}

	private resolveSelectedWorktree(): { worktrees: SidebarWorktreeOption[]; cwd: string; changed: boolean } {
		const worktrees = this.launcher?.worktrees(this.activeFile()) ?? [];
		const stillValid = worktrees.some(item => item.cwd === this.homeSelectedCwd);
		if (stillValid) {
			return { worktrees, cwd: this.homeSelectedCwd, changed: false };
		}
		const preferred = worktrees.find(item => item.selected) ?? worktrees[0];
		const next = preferred?.cwd ?? '';
		const changed = next !== this.homeSelectedCwd;
		this.homeSelectedCwd = next;
		return { worktrees, cwd: next, changed };
	}

	private postHomeState(worktrees?: SidebarWorktreeOption[], taskResult?: 'started' | 'rejected') {
		if (!this.view || this.current || !this.launcher) return;
		const list = worktrees ?? this.launcher.worktrees(this.activeFile());
		void this.view.webview.postMessage({
			type: 'homeState',
			taskResult,
			worktrees: list,
			selectedCwd: this.homeSelectedCwd,
			selectedAgent: this.homeSelectedAgent,
			agents: this.launcher.agents(),
			modelPicker: this.homeModelPicker,
			permissionPicker: this.homePermissionPicker,
			recent: this.homeRecent,
			recentCwd: this.homeRecentCwd,
			recentExpanded: this.homeRecentExpanded,
			recentLoading: this.homeRecentLoading,
			recentErrors: this.homeRecentErrors,
			error: this.homeError || undefined,
		});
	}

	private loadHomeRecent(cwd: string) {
		if (!this.launcher || !cwd || this.current || !this.homeRecentExpanded) {
			this.homeRecent = [];
			this.homeRecentLoadedCwd = '';
			this.homeRecentCwd = '';
			this.homeRecentLoading = false;
			this.homeRecentErrors = {};
			this.postHomeState();
			return;
		}
		this.recentController?.abort();
		const controller = new AbortController();
		this.recentController = controller;
		const request = ++this.recentRequest;
		const sameWorktree = this.homeRecentCwd === cwd;
		this.homeRecentCwd = cwd;
		if (!sameWorktree) {
			this.homeRecentLoadedCwd = '';
			this.homeRecent = [];
			this.homeRecentErrors = {};
		}

		// Keep same-worktree history visible while replacing it in the background.
		if (this.launcher.activeRecent) {
			const active = this.launcher.activeRecent(cwd);
			const nativeKeys = new Set(active.filter(item => item.nativeId).map(item => `${item.agent}:${item.nativeId}`));
			const cached = this.homeRecent.filter(item => item.state === 'history' && !nativeKeys.has(`${item.agent}:${item.nativeId}`));
			this.homeRecent = [...active, ...cached].slice(0, 5);
		}
		if (!this.launcher.recentSessions) {
			this.homeRecentLoadedCwd = cwd;
			this.homeRecentLoading = false;
			this.postHomeState();
			return;
		}
		this.homeRecentLoading = true;
		this.postHomeState();

		void this.launcher.recentSessions(cwd, controller.signal, partial => {
			if (this.recentRequest !== request || this.current || !this.homeRecentExpanded || controller.signal.aborted) return;
			this.homeRecent = partial.items.slice(0, 5);
			this.homeRecentErrors = partial.errors;
			this.postHomeState();
		}).then(result => {
			if (this.recentRequest !== request || this.current || !this.homeRecentExpanded || controller.signal.aborted) return;
			this.homeRecentLoadedCwd = cwd;
			this.homeRecent = result.items.slice(0, 5);
			this.homeRecentErrors = result.errors;
			this.homeRecentLoading = false;
			this.postHomeState();
		}).catch(() => {
			if (this.recentRequest !== request || this.current || !this.homeRecentExpanded || controller.signal.aborted) return;
			this.homeRecentLoading = false;
			this.postHomeState();
		});
	}

	private homeSelectionKey(agent: ChatAgent, cwd: string): string {
		return JSON.stringify([agent, cwd]);
	}

	private loadHomeModels(agent: ChatAgent, cwd: string) {
		this.modelsController?.abort();
		const request = ++this.modelsRequest;
		const permissionRequest = ++this.permissionRequest;
		const launcher = this.launcher;
		this.homeModelPicker = undefined;
		this.homePermissionPicker = undefined;
		if (!launcher || !cwd || this.current) {
			this.postHomeState();
			return;
		}
		const controller = new AbortController();
		this.modelsController = controller;
		const key = this.homeSelectionKey(agent, cwd);
		if (launcher.modelPicker) {
			this.homeModelPicker = { loading: true, busy: false, models: [], efforts: [] };
			const selected = this.homeModels.get(key);
			void launcher.modelPicker(agent, cwd, controller.signal, selected).then(picker => {
				if (this.modelsRequest !== request || this.current || controller.signal.aborted) return;
				this.homeModelPicker = picker;
				if (selected && picker?.models.length && !picker.models.some(option => option.value === selected.model)) {
					this.homeModels.delete(key);
				}
				this.postHomeState();
			}).catch(() => {
				if (this.modelsRequest !== request || this.current || controller.signal.aborted) return;
				this.homeModelPicker = {
					loading: false, models: [], efforts: [],
					unavailableReason: 'Model choices are unavailable. You can open the session with the provider default.',
				};
				this.postHomeState();
			});
		}
		if (launcher.permissionPicker) {
			this.homePermissionPicker = { selected: '', options: [], busy: true };
			void launcher.permissionPicker(agent, cwd, controller.signal).then(picker => {
				if (this.permissionRequest !== permissionRequest || this.current || controller.signal.aborted) return;
				const staged = this.homePermissions.get(key);
				const offered = picker?.options.some(option => option.value === staged);
				if (staged && picker?.options.length && !offered) this.homePermissions.delete(key);
				this.homePermissionPicker = picker && offered ? { ...picker, selected: staged! } : picker;
				this.postHomeState();
			}).catch(() => {
				if (this.permissionRequest !== permissionRequest || this.current || controller.signal.aborted) return;
				this.homePermissionPicker = {
					selected: '', options: [],
					unavailableReason: 'Permission choices are not available before connecting.',
				};
				this.postHomeState();
			});
		}
		this.postHomeState();
	}

	private async applyHomeModelSelection(selection: ChatModel) {
		const previous = this.homeModelPicker;
		const launcher = this.launcher;
		const { homeSelectedAgent: agent, homeSelectedCwd: cwd } = this;
		if (!launcher?.modelPicker || !previous || previous.busy || previous.loading || !cwd) return;
		const key = this.homeSelectionKey(agent, cwd);
		const signal = this.modelsController?.signal ?? new AbortController().signal;
		const request = ++this.modelsRequest;
		this.homeModelPicker = { ...previous, busy: true };
		this.homeError = '';
		this.postHomeState();
		try {
			const picker = await launcher.modelPicker(agent, cwd, signal, selection);
			if (this.modelsRequest !== request || this.current || signal.aborted) return;
			if (picker?.model?.value !== selection.model || !picker.models.some(option => option.value === selection.model)) {
				throw new Error('This model is no longer available.');
			}
			this.homeModelPicker = picker;
			this.homeModels.set(key, { model: selection.model, effort: picker.effort?.value || undefined });
		} catch (error) {
			if (this.modelsRequest !== request || this.current || signal.aborted) return;
			this.homeModelPicker = previous;
			this.homeError = error instanceof Error ? error.message : String(error);
		}
		this.postHomeState();
	}

	private closeSessionBrowser() {
		this.sessionBrowser?.controller.abort();
		this.sessionBrowser = undefined;
	}

	private openSessionBrowser(msg: Record<string, unknown>) {
		const launcher = this.launcher;
		const request = msg.request;
		if (!launcher || !(this.homeReady || this.current?.isReady) || typeof request !== 'number' || !Number.isSafeInteger(request) || request < 1) return;
		if (this.sessionBrowser && request <= this.sessionBrowser.request) return;
		const cwd = typeof msg.cwd === 'string' && msg.cwd ? msg.cwd : undefined;
		const query = typeof msg.query === 'string' ? msg.query.trim().slice(0, 250) : '';
		this.closeSessionBrowser();
		const browser = { request, controller: new AbortController(), items: new Map<string, SidebarRecentItem>() };
		this.sessionBrowser = browser;
		const publish = (result: SidebarSessionResults, loading: boolean, error?: string) => {
			if (this.sessionBrowser !== browser || !this.view) return;
			browser.items = new Map(result.items.map(item => [item.id, item]));
			void this.view.webview.postMessage({ type: 'homeSessionResults', request, ...result, loading, error });
		};
		const empty: SidebarSessionResults = { items: [], errors: {}, hasMore: false };
		if (cwd && !launcher.worktrees(this.activeFile()).some(item => item.cwd === cwd)) {
			publish(empty, false, 'This worktree is no longer available.');
			return;
		}
		if (!launcher.browseSessions) {
			publish(empty, false, 'Session history is unavailable.');
			return;
		}
		void launcher.browseSessions({
			cwd, query, archived: msg.archived === true, force: msg.force === true, loadMore: msg.loadMore === true, signal: browser.controller.signal,
		}, result => publish(result, true)).then(result => publish(result, false)).catch(error =>
			publish(empty, false, error instanceof Error ? error.message : String(error)));
	}

	async openHistoryItem(id: string, target: 'sidebar' | 'editor') {
		const item = this.sessionBrowser ? this.sessionBrowser.items.get(id) : this.homeRecent.find(entry => entry.id === id);
		if (item?.state === 'history') await this.openHomeSession(item, target);
	}

	async mutateHistoryItem(id: string, action: 'archive' | 'unarchive' | 'delete', request?: number) {
		if (this.mutatingSession || this.openingRecent) return;
		const browser = this.sessionBrowser;
		let item: SidebarRecentItem | undefined;
		if (request !== undefined) {
			item = browser && browser.request === request ? browser.items.get(id) : undefined;
		} else {
			item = browser ? browser.items.get(id) : this.homeRecent.find(entry => entry.id === id);
		}
		if (!item) {
			void this.view?.webview.postMessage({
				type: 'homeSessionMutated',
				id,
				action,
				done: false,
				error: 'This session is no longer in the list. Refresh and try again.',
			});
			return;
		}
		const handler = action === 'archive'
			? this.launcher?.archiveSession
			: action === 'unarchive'
				? this.launcher?.unarchiveSession
				: this.launcher?.deleteSession;
		if (!handler) {
			void this.view?.webview.postMessage({
				type: 'homeSessionMutated',
				id,
				action,
				done: false,
				error: 'This session action is unavailable.',
			});
			return;
		}
		this.mutatingSession = true;
		let done = false;
		let error: string | undefined;
		try {
			done = await handler(item);
		} catch (cause) {
			error = cause instanceof Error ? cause.message : String(cause);
		} finally {
			this.mutatingSession = false;
			if (done) {
				if (this.sessionBrowser === browser) {
					browser?.items.delete(id);
				}
				this.homeRecent = this.homeRecent.filter(entry => entry.id !== id);
				if (!this.current && this.homeReady) {
					if (this.homeRecentExpanded && this.homeSelectedCwd) {
						this.loadHomeRecent(this.homeSelectedCwd);
					} else {
						this.postHomeState();
					}
				}
			}
			if (this.view) {
				void this.view.webview.postMessage({ type: 'homeSessionMutated', id, action, done, error });
			}
		}
	}

	private async openHomeSession(item: Parameters<NonNullable<SidebarLauncher['openRecent']>>[0], target: 'sidebar' | 'editor' = 'sidebar') {
		if (this.openingRecent) return;
		const listener = this.launcherListener;
		const source = this.current;
		this.openingRecent = true;
		this.homeError = '';
		let error: string | undefined;
		try {
			if (!this.launcher?.openRecent) throw new Error('Opening sessions is unavailable.');
			await this.launcher.openRecent(item, target);
		} catch (cause) {
			error = cause instanceof Error ? cause.message : String(cause);
		} finally {
			if (listener === this.launcherListener && source === this.current) {
				this.openingRecent = false;
				if (this.view) {
					void this.view.webview.postMessage({ type: 'homeSessionOpened', id: item.id, error, current: target === 'sidebar' && !!source && item.agent !== 'terminal' });
				}
			}
		}
	}

	private async handleLauncherMessage(value: unknown) {
		if (!value || typeof value !== 'object' || !('type' in value) || !this.launcher) return;
		const msg = value as Record<string, unknown>;
		switch (msg.type) {
			case 'ready': {
				this.homeReady = true;
				this.homeError = '';
				const { worktrees, cwd } = this.resolveSelectedWorktree();
				this.postHomeState(worktrees);
				if (this.pendingHistory) this.showHistory(this.pendingHistory.cwd);
				if (cwd) {
					if (this.homeRecentExpanded) {
						this.loadHomeRecent(cwd);
					}
					this.loadHomeModels(this.homeSelectedAgent, cwd);
				}
				return;
			}
			case 'manageAgents': {
				await vscode.commands.executeCommand('worktreeSidebar.manageAgents');
				return;
			}
			case 'selectWorktree': {
				const cwd = msg.cwd;
				if (typeof cwd === 'string' && this.launcher.worktrees(this.activeFile()).some(worktree => worktree.cwd === cwd)) {
					this.homeSelectedCwd = cwd;
					this.homeError = '';
					this.homeRecent = [];
					this.homeRecentErrors = {};
					this.homeRecentLoadedCwd = '';
					this.homeRecentCwd = '';
					if (this.homeRecentExpanded) {
						this.loadHomeRecent(cwd);
					} else {
						this.recentController?.abort();
						this.homeRecentLoading = false;
						this.postHomeState();
					}
					this.loadHomeModels(this.homeSelectedAgent, cwd);
				}
				return;
			}
			case 'toggleRecent': {
				const expanded = Boolean(msg.expanded);
				this.homeRecentExpanded = expanded;
				if (!expanded) {
					this.recentController?.abort();
					this.homeRecentLoading = false;
					this.postHomeState();
					return;
				}
				if (this.homeSelectedCwd && this.homeRecentLoadedCwd !== this.homeSelectedCwd) {
					this.loadHomeRecent(this.homeSelectedCwd);
				} else {
					this.postHomeState();
				}
				return;
			}
			case 'refreshRecent': {
				if (this.homeRecentExpanded && this.homeSelectedCwd) {
					this.loadHomeRecent(this.homeSelectedCwd);
				}
				return;
			}
			case 'selectAgent': {
				if (msg.agent === 'codex' || msg.agent === 'agy' || msg.agent === 'copilot') {
					this.homeSelectedAgent = msg.agent;
					this.homeError = '';
					this.loadHomeModels(msg.agent, this.homeSelectedCwd);
				}
				return;
			}
			case 'selectModel': {
				const picker = this.homeModelPicker;
				const model = msg.model;
				if (typeof model === 'string' && picker?.models.some(option => option.value === model)) {
					await this.applyHomeModelSelection({ model, effort: model === picker.model?.value ? picker.effort?.value : undefined });
				} else {
					this.postHomeState();
				}
				return;
			}
			case 'selectEffort': {
				const picker = this.homeModelPicker;
				const effort = msg.effort;
				if (typeof effort === 'string' && picker?.model && picker.efforts.some(option => option.value === effort)) {
					await this.applyHomeModelSelection({ model: picker.model.value, effort });
				} else {
					this.postHomeState();
				}
				return;
			}
			case 'selectPermission': {
				const picker = this.homePermissionPicker;
				const option = picker?.options.find(item => item.value === msg.permission);
				if (!picker || picker.busy || !option || !this.homeSelectedCwd) {
					this.postHomeState();
					return;
				}
				if (option.requiresConfirmation && msg.confirmed !== true) {
					this.homeError = 'Confirm the elevated permission before applying it.';
				} else {
					this.homePermissions.set(this.homeSelectionKey(this.homeSelectedAgent, this.homeSelectedCwd), option.value);
					this.homePermissionPicker = { ...picker, selected: option.value };
					this.homeError = '';
				}
				this.postHomeState();
				return;
			}
			case 'startTask': {
				if (this.startingTask) return;
				const listener = this.launcherListener;
				this.startingTask = true;
				this.homeError = '';
				try {
					if (!this.launcher.startTask) throw new Error('Starting a task is unavailable.');
					if (typeof msg.cwd !== 'string' || !msg.cwd
						|| typeof msg.text !== 'string'
						|| (msg.agent !== 'codex' && msg.agent !== 'agy' && msg.agent !== 'copilot')) {
						throw new Error('Select a worktree and agent before starting a task.');
					}
					const images = readDraftImages(msg.images);
					if (!msg.text.trim() && !images.length) throw new Error('Enter a message or attach an image.');
					const matches = this.homeSelectedAgent === msg.agent && this.homeSelectedCwd === msg.cwd;
					if (!matches) throw new Error('Wait for the selected worktree and agent to finish updating. Your draft was kept.');
					const key = this.homeSelectionKey(msg.agent, msg.cwd);
					if (this.homeModelPicker?.busy || this.homePermissionPicker?.busy) throw new Error('Wait for your model and permission settings to finish updating.');
					if ((typeof msg.permission === 'string' && msg.permission !== this.homePermissionPicker?.selected)
						|| (typeof msg.model === 'string' && this.homeModelPicker?.model && msg.model !== this.homeModelPicker.model.value)) {
						throw new Error('Model or permission settings changed. Review them before sending again.');
					}
					const stagedModel = this.homeModels.get(key);
					const stagedPermission = this.homePermissions.get(key);
					const model = (this.homeModelPicker?.loading
						|| this.homeModelPicker?.models.some(option => option.value === stagedModel?.model)) ? stagedModel : undefined;
					const permission = this.homePermissionPicker?.options.some(option => option.value === stagedPermission) ? stagedPermission : undefined;
					await this.launcher.startTask(msg.cwd, msg.agent, msg.text, model?.model, model?.effort, images, permission);
					if (listener === this.launcherListener) this.postHomeState(undefined, 'started');
				} catch (error) {
					if (listener !== this.launcherListener) return;
					this.homeError = error instanceof Error ? error.message : String(error);
					this.postHomeState(undefined, 'rejected');
				} finally {
					if (listener === this.launcherListener) this.startingTask = false;
				}
				return;
			}

			case 'openRecent': {
				if (
					typeof msg.id === 'string'
					&& typeof msg.cwd === 'string'
					&& (msg.state === 'active' || msg.state === 'history')
					&& (msg.agent === 'codex' || msg.agent === 'agy' || msg.agent === 'copilot' || msg.agent === 'freehand' || msg.agent === 'terminal')
				) {
					await this.openHomeSession({
						id: msg.id, state: msg.state, agent: msg.agent, cwd: msg.cwd,
						nativeId: typeof msg.nativeId === 'string' ? msg.nativeId : undefined,
						archived: msg.archived === true ? true : undefined,
					});
				}
				return;
			}
			case 'queryHomeSessions':
				this.openSessionBrowser(msg);
				return;
			case 'closeHomeSessions':
				this.closeSessionBrowser();
				if (this.returnToFreehand) await this.show(this.returnToFreehand);
				return;
			case 'openHomeSession': {
				const browser = this.sessionBrowser;
				const item = browser && browser.request === msg.request && typeof msg.id === 'string'
					? browser.items.get(msg.id) : undefined;
				if (item) {
					await this.openHomeSession(item);
				} else if (typeof msg.id === 'string') {
					void this.view?.webview.postMessage({ type: 'homeSessionOpened', id: msg.id, error: 'This session is no longer in the list. Refresh and try again.' });
				}
				return;
			}
			case 'archiveHomeSession':
			case 'unarchiveHomeSession':
			case 'deleteHomeSession': {
				if (typeof msg.id === 'string') {
					const action = msg.type === 'archiveHomeSession'
						? 'archive'
						: msg.type === 'unarchiveHomeSession'
							? 'unarchive'
							: 'delete';
					const request = typeof msg.request === 'number' ? msg.request : undefined;
					await this.mutateHistoryItem(msg.id, action, request);
				}
				return;
			}
			case 'openTui': {
				if (typeof msg.cwd === 'string') {
					await this.launcher.openTui?.(msg.cwd);
				}
				return;
			}
			case 'openFreehand': {
				if (typeof msg.cwd === 'string') {
					await this.launcher.openFreehand?.(msg.cwd);
				}
				return;
			}
			case 'retryHomeHistory': {
				if (typeof msg.cwd === 'string' && (msg.agent === 'codex' || msg.agent === 'agy' || msg.agent === 'copilot')) {
					this.launcher.retryHistory?.(msg.cwd, msg.agent);
					if (this.homeRecentExpanded) {
						this.loadHomeRecent(msg.cwd);
					}
				}
				return;
			}
		}
	}

	refreshLauncher() {
		if (!this.launcher) return;
		const editorPanels = [...this.panels].filter(
			item => !item.inSidebar && !item.inBackground && item.isReady && item.type !== 'worktreeSidebar.freehandGui',
		);
		if (editorPanels.length) {
			const worktrees = this.launcher.worktrees(this.activeFile());
			for (const editor of editorPanels) {
				void editor.webview.postMessage({ type: 'sidebarContext', worktrees });
			}
		}
		if (!this.view) return;
		const panel = this.current;
		if (panel?.isReady && panel.sidebarId) {
			this.chatReady(panel);
			return;
		}
		if (panel || !this.homeReady) return;
		const { worktrees, cwd, changed } = this.resolveSelectedWorktree();
		if (changed) {
			this.homeRecent = [];
			this.homeRecentErrors = {};
			this.homeRecentLoadedCwd = '';
			this.homeRecentCwd = '';
			if (cwd) {
				if (this.homeRecentExpanded) {
					this.loadHomeRecent(cwd);
				} else {
					this.postHomeState(worktrees);
				}
				this.loadHomeModels(this.homeSelectedAgent, cwd);
				return;
			}
		}
		this.postHomeState(worktrees);
	}

	track(panel: AgentPanel, restored: boolean) {
		this.panels.add(panel);
		if (panel.inSidebar) {
			this.detachLauncher();
			this.syncContext();
			this.persist(panel);
			return;
		}
		if (!restored && !this.creating && this.defaultSidebar()) {
			void this.show(panel).catch(error => vscode.window.showErrorMessage(String(error)));
		}
	}

	private defaultSidebar() {
		return vscode.workspace.getConfiguration('worktreeSidebar').get('guiLocation') === 'sidebar';
	}

	takeSidebar() {
		const view = this.nextView;
		this.nextView = undefined;
		if (view) this.current?.background();
		return view;
	}

	async open(create: () => void, target?: 'sidebar' | 'editor') {
		const sidebar = target ? target === 'sidebar' : this.defaultSidebar();
		if (sidebar && !this.view?.visible) await this.ensureView();
		if (sidebar && this.restoring) await this.restoring.catch(() => false);
		const previous = this.current;
		this.nextView = sidebar ? this.view : undefined;
		this.creating = true;
		try {
			create();
		} catch (error) {
			if (sidebar && !this.current) {
				if (previous && this.view) previous.move(this.view);
				else this.clear();
			}
			throw error;
		} finally {
			this.nextView = undefined;
			this.creating = false;
		}
	}

	private setHomeSelection(panel: AgentPanel, cwd = panel.cwd) {
		this.homeSelectedCwd = cwd;
		if (panel.agentId && panel.agentId !== 'freehand') this.homeSelectedAgent = panel.agentId;
	}

	async newChat(cwd?: string) {
		if (!this.view?.visible) await this.ensureView();
		if (this.restoring) await this.restoring.catch(() => false);
		const panel = this.current;
		if (panel) {
			this.setHomeSelection(panel, cwd);
			panel.background();
			this.clearDocked(true);
			this.sessionChanged.fire();
		} else {
			void this.view?.webview.postMessage({ type: 'focusHome' });
		}
	}

	async history(cwd?: string) {
		if (!this.view?.visible) await this.ensureView();
		if (this.restoring) await this.restoring.catch(() => false);
		if (this.current?.agentId === 'freehand') {
			const freehand = this.current;
			cwd ??= freehand.cwd;
			await this.newChat();
			this.returnToFreehand = freehand;
		}
		this.showHistory(cwd);
	}

	private showHistory(cwd?: string) {
		const panel = this.current;
		this.pendingHistory = panel?.isReady || this.homeReady ? undefined : { cwd };
		if (this.pendingHistory) return;
		void this.view?.webview.postMessage({
			type: 'showHistory', cwd: cwd ?? panel?.cwd, worktrees: this.launcher?.worktrees(this.activeFile()) ?? [],
		});
	}

	chatReady(panel: AgentPanel) {
		if (panel.sidebarId) {
			void panel.webview.postMessage({ type: 'sidebarContext', worktrees: this.launcher?.worktrees(this.activeFile()) ?? [] });
			if (this.pendingHistory) this.showHistory(this.pendingHistory.cwd);
			return;
		}
		if (this.launcher && !panel.inBackground && panel.type !== 'worktreeSidebar.freehandGui') {
			void panel.webview.postMessage({ type: 'sidebarContext', worktrees: this.launcher.worktrees(this.activeFile()) });
		}
	}

	handleChatNavigation(panel: AgentPanel, msg: Record<string, unknown>): boolean {
		switch (msg.type) {
			case 'history':
				this.showHistory();
				return true;
			case 'newChat':
				if (typeof msg.cwd === 'string' || typeof msg.agent === 'string') return false;
				void this.newChat();
				return true;
			case 'closeChat':
				if (panel === this.current) this.closeCurrent();
				return true;
			case 'selectWorktree':
				if (typeof msg.cwd === 'string' && msg.cwd !== panel.cwd && this.launcher?.worktrees().some(item => item.cwd === msg.cwd)) {
					void this.newChat(msg.cwd);
				}
				return true;
			case 'queryHomeSessions':
			case 'closeHomeSessions':
			case 'openHomeSession':
			case 'archiveHomeSession':
			case 'unarchiveHomeSession':
			case 'deleteHomeSession':
				void this.handleLauncherMessage(msg);
				return true;
			default: return false;
		}
	}

	remove(panel: AgentPanel) {
		this.panels.delete(panel);
		if (panel === this.returnToFreehand) this.returnToFreehand = undefined;
		this.syncContext();
		this.refreshLauncher();
	}

	activeEditor(type: string) {
		return [...this.panels].find(panel => panel.type === type && !panel.inSidebar && panel.active);
	}

	get current() { return [...this.panels].find(panel => panel.inSidebar); }

	closeCurrent() {
		const panel = this.current;
		if (!panel) return;
		this.pendingHistory = undefined;
		this.setHomeSelection(panel);
		panel.dispose(true);
	}

	async showFromContext(resource?: unknown, context?: unknown) {
		const target = this.resolveContext(resource, context);
		return this.show(target.panel, target.candidates);
	}

	private resolveContext(resource?: unknown, context?: unknown): { panel?: AgentPanel; candidates?: AgentPanel[] } {
		const editors = [...this.panels].filter(item => !item.inSidebar && !item.inBackground);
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
		const editors = candidates ?? [...this.panels].filter(item => !item.inSidebar && !item.inBackground);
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
		if (!this.view?.visible) await this.ensureView();
		if (this.restoring) await this.restoring.catch(() => false);
		if (!this.view || !this.panels.has(panel) || panel.inSidebar) return;
		this.current?.background();
		panel.move(this.view);
	}

	private async ensureView() {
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

function fallbackHomeHtml(): string {
	return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>Agent</title></head>
<body data-mode="home"><div id="app" data-mode="home"></div></body>
</html>`;
}
