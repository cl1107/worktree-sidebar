import * as path from 'node:path';
import * as vscode from 'vscode';
import { agentEditorHtml } from './agentEditor';
import { agentIcon } from './agentIcons';
import { AgentDock, AgentPanel, AgentPanelMeta, Surface } from './agentPanel';
import { AgyGui } from './agyGui';
import { ChatIdentity, ChatModel, DraftImage, newChatIdentity } from './chatDrafts';
import { CodexGui } from './codexGui';
import { CopilotGui } from './copilotGui';
import { contains } from './git';
import { buildHandoffPrompt, ChatDriver, HandoffContext, writeHandoffDocument } from './handoff';
import type { SessionExportData } from './sessionExport';
import { agentDisplayName, CHAT_AGENTS, ChatAgent } from './sessionHistory';
import { message, record } from './stdioRpc';

export const unifiedWebviewType = 'worktreeSidebar.agentGui';

export type UnifiedOpenOptions = {
	agent?: ChatAgent;
	nativeId?: string;
	chat?: ChatIdentity;
	restored?: Surface;
	target?: 'sidebar' | 'editor';
	reuseEditor?: AgentPanel;
	reuseBlank?: boolean;
	initialDraft?: string;
	initialFiles?: readonly string[];
	initialImages?: DraftImage[];
	initialModel?: ChatModel;
	initialPermission?: string;
	autoSendText?: string;
};

type AgentPickerOption = {
	id: ChatAgent;
	label: string;
};

class ProxySurface {
	private detached = false;
	private messageHandler?: (value: unknown) => void;
	private viewStateHandler?: () => void;
	private disposeHandler?: () => void;
	onFile?: (file: string) => void;
	readonly webview: {
		options: vscode.WebviewOptions;
		html: string;
		postMessage: (value: unknown) => Thenable<boolean>;
	};

	constructor(
		private readonly realPanel: AgentPanel,
		readonly agent: ChatAgent,
		private readonly enrichMessage: (agent: ChatAgent, value: unknown) => unknown,
		private readonly onSessionUpdate: (agent: ChatAgent, name: string | undefined, working: boolean, meta?: AgentPanelMeta) => void,
	) {
		this.webview = {
			get options() {
				return realPanel.webview.options;
			},
			set options(val: vscode.WebviewOptions) {
				realPanel.webview.options = val;
			},
			get html() {
				return realPanel.webview.html;
			},
			set html(val: string) {
				realPanel.webview.html = val;
			},
			postMessage: (value: unknown) => {
				if (this.detached) {
					return Promise.resolve(false);
				}
				return realPanel.webview.postMessage(this.enrichMessage(this.agent, value));
			},
		};
	}

	get cwd() { return this.realPanel.cwd; }
	get type() { return this.realPanel.type; }
	get title() { return this.realPanel.title; }
	get visible() { return this.detached ? false : this.realPanel.visible; }
	get active() { return this.detached ? false : this.realPanel.active; }
	get inSidebar() { return this.realPanel.inSidebar; }
	get lastFocus() { return this.realPanel.lastFocus; }

	onDidDispose(handler: () => void) { this.disposeHandler = handler; }
	onDidChangeViewState(handler: () => void) { this.viewStateHandler = handler; }
	onMessage(handler: (value: unknown) => void) { this.messageHandler = handler; }

	updateSession(name: string | undefined, working: boolean, meta?: AgentPanelMeta) {
		if (this.detached) return;
		this.onSessionUpdate(this.agent, name, working, meta);
	}

	stateChanged() {
		if (this.detached) return;
		this.realPanel.stateChanged();
	}

	reveal() {
		if (this.detached) return;
		this.realPanel.reveal();
	}

	dispatchMessage(value: unknown) {
		if (!this.detached) {
			this.messageHandler?.(value);
		}
	}

	dispatchViewState() {
		if (!this.detached) {
			this.viewStateHandler?.();
		}
	}

	dispatchFile(file: string) {
		if (!this.detached) {
			this.onFile?.(file);
		}
	}

	dispose(userInitiated = false) {
		if (!this.detached) this.realPanel.dispose(userInitiated);
	}

	detach() {
		if (this.detached) return;
		this.detached = true;
		this.disposeHandler?.();
		this.disposeHandler = undefined;
		this.messageHandler = undefined;
		this.viewStateHandler = undefined;
		this.onFile = undefined;
	}
}

export class UnifiedGui implements vscode.Disposable {
	private readonly sessions = new Set<UnifiedChatSession>();
	private readonly media: vscode.Uri;

	constructor(
		private readonly extension: vscode.Uri,
		private readonly dock: AgentDock,
		private readonly codex: CodexGui,
		private readonly agy: AgyGui,
		private readonly copilot: CopilotGui,
		private readonly getExecutable: (agent: ChatAgent) => string,
		private readonly onOpenHistory: (cwd: string, target: 'sidebar' | 'editor', branch: string) => Promise<void>,
		private readonly onChange: () => void,
		private readonly log: vscode.LogOutputChannel,
		private readonly onOpenNew?: (agent: ChatAgent, cwd: string, target: 'sidebar' | 'editor') => Promise<void>,
	) {
		this.media = vscode.Uri.joinPath(extension, 'media');
	}

	agentOptions(): AgentPickerOption[] {
		return CHAT_AGENTS.map(id => ({ id, label: agentDisplayName(id) }));
	}

	iconFor(agent: ChatAgent): vscode.WebviewPanel['iconPath'] {
		return agentIcon(this.extension, agent);
	}

	inDirectory(location: string): boolean {
		return [...this.sessions].some(session => contains(location, session.cwd));
	}

	findByNativeId(agent: ChatAgent, cwd: string, nativeId: string): UnifiedChatSession | undefined {
		return [...this.sessions].find(session =>
			!session.closed
			&& session.cwd === cwd
			&& session.activeAgent === agent
			&& session.nativeId() === nativeId,
		);
	}

	findByPanel(panel: AgentPanel): UnifiedChatSession | undefined {
		return [...this.sessions].find(session => !session.closed && session.panel === panel);
	}

	findBlank(cwd: string, agent: ChatAgent): UnifiedChatSession | undefined {
		return [...this.sessions]
			.filter(session => !session.closed && session.cwd === cwd && session.activeAgent === agent && !session.hasConversation())
			.sort((a, b) => b.panel.lastFocus - a.panel.lastFocus)[0];
	}

	async open(cwd: string, branch: string, options?: UnifiedOpenOptions): Promise<UnifiedChatSession> {
		const agent: ChatAgent = options?.agent ?? 'codex';
		const target = options?.target;

		const canReuseBlank = options?.reuseBlank && !options.restored && options.autoSendText === undefined
			&& !options.initialDraft && !options.initialFiles?.length && !options.initialImages?.length && !options.initialModel && !options.initialPermission;
		const existing = options?.nativeId
			? this.findByNativeId(agent, cwd, options.nativeId)
			: canReuseBlank ? this.findBlank(cwd, agent) : undefined;
		if (existing) {
			if (target === 'sidebar' && !existing.panel.inSidebar) {
				await this.dock.show(existing.panel);
			} else if (target === 'editor' && (existing.panel.inSidebar || existing.panel.inBackground)) {
				existing.panel.move();
			} else {
				existing.panel.reveal();
			}
			return existing;
		}

		let created!: UnifiedChatSession;
		const createPanel = () => {
			created = this.createSession(cwd, branch, agent, options);
		};

		if (options?.restored) {
			createPanel();
		} else {
			await this.dock.open(createPanel, target);
		}
		created.armAutoSend();
		return created;
	}

	restore(surface: Surface, agent: ChatAgent, chat: ChatIdentity, branch: string): void {
		if (chat.nativeId) {
			const existing = this.findByNativeId(agent, chat.cwd, chat.nativeId);
			if (existing) {
				if ('onDidChangeViewState' in surface) {
					surface.dispose();
					existing.panel.reveal();
				} else {
					void this.dock.show(existing.panel);
				}
				return;
			}
		}
		this.createSession(chat.cwd, branch, agent, {
			agent,
			nativeId: chat.nativeId,
			chat,
			restored: surface,
		});
	}

	private nextNumber(cwd: string): number {
		return 1 + Math.max(0, ...[...this.sessions].filter(s => s.cwd === cwd).map(s => s.number));
	}

	private createSession(cwd: string, branch: string, agent: ChatAgent, options?: UnifiedOpenOptions): UnifiedChatSession {
		const number = this.nextNumber(cwd);
		const title = `${agentDisplayName(agent)} · ${branch} #${number}`;
		const panel = new AgentPanel(cwd, unifiedWebviewType, title, {
			enableScripts: true,
			retainContextWhenHidden: true,
			localResourceRoots: [this.media],
		}, options?.restored ?? options?.reuseEditor?.background(), this.dock);
		panel.iconPath = this.iconFor(agent);
		let session: UnifiedChatSession;
		try {
			session = new UnifiedChatSession(this, panel, cwd, branch, number, agent, this.media, options);
		} catch (error) {
			// A synchronous attach failure must not let the orphan editor replace our home draft.
			panel.dispose();
			throw error;
		}
		this.sessions.add(session);
		panel.stateChanged();
		this.onChange();
		return session;
	}

	attachBackend(
		agent: ChatAgent,
		proxy: ProxySurface,
		cwd: string,
		branch: string,
		options?: {
			nativeId?: string;
			chat?: ChatIdentity;
			restored?: boolean;
			initialDraft?: string;
			initialFiles?: readonly string[];
			initialImages?: DraftImage[];
			initialModel?: ChatModel;
			initialPermission?: string;
			onNewChat?: () => void;
			onHistory?: () => Promise<void>;
		},
	): ChatDriver {
		const panelLike = proxy as unknown as AgentPanel;
		if (agent === 'codex') {
			return this.codex.attachSurface(panelLike, cwd, branch, this.getExecutable('codex'), {
				threadId: options?.nativeId,
				chat: options?.chat,
				restored: options?.restored,
				initialDraft: options?.initialDraft,
				initialFiles: options?.initialFiles,
				initialImages: options?.initialImages,
				initialModel: options?.initialModel,
				initialPermission: options?.initialPermission,
			});
		}
		if (agent === 'agy') {
			return this.agy.attachSurface(panelLike, cwd, branch, this.getExecutable('agy'), {
				sessionId: options?.nativeId,
				chat: options?.chat,
				restored: options?.restored,
				initialDraft: options?.initialDraft,
				initialFiles: options?.initialFiles,
				initialImages: options?.initialImages,
				initialModel: options?.initialModel,
				initialPermission: options?.initialPermission,
			});
		}
		return this.copilot.attachSurface(panelLike, cwd, branch, {
			sessionId: options?.nativeId,
			chat: options?.chat,
			initialDraft: options?.initialDraft,
			initialFiles: options?.initialFiles,
			initialImages: options?.initialImages,
			initialModel: options?.initialModel,
			initialPermission: options?.initialPermission,
			onNewChat: options?.onNewChat,
			onHistory: options?.onHistory ? () => options.onHistory!() : undefined,
		});
	}

	async openUnifiedHistory(cwd: string, target: 'sidebar' | 'editor', branch: string): Promise<void> {
		await this.onOpenHistory(cwd, target, branch);
	}

	async openNew(agent: ChatAgent, cwd: string, fallbackBranch: string, target: 'sidebar' | 'editor'): Promise<void> {
		if (this.onOpenNew) {
			await this.onOpenNew(agent, cwd, target);
			return;
		}
		await this.open(cwd, fallbackBranch, { agent, target });
	}

	remove(session: UnifiedChatSession): void {
		this.sessions.delete(session);
		this.onChange();
	}

	report(error: unknown): string {
		const text = message(error);
		this.log.error(text);
		return text;
	}

	dispose(): void {
		for (const session of [...this.sessions]) {
			session.panel.dispose();
		}
	}
}

export class UnifiedChatSession {
	closed = false;
	activeAgent: ChatAgent;
	private proxy!: ProxySurface;
	private driver!: ChatDriver;
	private latestDraftImages: DraftImage[] = [];
	private pendingAutoSend?: { text: string; images?: DraftImage[] };
	private launchSurfaceReady = false;
	private switching = false;

	constructor(
		private readonly gui: UnifiedGui,
		readonly panel: AgentPanel,
		readonly cwd: string,
		readonly branch: string,
		readonly number: number,
		initialAgent: ChatAgent,
		private readonly media: vscode.Uri,
		options?: UnifiedOpenOptions,
	) {
		this.activeAgent = initialAgent;
		this.latestDraftImages = options?.initialImages ?? [];
		if (options?.autoSendText !== undefined) {
			this.pendingAutoSend = { text: options.autoSendText, images: options.initialImages };
		}

		const chat = options?.chat ?? newChatIdentity(cwd, options?.nativeId);
		this.mountDriver(initialAgent, {
			nativeId: options?.nativeId ?? chat.nativeId,
			chat,
			restored: Boolean(options?.restored),
			initialDraft: options?.initialDraft ?? options?.autoSendText,
			initialFiles: options?.initialFiles,
			initialImages: options?.initialImages,
			initialModel: options?.initialModel,
			initialPermission: options?.initialPermission,
		});

		panel.serialize = () => ({ agent: this.activeAgent, chat: { ...this.driver.chat } });
		panel.render = () => this.renderHtml();
		panel.onDidChangeViewState(() => this.proxy.dispatchViewState());
		panel.onFile = file => this.proxy.dispatchFile(file);
		panel.onMessage(value => void this.handleMessage(value));
		panel.onDidDispose(() => {
			this.closed = true;
			this.proxy.detach();
			this.gui.remove(this);
		});

		panel.webview.html = this.renderHtml();
	}

	armAutoSend(): void {
		this.launchSurfaceReady = true;
		this.sendLaunchIntent();
	}

	private sendLaunchIntent(): void {
		if (this.closed || !this.launchSurfaceReady || !this.panel.isReady || !this.pendingAutoSend) return;
		const pending = this.pendingAutoSend;
		this.pendingAutoSend = undefined;
		void this.panel.webview.postMessage({ type: 'autoSend', ...pending });
	}

	nativeId(): string | undefined {
		return this.driver.nativeId();
	}

	hasConversation(): boolean {
		return this.driver.hasConversation();
	}

	async generateTitleNow(): Promise<string | undefined> {
		return this.driver.generateTitleNow?.();
	}

	async exportSessionData(): Promise<SessionExportData | undefined> {
		return this.driver.exportSessionData?.();
	}

	async renameInteractive(): Promise<string | undefined> {
		return this.driver.renameInteractive?.();
	}

	async applyTitle(name: string): Promise<void> {
		await this.driver.applyTitle?.(name);
	}

	private renderHtml(): string {
		return agentEditorHtml(this.panel.webview, this.media, this.branch, this.cwd, {
			sidebarId: this.panel.sidebarId,
			key: this.driver.chat.key,
			agent: agentDisplayName(this.activeAgent),
			agentId: this.activeAgent,
			files: true,
			model: true,
			mode: 'chat',
		});
	}

	private mountDriver(
		agent: ChatAgent,
		options?: {
			nativeId?: string;
			chat?: ChatIdentity;
			restored?: boolean;
			initialDraft?: string;
			initialFiles?: readonly string[];
			initialImages?: DraftImage[];
			initialModel?: ChatModel;
			initialPermission?: string;
		},
	): void {
		const proxy = new ProxySurface(
			this.panel,
			agent,
			(sourceAgent, value) => this.enrichOutgoingMessage(sourceAgent, value),
			(sourceAgent, name, working, meta) => {
				if (sourceAgent !== this.activeAgent) return;
				this.panel.updateSession(name, working, { ...meta, agentId: sourceAgent });
			},
		);
		this.proxy = proxy;
		this.driver = this.gui.attachBackend(agent, proxy, this.cwd, this.branch, {
			...options,
			onNewChat: () => {
				void this.gui.open(this.cwd, this.branch, {
					agent: this.activeAgent,
					target: this.panel.inSidebar ? 'sidebar' : 'editor',
				});
			},
			onHistory: () => this.gui.openUnifiedHistory(
				this.cwd,
				this.panel.inSidebar ? 'sidebar' : 'editor',
				this.branch,
			),
		});
	}

	private enrichOutgoingMessage(sourceAgent: ChatAgent, value: unknown): unknown {
		const msg = record(value);
		if (!msg || msg.type !== 'update') {
			return value;
		}
		const state = record(msg.state) ?? {};
		// Restored attachments arrive in the initial reset, not in a webview draftImages event.
		if (msg.reset && Array.isArray(msg.draftImages)) {
			this.latestDraftImages = msg.draftImages as DraftImage[];
		}
		const hasConversation = this.driver.hasConversation();
		return {
			...msg,
			state: {
				...state,
				agentId: sourceAgent,
				agentLabel: agentDisplayName(sourceAgent),
				availableAgents: this.gui.agentOptions(),
				hasConversation,
				canDropFiles: sourceAgent !== 'agy',
			},
		};
	}

	private async handleMessage(value: unknown): Promise<void> {
		const input = record(value);
		if (!input || this.closed) {
			return;
		}

		if (input.type === 'draftImages' && Array.isArray(input.images)) {
			this.latestDraftImages = input.images as DraftImage[];
		}

		switch (input.type) {
			case 'selectAgent': {
				const target = input.agent;
				if (target === 'codex' || target === 'agy' || target === 'copilot') {
					await this.switchAgent(target);
				}
				return;
			}
			case 'newChat': {
				const targetAgent: ChatAgent =
					input.agent === 'codex' || input.agent === 'agy' || input.agent === 'copilot'
						? input.agent
						: this.activeAgent;
				const targetCwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : this.cwd;
				const targetLocation = this.panel.inSidebar ? 'sidebar' : 'editor';
				try {
					if (targetCwd !== this.cwd) {
						await this.gui.openNew(targetAgent, targetCwd, path.basename(targetCwd), targetLocation);
					} else {
						await this.gui.open(this.cwd, this.branch, {
							agent: targetAgent,
							target: targetLocation,
						});
					}
				} catch (error) {
					const err = this.gui.report(error);
					void vscode.window.showErrorMessage(`Could not start a new chat. ${err}`);
				}
				return;
			}
			case 'history': {
				try {
					await this.gui.openUnifiedHistory(
						this.cwd,
						this.panel.inSidebar ? 'sidebar' : 'editor',
						this.branch,
					);
				} finally {
					if (!this.closed) {
						void this.panel.webview.postMessage({ type: 'historyDone' });
					}
				}
				return;
			}
			case 'ready': {
				this.proxy.dispatchMessage(value);
				this.sendLaunchIntent();
				return;
			}
			default: {
				this.proxy.dispatchMessage(value);
				return;
			}
		}
	}

	private async switchAgent(targetAgent: ChatAgent): Promise<void> {
		if (this.closed || this.switching || targetAgent === this.activeAgent) {
			void this.panel.webview.postMessage({ type: 'agentSwitchDone' });
			return;
		}
		this.switching = true;
		try {
			const hasConversation = this.driver.hasConversation();
			const snapshot = this.driver.handoffSnapshot();
			const currentDraft = snapshot.draft;

			if (!hasConversation) {
				// Pre-send: switch directly in place while keeping draft and attachments.
				const carriedFiles = snapshot.files;
				const carriedImages = this.latestDraftImages;
				const previousProxy = this.proxy;
				const previousAgent = this.activeAgent;
				this.activeAgent = targetAgent;
				try {
					this.mountDriver(targetAgent, {
						chat: newChatIdentity(this.cwd),
						initialDraft: currentDraft,
						initialFiles: carriedFiles,
						initialImages: carriedImages,
					});
				} catch (error) {
					this.proxy.detach();
					this.activeAgent = previousAgent;
					this.proxy = previousProxy;
					throw error;
				}
				previousProxy.detach();
				this.latestDraftImages = carriedImages;
				this.panel.setPresentation(
					`${agentDisplayName(targetAgent)} · ${this.branch} #${this.number}`,
					this.gui.iconFor(targetAgent),
				);
				this.panel.stateChanged();
				this.proxy.dispatchMessage({ type: 'ready' });
				return;
			}

			// Mid-conversation: require explicit confirmation, then create a new session with /handoff.
			const currentLabel = agentDisplayName(this.activeAgent);
			const targetLabel = agentDisplayName(targetAgent);
			const handoffBtn = `Handoff to ${targetLabel}`;
			const blankBtn = `New Blank ${targetLabel} Session`;
			const choice = await vscode.window.showInformationMessage(
				`Switch to ${targetLabel}?`,
				{
					modal: true,
					detail: `This session already has conversation history with ${currentLabel}. Confirm to create a new ${targetLabel} session and hand off context via /handoff. Your current ${currentLabel} session will remain open.`,
				},
				handoffBtn,
				blankBtn,
			);
			if (this.closed || !choice) {
				return;
			}

			const targetLocation = this.panel.inSidebar ? 'sidebar' : 'editor';
			if (choice === handoffBtn) {
				const ctx: HandoffContext = {
					...snapshot,
					draft: currentDraft,
					sourceAgent: this.activeAgent,
					targetAgent,
					cwd: this.cwd,
					branch: this.branch,
				};
				const handoffFilePath = await writeHandoffDocument(ctx);
				const prompt = buildHandoffPrompt(ctx, handoffFilePath);
				await this.gui.open(this.cwd, this.branch, {
					agent: targetAgent,
					target: targetLocation,
					initialDraft: prompt,
					initialFiles: snapshot.files,
				});
			} else if (choice === blankBtn) {
				await this.gui.open(this.cwd, this.branch, {
					agent: targetAgent,
					target: targetLocation,
				});
			}
		} catch (error) {
			const err = this.gui.report(error);
			void vscode.window.showErrorMessage(`Could not switch agent. ${err}`);
		} finally {
			this.switching = false;
			if (!this.closed) {
				void this.panel.webview.postMessage({ type: 'agentSwitchDone' });
			}
		}
	}
}
