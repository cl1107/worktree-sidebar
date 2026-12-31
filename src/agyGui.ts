import { restoreAgyImages } from './agyImages';
import { exportSessionToMarkdown, SessionExportData } from './sessionExport';
import { HistoryEntry, HistoryPage, historyTime } from './sessionHistory';
import { needsAutoTitle, sanitizeSessionTitle, SessionNamer } from './sessionNaming';
import { AgentDock, AgentPanel, Surface } from './agentPanel';
import { ChatDriver, HandoffMessage, HandoffSnapshot } from './handoff';
import { execFile } from 'node:child_process';
import * as path from 'node:path';
import { promisify } from 'node:util';
import * as vscode from 'vscode';
import { agyCompactCommand, agyContextUsage, agyFileSnapshots, ChatDiffs, ContextUsage, copySessionId, FileSnapshot, pickChatName } from './chatActions';
import { ChatDrafts, ChatIdentity, ChatModel, readChatModel, DraftImage, newChatIdentity, readDraftImages } from './chatDrafts';
import { WorktreeCompletion, filterChatCompletions } from './chatCompletion';
import { acpImageInput, chatImageDataUrl, hydrateUserRowImages, parseChatImages, readWorktreeChatImage } from './chatImages';
import { ChatQueue, QueuedPrompt } from './chatQueue';
import {
	ApprovalForm,
	ApprovalFormSubmission,
	elicitationApprovalView,
	readApprovalFormSubmission,
	resolveElicitationDecision,
	resolveElicitationSubmission,
} from './chatQuestions';
import { agyPermissionId, AgyOptions, AgyPermissionChoice, readAgyPermissionId } from './agyOptions';
import { formatEffortLabel, ModelPickerState } from './codexModel';
import { copyResponse, withFileReferences } from './chatComposer';
import { agentEditorHtml, openTranscriptLink } from './agentEditor';
import { ChatTurnActivity } from './chatTurnActivity';
import { agentIcon } from './agentIcons';
import { Row, string } from './codexTranscript';
import { available, canonical, contains } from './git';
import { NotificationSoundEvent, NotificationSoundNotifier, playNotificationSound } from './notificationSound';
import { message, record, RpcError, RpcId, ServerEvent, StdioRpc } from './stdioRpc';
import { directExecutable, Preset, SessionFocus } from './terminals';
import { WorktreeNode, worktreeName } from './tree';

const permissionPreference = 'agyGui.defaultPermission';
const modelPreference = 'agyGui.defaultModel';
const HISTORY_RPC_TIMEOUT_MS = 12_000;

type AgyPrompt = QueuedPrompt<{ files: string[]; images: DraftImage[] }>;

type Decision = { id: string; label: string };
type Approval = { key: string; title: string; detail: string; decisions: Decision[]; form?: ApprovalForm; kind?: 'question' };
type PendingApproval = { id: RpcId; kind: 'permission' | 'elicitation'; view: Approval; params?: Record<string, unknown> };

export class AgyGui implements vscode.Disposable {
	private readonly sessions = new Set<AgySession>();
	private readonly observedOptions = new Map<string, AgyOptions>();
	private readonly icon: ReturnType<typeof agentIcon>;
	private readonly media: vscode.Uri;
	namer?: SessionNamer;
	private onTitleChanged?: (cwd: string) => void;

	constructor(
		extension: vscode.Uri,
		private readonly version: string,
		private readonly log: vscode.LogOutputChannel,
		private readonly onChange: () => void,
		private readonly globalState: vscode.Memento,
		readonly drafts: ChatDrafts,
		readonly diffs: ChatDiffs,
		private readonly notifySound: NotificationSoundNotifier = playNotificationSound,
		private readonly dock?: AgentDock,
	) {
		this.icon = agentIcon(extension, 'agy');
		this.media = vscode.Uri.joinPath(extension, 'media');
	}

	notify(event: NotificationSoundEvent): void {
		this.notifySound(event);
	}

	setNamer(namer: SessionNamer, onTitleChanged?: (cwd: string) => void): void {
		this.namer = namer;
		this.onTitleChanged = onTitleChanged;
	}

	notifyTitleChanged(cwd: string): void {
		this.onTitleChanged?.(cwd);
	}

	async renameSessionTitle(cwd: string, sessionId: string, title: string): Promise<void> {
		const trimmed = title.trim();
		if (!trimmed) return;
		await this.drafts.rename('agy', { key: sessionId, cwd, nativeId: sessionId }, trimmed);
		const open = this.matching(cwd).find(session => session.sessionId === sessionId);
		if (open) {
			open.applyExternalTitle(trimmed);
			await this.drafts.rename('agy', open.chat, trimmed);
		}
		this.notifyTitleChanged(cwd);
	}

	closeSessionById(cwd: string, sessionId: string): ChatIdentity | undefined {
		const open = this.matching(cwd).find(session => session.sessionId === sessionId || session.chat.nativeId === sessionId);
		if (!open) return undefined;
		const chat = open.chat;
		open.panel.dispose(true);
		return chat;
	}

	async deleteSession(cwd: string, preset: Preset, sessionId: string): Promise<void> {
		const trimmed = sessionId.trim();
		if (!trimmed || trimmed.startsWith('-')) {
			throw new Error('Invalid Antigravity session ID.');
		}
		const openChat = this.closeSessionById(cwd, trimmed);
		const name = process.platform === 'win32' && !path.extname(preset.executable) ? preset.executable + '.exe' : preset.executable;
		const executable = await directExecutable(name);
		await promisify(execFile)(executable, ['conversations', 'clean', '--yes', trimmed], {
			cwd,
			timeout: 30000,
			env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
		});
		this.drafts.clearSession('agy', { key: trimmed, cwd, nativeId: trimmed });
		if (openChat) {
			this.drafts.clearSession('agy', openChat);
		}
		this.notifyTitleChanged(cwd);
	}

	private matching(cwd: string): AgySession[] {
		return [...this.sessions].filter(session => session.cwd === cwd).sort((a, b) => b.focused - a.focused);
	}

	count(node: WorktreeNode): number {
		return this.matching(node.location).length;
	}

	choices(node: WorktreeNode): SessionFocus[] {
		return this.matching(node.location).map(session => ({ label: session.panel.title, focus: () => session.focus() }));
	}

	inDirectory(location: string): boolean {
		return [...this.sessions].some(session => contains(location, session.cwd));
	}

	open(node: WorktreeNode, preset: Preset, fresh: boolean): void {
		const existing = fresh ? undefined : this.matching(node.location)[0];
		if (existing) {
			existing.focus();
		} else {
			this.create(node.location, worktreeName(node.entry), preset.executable);
		}
	}

	restore(panel: Surface, chat: ChatIdentity, branch: string, executable: string): void {
		const existing = chat.nativeId ? this.matching(chat.cwd).find(session => session.sessionId === chat.nativeId) : undefined;
		if (existing) {
			if ('onDidChangeViewState' in panel) {
				panel.dispose();
				existing.focus();
			} else {
				void this.dock?.show(existing.panel);
			}
			return;
		}
		this.create(chat.cwd, branch, executable, chat.nativeId, chat, panel);
	}

	private create(cwd: string, branch: string, executable: string, sessionId?: string,
		chat = newChatIdentity(cwd, sessionId), restored?: Surface): void {
		const number = 1 + Math.max(0, ...this.matching(cwd).map(session => session.number));
		const panel = new AgentPanel(cwd, 'worktreeSidebar.agyGui', `Antigravity · ${branch} #${number}`, {
			enableScripts: true,
			retainContextWhenHidden: true,
			localResourceRoots: [this.media],
		}, restored, this.dock);
		panel.iconPath = this.icon;
		panel.serialize = () => ({ agent: 'agy', chat: { ...chat } });
		panel.webview.options = { enableScripts: true, localResourceRoots: [this.media] };
		const preference = restored
			? this.drafts.panelPermission('agy', chat)
			: sessionId ? undefined : this.globalState.get(permissionPreference);
		const saved = record(preference);
		const full = saved?.action === 'full';
		const mode = saved?.action === 'option' ? string(saved.value) : undefined;
		const model = this.drafts.model('agy', chat)
			?? (sessionId ? undefined : readChatModel(this.globalState.get(modelPreference)));
		const session = new AgySession(this, panel, cwd, branch, executable, number, this.version, full, mode, chat, model, sessionId);
		if (model && !sessionId) {
			this.drafts.saveModel('agy', chat, model);
		}
		this.sessions.add(session);
		if (full || mode) {
			this.drafts.savePanelPermission('agy', chat, full ? { action: 'full' } : { action: 'option', value: mode });
		}
		panel.updateSession(undefined, false, { agentId: 'agy', nativeId: sessionId, isBlank: !sessionId });
		panel.render = () => agentEditorHtml(panel.webview, this.media, branch, cwd, { sidebarId: panel.sidebarId, key: chat.key, agent: 'Antigravity', model: true });
		panel.webview.html = panel.render();
		panel.stateChanged();
		this.onChange();
	}

	attachSurface(
		panel: AgentPanel,
		cwd: string,
		branch: string,
		executable: string,
		options?: {
			sessionId?: string;
			chat?: ChatIdentity;
			restored?: boolean;
			initialDraft?: string;
			initialFiles?: readonly string[];
			initialImages?: DraftImage[];
			initialModel?: ChatModel;
			initialPermission?: string;
		},
	): ChatDriver {
		const sessionId = options?.sessionId;
		const chat = options?.chat ?? newChatIdentity(cwd, sessionId);
		const number = 1 + Math.max(0, ...this.matching(cwd).map(session => session.number));
		const initialPermission = readAgyPermissionId(options?.initialPermission);
		if (options?.initialPermission !== undefined && !initialPermission) {
			throw new Error('Invalid Antigravity permission mode.');
		}
		const preference = initialPermission ?? (options?.restored
			? this.drafts.panelPermission('agy', chat)
			: sessionId ? undefined : this.globalState.get(permissionPreference));
		const saved = record(preference);
		const full = saved?.action === 'full';
		const mode = saved?.action === 'option' ? string(saved.value) : undefined;
		const model = options?.initialModel
			?? this.drafts.model('agy', chat)
			?? (sessionId ? undefined : readChatModel(this.globalState.get(modelPreference)));
		const session = new AgySession(this, panel, cwd, branch, executable, number, this.version, full, mode, chat, model, sessionId, initialPermission?.action === 'option');
		if (model && !sessionId) {
			this.drafts.saveModel('agy', chat, model);
		}
		this.sessions.add(session);
		if (full || (mode && initialPermission?.action !== 'option')) {
			this.drafts.savePanelPermission('agy', chat, full ? { action: 'full' } : { action: 'option', value: mode });
		}
		if (options?.initialDraft !== undefined || options?.initialFiles?.length || options?.initialImages?.length) {
			session.setInitialDraft(options.initialDraft ?? '', options.initialFiles, options.initialImages);
		}
		panel.updateSession(session.currentChatName(), false, {
			agentId: 'agy',
			nativeId: session.nativeId(),
			isBlank: !session.hasConversation(),
			waitingApproval: false,
		});
		this.onChange();
		return session;
	}

	defaultModelPreference(): ChatModel | undefined {
		return readChatModel(this.globalState.get(modelPreference));
	}

	defaultPermissionPreference(): string {
		const saved = record(this.globalState.get(permissionPreference));
		const choice = readAgyPermissionId(saved?.action === 'option' ? 'mode:' + (string(saved.value) ?? '') : saved?.action);
		return choice ? agyPermissionId(choice) : 'default';
	}

	observeOptions(cwd: string, options: AgyOptions): void {
		this.observedOptions.delete(cwd);
		this.observedOptions.set(cwd, options);
		if (this.observedOptions.size > 24) this.observedOptions.delete(this.observedOptions.keys().next().value!);
	}

	homeModelPicker(cwd: string, preference = this.defaultModelPreference()): ModelPickerState {
		const options = this.observedOptions.get(cwd);
		const models = options?.pickerOptions('model') ?? [];
		const efforts = options?.pickerOptions('thought_level') ?? [];
		return {
			loading: false,
			model: models.find(item => item.value === preference?.model) ?? options?.selected('model')
				?? (preference ? { value: preference.model, label: preference.model } : undefined),
			effort: efforts.find(item => item.value === preference?.effort) ?? options?.selected('thought_level'),
			models,
			efforts,
			effortLabel: 'Thinking level',
		};
	}

	homePermissionPicker(cwd?: string) {
		const options = (cwd ? this.observedOptions.get(cwd) : undefined) ?? new AgyOptions();
		const picker = options.permissionPicker(false, false, undefined, true);
		const preferred = this.defaultPermissionPreference();
		return { ...picker, selected: picker.options.some(item => item.value === preferred) ? preferred : picker.selected };
	}

	newChat(session: AgySession): void {
		const create = () => this.create(session.cwd, session.branch, session.executable);
		if (session.panel.inSidebar && this.dock) {
			void this.dock.open(create, 'sidebar');
		} else {
			create();
		}
	}

	rememberPermission(choice: AgyPermissionChoice): Thenable<void> {
		return this.globalState.update(permissionPreference, choice);
	}

	rememberModel(model: ChatModel): Thenable<void> {
		return this.globalState.update(modelPreference, model);
	}

	resume(source: AgySession, sessionId: string): void {
		const existing = this.matching(source.cwd).find(session => session.sessionId === sessionId);
		const target = source.panel.inSidebar ? 'sidebar' : undefined;
		if (existing) {
			if (target === 'sidebar' && this.dock && !existing.panel.inSidebar) {
				void this.dock.show(existing.panel);
			} else {
				existing.focus();
			}
		} else if (target === 'sidebar' && this.dock) {
			void this.dock.open(() => this.create(source.cwd, source.branch, source.executable, sessionId), 'sidebar');
		} else {
			this.create(source.cwd, source.branch, source.executable, sessionId);
		}
	}

	private liveListRpc(executable: string): StdioRpc | undefined {
		for (const session of this.sessions) {
			const rpc = session.liveListRpc(executable);
			if (rpc) return rpc;
		}
		return undefined;
	}

	async listSessions(rpc: StdioRpc, cwd?: string, timeoutMs = 30000, signal?: AbortSignal): Promise<HistoryEntry[]> {
		const items = new Map<string, HistoryEntry>();
		const cursors = new Set<string>();
		let cursor: string | undefined;
		do {
			signal?.throwIfAborted();
			const params: { cwd?: string; cursor?: string } = {};
			if (cwd) params.cwd = cwd;
			if (cursor) params.cursor = cursor;
			const result = record(await rpc.request('session/list', params, timeoutMs));
			signal?.throwIfAborted();
			if (!Array.isArray(result?.sessions)) {
				throw new Error('Antigravity returned an invalid session list.');
			}
			for (const value of result.sessions) {
				const session = record(value);
				const sessionId = string(session?.sessionId);
				const sessionCwd = string(session?.cwd);
				if (!sessionId || !sessionCwd) {
					throw new Error('Antigravity returned a session without an ID or working directory.');
				}
				const targetCwd = cwd ?? sessionCwd;
				const key = cwd ? sessionId : `${sessionCwd}\0${sessionId}`;
				if ((!cwd || sessionCwd === cwd) && !items.has(key)) {
					const updated = session?.updatedAt;
					if (updated != null && typeof updated !== 'string') {
						throw new Error('Antigravity returned an invalid session update time.');
					}
					const updatedAt = updated == null || updated === '0001-01-01T00:00:00Z'
						? undefined
						: Date.parse(updated);
					const validUpdatedAt = updatedAt !== undefined && Number.isFinite(updatedAt) ? updatedAt : undefined;
					const nativeTitle = string(session?.title)?.trim() || undefined;
					const localName = this.drafts.name('agy', { key: sessionId, cwd: targetCwd, nativeId: sessionId })?.trim() || undefined;
					const hasNativeName = Boolean(nativeTitle && !needsAutoTitle(nativeTitle));
					items.set(key, {
						sessionId,
						label: localName || (hasNativeName ? nativeTitle : sanitizeSessionTitle(nativeTitle)) || 'Untitled session',
						description: validUpdatedAt !== undefined ? historyTime(validUpdatedAt) : undefined,
						updatedAt: validUpdatedAt,
						agent: 'agy',
						cwd: targetCwd,
						hasNativeName,
						rawPreview: nativeTitle,
					});
				}
			}
			cursor = string(result.nextCursor);
			if (cursor && cursors.has(cursor)) {
				throw new Error('Antigravity repeated a session list cursor.');
			}
			if (cursor) {
				cursors.add(cursor);
			}
		} while (cursor);
		return [...items.values()];
	}

	private async queryHistory(preset: Preset, cwd?: string, signal?: AbortSignal): Promise<HistoryPage> {
		signal?.throwIfAborted();
		const shared = this.liveListRpc(preset.executable);
		if (shared) {
			try {
				return { items: await this.listSessions(shared, cwd, HISTORY_RPC_TIMEOUT_MS, signal) };
			} catch (error) {
				if (signal?.aborted) throw error;
				// Fall through to a dedicated ACP process if the shared session closed mid-query.
			}
		}
		const name = process.platform === 'win32' && !path.extname(preset.executable) ? preset.executable + '.exe' : preset.executable;
		const executable = await directExecutable(name);
		signal?.throwIfAborted();
		const rpc = new StdioRpc({
			executable, args: ['acp'], cwd: cwd ?? process.cwd(), label: 'Antigravity ACP', jsonrpc: '2.0',
			env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
		}, () => {}, () => {}, () => {});
		const cancel = () => rpc.close();
		signal?.addEventListener('abort', cancel);
		try {
			const init = record(await rpc.request('initialize', {
				protocolVersion: 1, clientInfo: { name: 'worktree_sidebar', title: 'Worktrees', version: this.version },
				clientCapabilities: {},
			}, HISTORY_RPC_TIMEOUT_MS));
			if (init?.protocolVersion !== 1) {
				throw new Error('Antigravity did not negotiate ACP v1.');
			}
			const capabilities = record(init.agentCapabilities);
			if (capabilities?.loadSession !== true || record(record(capabilities?.sessionCapabilities)?.list) === undefined) {
				throw new Error('This version of Antigravity ACP does not support listing and loading sessions.');
			}
			return { items: await this.listSessions(rpc, cwd, HISTORY_RPC_TIMEOUT_MS, signal) };
		} finally {
			signal?.removeEventListener('abort', cancel);
			rpc.close();
		}
	}

	async listHistory(cwd: string, preset: Preset, signal?: AbortSignal): Promise<HistoryPage> {
		return this.queryHistory(preset, cwd, signal);
	}

	async listAllHistory(preset: Preset, signal?: AbortSignal): Promise<HistoryPage> {
		return this.queryHistory(preset, undefined, signal);
	}

	async readHistorySession(
		cwd: string,
		branch: string,
		preset: Preset,
		sessionId: string,
		fallbackTitle?: string,
	): Promise<SessionExportData> {
		const open = this.matching(cwd).find(session => session.sessionId === sessionId);
		if (open) {
			return open.exportSessionData();
		}
		const name = process.platform === 'win32' && !path.extname(preset.executable) ? preset.executable + '.exe' : preset.executable;
		const executable = await directExecutable(name);
		const rows = new Map<string, Row>();
		let sequence = 0;
		let chunk: { kind: string; row: Row } | undefined;
		const appendChunk = (kind: string, text: string) => {
			if (chunk?.kind === kind) {
				chunk.row.text += text;
				return;
			}
			const label = kind === 'user_message_chunk' ? 'You' : kind === 'agent_thought_chunk' ? 'Reasoning' : 'Antigravity';
			const row: Row = { id: `message:${++sequence}`, label, text, folded: kind === 'agent_thought_chunk' };
			rows.set(row.id, row);
			chunk = { kind, row };
		};
		const rpc = new StdioRpc({
			executable, args: ['acp'], cwd, label: 'Antigravity ACP', jsonrpc: '2.0',
			env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
		}, event => {
			if (event.method !== 'session/update') return;
			if (string(event.params.sessionId) !== sessionId) return;
			const update = record(event.params.update);
			const kind = string(update?.sessionUpdate);
			if (!update || !kind) return;
			switch (kind) {
				case 'plan': {
					chunk = undefined;
					const entries = Array.isArray(update.entries) ? update.entries : [];
					const text = entries.flatMap(value => {
						const entry = record(value);
						return typeof entry?.content === 'string' ? [`${string(entry.status) ?? 'pending'} · ${entry.content}`] : [];
					}).join('\n');
					const row: Row = { id: `plan:${++sequence}`, label: 'Plan progress', text, folded: true };
					rows.set(row.id, row);
					break;
				}
				case 'user_message_chunk':
				case 'agent_message_chunk':
				case 'agent_thought_chunk': {
					const content = record(update.content);
					if (content?.type === 'image' && kind !== 'agent_thought_chunk') {
						chunk = undefined;
						try {
							const [image] = parseChatImages([content]);
							const row: Row = {
								id: `message:${++sequence}`,
								label: kind === 'user_message_chunk' ? 'You' : 'Antigravity',
								text: '',
								images: [chatImageDataUrl(image)],
							};
							rows.set(row.id, row);
						} catch {
							appendChunk(kind, '[Image unavailable]');
						}
					} else {
						const text = content?.type === 'text' ? string(content.text) : content?.type === 'image' ? '[Image]' : undefined;
						if (text) appendChunk(kind, text);
					}
					break;
				}
				case 'tool_call':
				case 'tool_call_update': {
					chunk = undefined;
					const tool = string(update.toolCallId);
					if (!tool) break;
					const rowId = `tool:${tool}`;
					const previous = rows.get(rowId);
					const detail = Array.isArray(update.content) ? update.content.map(value => {
						const block = record(value);
						const content = record(block?.content);
						if (block?.type === 'diff') return string(block.path);
						return content?.type === 'text' ? string(content.text) : undefined;
					}).filter(Boolean).join('\n').slice(0, 24000) : undefined;
					rows.set(rowId, {
						id: rowId,
						label: 'Tool',
						folded: true,
						activityKind: string(update.kind) ?? previous?.activityKind,
						text: string(update.title) ?? previous?.text ?? 'Tool call',
						status: string(update.status) ?? previous?.status ?? (kind === 'tool_call' ? 'pending' : undefined),
						detail: detail ?? previous?.detail,
					});
					break;
				}
			}
		}, () => {}, () => {});
		try {
			const init = record(await rpc.request('initialize', {
				protocolVersion: 1, clientInfo: { name: 'worktree_sidebar', title: 'Worktrees', version: this.version },
				clientCapabilities: {},
			}, 30000));
			if (init?.protocolVersion !== 1 || record(init.agentCapabilities)?.loadSession !== true) {
				throw new Error('This version of Antigravity ACP does not support loading sessions.');
			}
			await rpc.request('session/load', { cwd, mcpServers: [], sessionId }, 60000);
			try {
				restoreAgyImages(cwd, sessionId, rows.values());
			} catch {
				// Image restoration is optional for Markdown export.
			}
			const localName = this.drafts.name('agy', { key: sessionId, cwd, nativeId: sessionId })?.trim() || undefined;
			return {
				agent: 'agy',
				title: localName || fallbackTitle,
				branch,
				cwd,
				sessionId,
				rows: [...rows.values()],
			};
		} finally {
			rpc.close();
		}
	}

	async pickHistory(node: WorktreeNode, preset: Preset, target?: 'sidebar' | 'editor'): Promise<void> {
		const { items } = await this.listHistory(node.location, preset);
		const item = await this.pickSession(items, worktreeName(node.entry));
		if (item) await this.resumeHistory(node, preset, item.sessionId, target);
	}

	async pickSession(items: HistoryEntry[], branch: string, token?: vscode.CancellationToken) {
		if (!items.length) {
			void vscode.window.showInformationMessage(`No Antigravity history for ${branch}.`);
			return;
		}
		return vscode.window.showQuickPick(items.map(item => ({ ...item, detail: item.sessionId })), {
			title: `Antigravity History · ${branch}`,
			placeHolder: 'Search sessions in this worktree',
			matchOnDetail: true,
		}, token);
	}

	async resumeHistory(node: WorktreeNode, preset: Preset, sessionId: string, target?: 'sidebar' | 'editor'): Promise<void> {
		const cwd = node.location;
		const branch = worktreeName(node.entry);
		const existing = this.matching(cwd).find(session => session.sessionId === sessionId);
		if (existing) {
			if (target === 'sidebar' && this.dock && !existing.panel.inSidebar) {
				await this.dock.show(existing.panel);
			} else {
				existing.focus();
			}
		} else if (this.dock) {
			await this.dock.open(() => this.create(cwd, branch, preset.executable, sessionId), target);
		} else {
			this.create(cwd, branch, preset.executable, sessionId);
		}
	}

	remove(session: AgySession): void {
		this.sessions.delete(session);
		this.onChange();
	}

	report(error: unknown): string {
		const text = message(error);
		this.log.error(text);
		return text;
	}

	dispose(): void {
		for (const session of this.sessions) {
			session.panel.dispose();
		}
	}
}

class AgySession {
	private readonly cancellation = new vscode.CancellationTokenSource();
	private readonly rows = new Map<string, Row>();
	private readonly snapshots = new Map<string, FileSnapshot[]>();
	private readonly changed = new Set<Row>();
	private readonly deltas = new Map<string, { id: string; text?: string; detail?: string }>();
	private readonly approvals = new Map<string, PendingApproval>();
	private rpc?: StdioRpc;
	private options = new AgyOptions();
	private readonly references = new Set<string>();
	private openingUpdates?: { sessionId: string; update: Record<string, unknown> }[];
	private canLoad = false;
	private canImages?: boolean;
	private connectionRequest?: Promise<StdioRpc>;
	private attachmentRequest?: Promise<StdioRpc>;
	private canList = false;
	private attached = false;
	private loadingSession = false;
	private ready = false;
	private pendingFlush = false;
	private closed = false;
	private busy = false;
	private prompting = false;
	private stopping = false;
	private reset = true;
	private sequence = 0;
	private turnSequence = 0;
	private activeTurn?: string;
	private readonly activity = new ChatTurnActivity();
	private replayTurn?: string;
	private replayHasResponse = false;
	private chunk?: { kind: string; row: Row };
	private sent?: string;
	private draftText = '';
	private chatName?: string;
	private autoNamed = false;
	private autoNaming = false;
	private usage?: ContextUsage;
	private draftImages: DraftImage[];
	private draftImageKey?: string;
	private readonly completion: WorktreeCompletion;
	private readonly queue: ChatQueue<AgyPrompt['input']>;
	private draftPrompt?: AgyPrompt;
	private renderedDraftPrompt = false;
	private prewarming = false;
	private applyingModel = false;
	private choosingPermission = false;
	private showingChatActions = false;
	private pendingPermission?: AgyPermissionChoice;
	private pendingModel?: string;
	private pendingEffort?: string;
	private readonly answering = new Set<string>();
	private error?: string;
	private timer?: NodeJS.Timeout;
	private readonly resumed: boolean;
	focused = performance.now();

	constructor(
		private readonly gui: AgyGui,
		readonly panel: AgentPanel,
		readonly cwd: string,
		readonly branch: string,
		readonly executable: string,
		readonly number: number,
		private readonly version: string,
		private fullAccess: boolean,
		private initialMode: string | undefined,
		readonly chat: ChatIdentity,
		private selectedModel: ChatModel | undefined,
		public sessionId?: string,
		private readonly strictInitialPermission = false,
	) {
		this.resumed = Boolean(sessionId);
		this.completion = new WorktreeCompletion(cwd);
		this.queue = new ChatQueue(gui.drafts.queue('agy', chat), items => gui.drafts.saveQueue('agy', chat, items));
		this.draftImages = gui.drafts.getImages('agy', chat);
		this.draftImageKey = chat.nativeId;
		const draft = gui.drafts.get('agy', chat);
		this.draftText = draft?.text ?? '';
		this.chatName = gui.drafts.name('agy', chat);
		for (const file of draft?.files ?? []) {
			this.references.add(file);
		}
		panel.onDidDispose(() => {
			this.closed = true;
			this.cancellation.cancel();
			this.cancellation.dispose();
			clearTimeout(this.timer);
			this.rpc?.close();
			this.gui.remove(this);
		});
		panel.onDidChangeViewState(() => {
			if (panel.active) {
				this.focused = performance.now();
			}
			if (panel.visible !== false && this.ready && this.pendingFlush && !this.closed) {
				this.flushNow();
			}
		});
		panel.onFile = file => {
			this.references.add(path.relative(this.cwd, file));
			this.saveDraft();
			this.flushNow();
		};
		panel.onMessage((value: unknown) => this.receive(value));
	}

	nativeId(): string | undefined {
		return this.hasConversation() ? (this.sessionId ?? this.chat.nativeId) : undefined;
	}

	liveListRpc(executable: string): StdioRpc | undefined {
		return !this.closed && this.executable === executable && this.canList && this.rpc ? this.rpc : undefined;
	}

	currentChatName(): string | undefined {
		return this.chatName;
	}

	applyExternalTitle(name: string): void {
		if (this.closed) return;
		this.chatName = name;
		this.autoNamed = true;
		this.flushNow();
	}

	firstTurnTexts(): { userMessage?: string; assistantReply?: string } {
		let userMessage: string | undefined;
		let assistantReply: string | undefined;
		for (const row of this.rows.values()) {
			if (!row.text.trim()) continue;
			if (!userMessage && row.label === 'You') {
				userMessage = row.text.trim();
			} else if (!assistantReply && !row.folded && row.label !== 'You') {
				assistantReply = row.text.trim();
			}
			if (userMessage && assistantReply) break;
		}
		return { userMessage, assistantReply };
	}

	private async persistTitle(name: string): Promise<void> {
		const trimmed = name.trim();
		if (!trimmed || this.closed) return;
		await this.attach();
		if (this.closed) return;
		this.chatName = trimmed;
		this.autoNamed = true;
		await this.gui.drafts.rename('agy', this.chat, trimmed);
		this.gui.notifyTitleChanged(this.cwd);
		this.flushNow();
	}

	private triggerAutoName(): void {
		if (this.closed || this.resumed || this.autoNamed || this.autoNaming || this.chatName || !this.sessionId || !this.gui.namer) {
			return;
		}
		const { userMessage, assistantReply } = this.firstTurnTexts();
		if (!userMessage && !assistantReply) {
			return;
		}
		this.autoNaming = true;
		void this.gui.namer.generateAutoTitle({
			userMessage,
			assistantReply,
			branch: this.branch,
			files: [...this.references],
		}).then(async result => {
			if (!result?.title || this.closed || this.chatName || !this.sessionId) {
				return;
			}
			this.autoNamed = true;
			await this.persistTitle(result.title);
		}).catch(error => {
			this.gui.report(error);
		}).finally(() => {
			this.autoNaming = false;
		});
	}

	async generateTitleNow(): Promise<string | undefined> {
		if (this.closed || !this.gui.namer) {
			return undefined;
		}
		const { userMessage, assistantReply } = this.firstTurnTexts();
		if (!userMessage && !assistantReply) {
			void vscode.window.showInformationMessage('Send a message first to generate a session title.');
			return undefined;
		}
		const result = await vscode.window.withProgress(
			{ location: vscode.ProgressLocation.Notification, title: 'Generating session title…', cancellable: true },
			async (_progress, token) => {
				const controller = new AbortController();
				const sub = token.onCancellationRequested(() => controller.abort());
				try {
					return await this.gui.namer!.generateTitle({
						userMessage,
						assistantReply,
						branch: this.branch,
						files: [...this.references],
					}, { signal: controller.signal });
				} finally {
					sub.dispose();
				}
			},
		);
		if (result.title && !this.closed) {
			await this.persistTitle(result.title);
			return result.title;
		}
		return undefined;
	}

	async renameInteractive(): Promise<string | undefined> {
		const name = await pickChatName(this.chatName ?? '', this.cancellation.token);
		if (name && !this.closed) {
			await this.persistTitle(name);
			return name;
		}
		return undefined;
	}

	async applyTitle(name: string): Promise<void> {
		await this.persistTitle(name);
	}

	hasConversation(): boolean {
		return Boolean(this.resumed || this.prompting || this.rows.size > 0 || this.queue.view().length > 0);
	}

	setInitialDraft(text: string, files?: readonly string[], images?: DraftImage[]): void {
		this.draftText = text;
		if (files?.length) {
			for (const file of files) {
				const relative = path.isAbsolute(file) ? path.relative(this.cwd, file) : file;
				if (relative) {
					this.references.add(relative);
				}
			}
		}
		if (images?.length) {
			this.draftImages = [...images];
			this.gui.drafts.saveImages('agy', this.chat, this.draftImages);
		}
		this.saveDraft();
		this.reset = true;
	}

	addFiles(files: readonly string[]): void {
		for (const file of files) {
			const relative = path.isAbsolute(file) ? path.relative(this.cwd, file) : file;
			if (relative) {
				this.references.add(relative);
			}
		}
		this.saveDraft();
		this.flushNow();
	}

	handoffSnapshot(): HandoffSnapshot {
		const messages: HandoffMessage[] = [];
		for (const row of this.rows.values()) {
			if (row.label === 'You') {
				messages.push({ role: 'user', text: row.text });
			} else if (row.folded) {
				if (row.label !== 'Reasoning' && row.text.trim()) {
					messages.push({ role: 'tool', label: row.label, text: row.text });
				}
			} else if (row.text.trim()) {
				messages.push({ role: 'assistant', label: row.label, text: row.text });
			}
		}
		return {
			title: this.chatName,
			nativeId: this.nativeId(),
			files: [...this.references],
			draft: this.draftText,
			messages,
		};
	}

	async exportSessionData(): Promise<SessionExportData> {
		return {
			agent: 'agy',
			title: this.chatName,
			branch: this.branch,
			cwd: this.cwd,
			sessionId: this.nativeId(),
			rows: [...this.rows.values()],
		};
	}

	focus(): void {
		this.focused = performance.now();
		this.panel.reveal();
	}

	private async verifyDirectory(): Promise<void> {
		if (!await available(this.cwd) || await canonical(this.cwd) !== this.cwd) {
			throw new Error('The Antigravity worktree directory changed or is unavailable. Reopen it from Worktrees.');
		}
	}

	private connect(): Promise<StdioRpc> {
		this.connectionRequest ??= this.openConnection().finally(() => { this.connectionRequest = undefined; });
		return this.connectionRequest;
	}

	private async openConnection(): Promise<StdioRpc> {
		if (this.rpc) {
			return this.rpc;
		}
		await this.verifyDirectory();
		const name = process.platform === 'win32' && !path.extname(this.executable) ? this.executable + '.exe' : this.executable;
		const executable = await directExecutable(name);
		if (this.closed) {
			throw new Error('The Antigravity editor has closed.');
		}
		const rpc = new StdioRpc({
			executable, args: this.fullAccess ? ['acp', '--dangerously-skip-permissions'] : ['acp'], cwd: this.cwd, label: 'Antigravity ACP', jsonrpc: '2.0',
			env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
		}, event => this.event(rpc, event), error => {
			if (this.rpc !== rpc) {
				return;
			}
			this.rpc = undefined;
			this.attached = false;
			this.options = new AgyOptions();
			this.approvals.clear();
			if (!this.closed) {
				this.error = this.gui.report(error);
				this.schedule();
			}
		}, () => {
			// ACP stderr can contain sign-in details. Surface protocol and process errors instead.
		});
		this.rpc = rpc;
		try {
			const result = record(await rpc.request('initialize', {
				protocolVersion: 1, clientInfo: { name: 'worktree_sidebar', title: 'Worktrees', version: this.version },
				clientCapabilities: { elicitation: { form: {}, url: {} } },
			}));
			if (result?.protocolVersion !== 1) {
				throw new Error('Antigravity did not negotiate ACP v1.');
			}
			const capabilities = record(result.agentCapabilities);
			this.canLoad = capabilities?.loadSession === true;
			this.canImages = record(capabilities?.promptCapabilities)?.image === true;
			this.canList = record(record(capabilities?.sessionCapabilities)?.list) !== undefined;
			return rpc;
		} catch (error) {
			rpc.close(new Error(message(error)));
			throw error;
		}
	}

	private attach(): Promise<StdioRpc> {
		this.attachmentRequest ??= this.attachSession().finally(() => { this.attachmentRequest = undefined; });
		return this.attachmentRequest;
	}

	private async attachSession(): Promise<StdioRpc> {
		const rpc = await this.connect();
		if (this.attached) {
			return rpc;
		}
		const sessionId = this.sessionId;
		const params = { cwd: this.cwd, mcpServers: [] };
		try {
			if (sessionId) {
				if (!this.canLoad) {
					throw new Error('This version of Antigravity ACP does not support loading sessions.');
				}
				this.rows.clear();
				this.activity.clear();
				this.replayTurn = undefined;
				this.replayHasResponse = false;
				this.snapshots.clear();
				this.changed.clear();
				this.deltas.clear();
				this.chunk = undefined;
				this.reset = true;
				this.loadingSession = true;
				this.options.adopt(await rpc.request('session/load', { ...params, sessionId }, 60000));
				try {
					for (const row of restoreAgyImages(this.cwd, sessionId, this.rows.values())) {
						this.changed.add(row);
					}
				} catch (error) {
					this.error = this.gui.report('Could not restore Antigravity images: ' + message(error));
				}
				for (const row of await hydrateUserRowImages(this.rows.values())) {
					this.changed.add(row);
				}
				if (this.replayTurn) {
					this.activity.load(this.replayTurn, 'completed');
				}
			} else {
				this.openingUpdates = [];
				const result = record(await rpc.request('session/new', params, 60000));
				this.sessionId = string(result?.sessionId);
				if (!this.sessionId) {
					throw new Error('Antigravity did not return a session ID.');
				}
				this.chat.nativeId = this.sessionId;
				this.panel.stateChanged();
				this.saveDraft();
				this.options.adopt(result);
				for (const event of this.openingUpdates) {
					if (event.sessionId === this.sessionId) {
						this.options.update(event.update);
					}
				}
			}
			const mode = this.initialMode;
			if (mode && this.sessionId) {
				this.initialMode = undefined;
				if (this.options.offers('mode', mode)) {
					await this.options.apply('mode', mode, this.sessionId, rpc);
					if (this.strictInitialPermission) {
						this.gui.drafts.savePanelPermission('agy', this.chat, { action: 'option', value: mode });
					}
				} else if (this.strictInitialPermission) {
					throw new Error('Antigravity no longer offers the selected permission mode. Review the mode before sending again.');
				} else {
					void vscode.window.showWarningMessage('Antigravity does not offer your saved permission mode. This session uses the available default.');
				}
			}
			const selected = this.selectedModel;
			if (selected && this.sessionId) {
				if (this.options.offers('model', selected.model)) {
					await this.options.apply('model', selected.model, this.sessionId, rpc);
					if (selected.effort && this.options.offers('thought_level', selected.effort)) {
						await this.options.apply('thought_level', selected.effort, this.sessionId, rpc);
					}
				}
				this.gui.drafts.saveModel('agy', this.chat, selected);
			}
		} catch (error) {
			rpc.close(new Error(message(error)));
			throw error;
		} finally {
			this.loadingSession = false;
			this.openingUpdates = undefined;
		}
		this.chunk = undefined;
		this.attached = true;
		return rpc;
	}

	private async history(): Promise<void> {
		const rpc = await this.connect();
		if (!this.canList || !this.canLoad) {
			throw new Error('This version of Antigravity ACP does not support listing and loading sessions.');
		}
		const items = await this.gui.listSessions(rpc, this.cwd);
		if (this.closed) return;
		const item = await this.gui.pickSession(items, this.branch, this.cancellation.token);
		if (item && !this.closed) {
			this.gui.resume(this, item.sessionId);
		}
	}

	private async commandCompletions() {
		await this.attach();
		const commands = await this.options.availableCommands();
		return commands.map(command => ({ kind: 'command' as const, id: command.value, label: command.label, detail: command.detail }));
	}

	private parseImages(value: unknown): DraftImage[] | undefined {
		try {
			return readDraftImages(value);
		} catch (error) {
			this.error = this.gui.report(error);
			this.schedule();
		}
	}

	private async complete(input: Record<string, unknown>): Promise<void> {
		const request = string(input.request);
		if (!request || this.closed) {
			return;
		}
		const search = input.type === 'completionSearch';
		try {
			await this.verifyDirectory();
			if (search) {
				const query = (string(input.query) ?? '').slice(0, 240);
				const items = input.kind === 'reference' ? await this.completion.search(query) : filterChatCompletions(await this.commandCompletions(), query);
				void this.panel.webview.postMessage({ type: 'completionResults', request, items });
				return;
			}
			const id = string(input.id);
			let inserted: string | undefined;
			if (id && (input.kind === 'file' || input.kind === 'directory' || input.kind === 'symbol')) {
				const symbol = input.kind === 'symbol' ? await this.completion.resolveSymbol(id) : undefined;
				const file = input.kind === 'symbol' ? symbol?.file : await this.completion.resolve(input.kind, id);
				if (file && !this.closed) {
					this.references.add(path.relative(this.cwd, file));
					this.saveDraft();
					this.schedule();
					this.completion.remember(id);
					inserted = symbol?.label ?? '';
				}
			} else if (id) {
				const command = (await this.commandCompletions()).find(candidate => candidate.id === id);
				if (command && !this.closed) {
					inserted = '/' + command.id + ' ';
				}
			}
			void this.panel.webview.postMessage({ type: 'completionSelected', request, inserted });
		} catch (error) {
			const text = this.gui.report(error);
			void this.panel.webview.postMessage(search
				? { type: 'completionResults', request, error: text }
				: { type: 'completionSelected', request });
			if (!search) {
				this.error = text;
				this.schedule();
			}
		}
	}

	private saveDraft(): void {
		if (this.chat.nativeId !== this.draftImageKey && this.draftImages.length) {
			this.gui.drafts.saveImages('agy', this.chat, this.draftImages);
		}
		this.draftImageKey = this.chat.nativeId;
		this.gui.drafts.save('agy', this.chat, this.draftText, [...this.references], this.draftImages.length > 0);
	}

	private receive(value: unknown): void {
		const input = record(value);
		switch (input?.type) {
			case 'newChat':
				this.gui.newChat(this);
				break;
			case 'copyResponse':
				copyResponse(input.text);
				break;
			case 'removeFile':
				if (typeof input.relative === 'string' && this.references.delete(input.relative)) {
					this.saveDraft();
					this.flushNow();
				}
				break;
			case 'openLink':
				void openTranscriptLink(input.href, this.cwd);
				break;
			case 'completionSearch':
			case 'completionSelect':
				void this.complete(input);
				break;
			case 'readChatImage': {
				const request = string(input.request);
				if (request) {
					void readWorktreeChatImage(this.cwd, input.source).then(src => {
						void this.panel.webview.postMessage({ type: 'chatImage', request, src });
					});
				}
				break;
			}
			case 'draftImages': {
				try {
					this.draftImages = readDraftImages(input.images);
					this.gui.drafts.saveImages('agy', this.chat, this.draftImages);
					this.saveDraft();
				} catch (error) {
					this.error = this.gui.report(error);
					this.schedule();
				}
				break;
			}
			case 'draft':
				if (typeof input.text === 'string' && input.text.length <= 200000) {
					this.draftText = input.text;
					this.saveDraft();
				}
				break;
			case 'ready':
				this.queue.cancelEdits();
				this.ready = true;
				this.reset = true;
				if (this.sessionId && !this.attached && !this.error) {
					this.run(async () => { await this.attach(); });
				} else {
					if (!this.sessionId && !this.prewarming && !this.error) {
						this.prewarming = true;
						void this.attach().catch(error => {
							if (!this.closed && !this.busy && !this.error) {
								this.error = this.gui.report(error);
							}
						}).finally(() => {
							this.prewarming = false;
							this.schedule();
						});
					}
					this.flushNow();
				}
				this.drainQueue();
				break;
			case 'permissions':
				// Older webviews may request the current catalog; never open a native picker.
				this.flushNow();
				void this.panel.webview.postMessage({ type: 'permissionsDone' });
				break;
			case 'selectPermission': {
				const choice = readAgyPermissionId(input.permission);
				const valid = choice && (choice.action !== 'full' || input.confirmed === true)
					&& (choice.action !== 'default' || this.options.pickerOptions('mode').length === 0)
					&& (choice.action !== 'option' || this.options.offers('mode', choice.value));
				if (!valid || this.choosingPermission || this.closed || this.stopping
					|| (!this.prompting && (this.busy || this.prewarming || this.approvals.size))) {
					if (!this.closed) void this.panel.webview.postMessage({ type: 'permissionsDone' });
					break;
				}
				if (this.prompting) {
					this.pendingPermission = choice;
					this.flushNow();
					void this.panel.webview.postMessage({ type: 'permissionsDone' });
				} else {
					this.run(async () => {
						this.choosingPermission = true;
						this.flushNow();
						try {
							await this.applyPermission(choice, await this.attach());
						} finally {
							this.choosingPermission = false;
							if (!this.closed) void this.panel.webview.postMessage({ type: 'permissionsDone' });
						}
					});
				}
				break;
			}
			case 'loadModels':
				if (!this.attached && !this.busy && !this.prewarming && !this.closed) {
					this.prewarming = true;
					void this.attach().catch(error => {
						if (!this.closed && !this.busy) {
							this.error = this.gui.report(error);
						}
					}).finally(() => {
						this.prewarming = false;
						this.schedule();
					});
					this.schedule();
				}
				break;
			case 'selectModel': {
				const model = string(input.model);
				if (!model || this.closed) {
					break;
				}
				if (this.prompting && !this.stopping) {
					this.stageModelOption('model', model);
				} else if (!this.busy && !this.approvals.size) {
					this.run(() => this.applyModelOption('model', model));
				}
				break;
			}
			case 'selectEffort': {
				const effort = string(input.effort);
				if (!effort || this.closed) {
					break;
				}
				if (this.prompting && !this.stopping) {
					this.stageModelOption('thought_level', effort);
				} else if (!this.busy && !this.approvals.size) {
					this.run(() => this.applyModelOption('thought_level', effort));
				}
				break;
			}
			case 'model':
				this.run(async () => {
					if (await this.chooseModelOption('model') && this.options.label('thought_level')) {
						await this.chooseModelOption('thought_level');
					}
				});
				break;
			case 'history':
				this.run(() => this.history());
				break;
			case 'chatActions':
				if (!this.closed && !this.showingChatActions) {
					void this.chatActions();
				}
				break;
			case 'openDiff': {
				const id = string(input.id);
				if (id) {
					void this.openDiff(id).catch(error => {
						this.error = this.gui.report(error);
						this.schedule();
					});
				}
				break;
			}
			case 'queue':
				if (this.queue.change(input)) {
					if (input.action === 'retry') {
						this.error = undefined;
					}
					this.flushNow();
					this.drainQueue();
				}
				break;
			case 'send': {
				const text = string(input.text);
				const id = string(input.submission);
				const images = this.parseImages(input.images);
				if (!id || this.closed) {
					break;
				}
				if (!images || text === undefined || (!text.trim() && !images.length)) {
					this.rejectSubmission(id);
					break;
				}
				const item = { id, text, input: { files: [...this.references], images } };
				if (this.prompting && !this.stopping) {
					if (this.queue.add(item)) {
						this.acceptPrompt(item);
					} else {
						this.error = 'The message could not be queued. Remove a queued message and try again.';
					}
					this.flushNow();
				} else if (!this.approvals.size && !this.stopping) {
					if (!this.run(() => this.prompt(item, true))) {
						this.rejectSubmission(id);
					}
				} else {
					this.rejectSubmission(id);
				}
				break;
			}
			case 'stop':
				if (this.prompting && !this.stopping) {
					try {
						const rpc = this.rpc;
						if (rpc) {
							rpc.notify('session/cancel', { sessionId: this.sessionId });
							this.stopping = true;
							this.cancelApprovals(rpc);
						}
					} catch (error) {
						this.error = this.gui.report(error);
					}
					this.flushNow();
				}
				break;
			case 'approve': {
				const key = string(input.key);
				const decision = string(input.decision);
				const approval = key ? this.approvals.get(key) : undefined;
				const submission = approval?.view.form ? readApprovalFormSubmission(input.submission) : undefined;
				if (key && approval?.view.form && input.submission !== undefined && !submission) {
					void this.panel.webview.postMessage({ type: 'approvalReset', key, error: 'The answer could not be read. Please try again.' });
					break;
				}
				if (this.rpc && key && decision && approval
					&& (submission || approval.view.decisions.some(option => option.id === decision))) {
					if (approval.kind === 'elicitation') {
						void this.answerElicitation(this.rpc, key, approval, decision, submission).catch(error => {
							this.error = this.gui.report(error);
							this.schedule();
						});
					} else {
						try {
							this.rpc.reply(approval.id, { outcome: { outcome: 'selected', optionId: decision } });
							this.approvals.delete(key);
						} catch (error) {
							this.error = this.gui.report(error);
						}
						this.flushNow();
					}
				}
				break;
			}
		}
	}

	private async openDiff(id: string): Promise<void> {
		const changes = this.snapshots.get(id);
		if (changes?.length) {
			await this.gui.diffs.openSnapshots(this.cwd, changes);
		}
	}

	private async chatActions(): Promise<void> {
		this.showingChatActions = true;
		try {
			const busy = this.busy || this.prompting || this.approvals.size > 0;
			const nativeId = this.nativeId() ?? this.sessionId ?? this.chat.nativeId;
			const choices = [
				'Copy session ID',
				'Rename chat',
				'Generate title with AI',
				'Export to Markdown',
				...(!busy && this.sessionId ? ['Compact context'] : []),
				'View worktree diff',
				...(nativeId ? ['Archive chat', 'Delete chat'] : []),
			];
			const choice = await vscode.window.showQuickPick(choices,
				{ title: 'Antigravity Chat' }, this.cancellation.token);
			if (!choice || this.closed) {
				return;
			}
			if (choice === 'Copy session ID') {
				await copySessionId(nativeId);
			} else if (choice === 'Archive chat' && nativeId) {
				await vscode.commands.executeCommand('worktreeSidebar.archiveSession', { agent: 'agy', cwd: this.cwd, nativeId });
			} else if (choice === 'Delete chat' && nativeId) {
				await vscode.commands.executeCommand('worktreeSidebar.deleteSession', { agent: 'agy', cwd: this.cwd, nativeId });
			} else if (choice === 'Export to Markdown') {
				await exportSessionToMarkdown(() => this.exportSessionData(), this.cancellation.token);
			} else if (choice === 'View worktree diff') {
				await this.verifyDirectory();
				await this.gui.diffs.openWorktree(this.cwd);
			} else if (choice === 'Rename chat') {
				await this.renameInteractive();
			} else if (choice === 'Generate title with AI') {
				await this.generateTitleNow();
			} else if (choice === 'Compact context' && this.sessionId && !this.approvals.size && !this.prompting) {
				this.run(() => this.prompt({ id: '', text: agyCompactCommand, input: { files: [], images: [] } }, false));
			}
		} catch (error) {
			if (!this.closed) {
				void vscode.window.showErrorMessage(this.gui.report(error));
			}
		} finally {
			this.showingChatActions = false;
		}
	}

	private async applyPermission(choice: AgyPermissionChoice, rpc: StdioRpc): Promise<StdioRpc> {
		if (this.closed || this.approvals.size || !this.sessionId) return rpc;
		if (choice.action === 'option' && !this.options.offers('mode', choice.value)) {
			throw new Error('Antigravity no longer offers the selected permission mode.');
		}
		const full = choice.action === 'full';
		if (full !== this.fullAccess) {
			const previous = this.fullAccess;
			this.rpc = undefined;
			this.attached = false;
			this.options = new AgyOptions();
			rpc.close();
			this.fullAccess = full;
			try {
				rpc = await this.attach();
			} catch (error) {
				this.fullAccess = previous;
				throw error;
			}
		}
		if (choice.action === 'option' && !this.closed) {
			await this.options.apply('mode', choice.value, this.sessionId, rpc);
		}
		if (!this.closed) {
			this.gui.drafts.savePanelPermission('agy', this.chat, choice);
			await this.gui.rememberPermission(choice);
		}
		return rpc;
	}

	private stageModelOption(category: 'model' | 'thought_level', value: string): void {
		if (!this.options.offers(category, value)) {
			return;
		}
		if (category === 'model') {
			this.pendingModel = value;
		} else {
			this.pendingEffort = value;
		}
		const model = this.pendingModel ?? this.options.current('model') ?? this.selectedModel?.model;
		if (model) {
			const selection = { model, effort: this.pendingEffort ?? this.options.current('thought_level') ?? this.selectedModel?.effort };
			this.selectedModel = selection;
			this.gui.drafts.saveModel('agy', this.chat, selection);
			void this.gui.rememberModel(selection).then(undefined, error => this.gui.report(error));
		}
		this.flushNow();
	}

	private hasPendingSettings(): boolean {
		return this.pendingPermission !== undefined || this.pendingModel !== undefined || this.pendingEffort !== undefined;
	}

	private async flushPendingSettings(): Promise<void> {
		if (this.closed || !this.hasPendingSettings()) {
			return;
		}
		const permission = this.pendingPermission;
		const model = this.pendingModel;
		const effort = this.pendingEffort;
		this.pendingPermission = undefined;
		this.pendingModel = undefined;
		this.pendingEffort = undefined;

		let rpc = await this.attach();
		if (this.closed || !this.sessionId) {
			return;
		}

		if (permission) rpc = await this.applyPermission(permission, rpc);

		if ((model !== undefined || effort !== undefined) && this.sessionId && !this.closed) {
			this.applyingModel = true;
			this.schedule();
			try {
				if (model !== undefined && this.options.offers('model', model)) {
					await this.options.apply('model', model, this.sessionId, rpc);
				}
				if (effort !== undefined && this.options.offers('thought_level', effort)) {
					await this.options.apply('thought_level', effort, this.sessionId, rpc);
				}
				const currentModel = this.options.current('model');
				if (currentModel && !this.closed) {
					const selection = { model: currentModel, effort: this.options.current('thought_level') };
					this.selectedModel = selection;
					this.gui.drafts.saveModel('agy', this.chat, selection);
					await this.gui.rememberModel(selection);
				}
			} finally {
				this.applyingModel = false;
				this.schedule();
			}
		}
	}

	private async applyModelOption(category: 'model' | 'thought_level', value: string): Promise<void> {
		this.applyingModel = true;
		this.schedule();
		try {
			const rpc = await this.attach();
			if (!this.sessionId || this.closed) {
				return;
			}
			await this.options.apply(category, value, this.sessionId, rpc);
			const model = this.options.current('model');
			if (model) {
				const selection = { model, effort: this.options.current('thought_level') };
				this.selectedModel = selection;
				this.gui.drafts.saveModel('agy', this.chat, selection);
				await this.gui.rememberModel(selection);
			}
		} finally {
			this.applyingModel = false;
			this.schedule();
		}
	}

	private async chooseModelOption(category: 'model' | 'thought_level'): Promise<boolean> {
		const rpc = await this.attach();
		const choice = await this.options.pick(category, this.cancellation.token);
		if (choice?.action !== 'option' || !this.sessionId || this.closed) {
			return false;
		}
		await this.options.apply(category, choice.value, this.sessionId, rpc);
		const model = this.options.current('model');
		if (model) {
			const selection = { model, effort: this.options.current('thought_level') };
			this.selectedModel = selection;
			this.gui.drafts.saveModel('agy', this.chat, selection);
			await this.gui.rememberModel(selection);
		}
		return true;
	}

	private rejectSubmission(id: string): void {
		if (this.closed) {
			return;
		}
		void this.panel.webview.postMessage({ type: 'sendRejected', submission: id });
		this.flushNow();
	}

	private run(action: () => Promise<void>): boolean {
		if (this.busy || this.closed) {
			return false;
		}
		this.error = undefined;
		this.busy = true;
		this.flushNow();
		void action().catch(error => {
			if (!this.closed) {
				this.queue.pause();
				this.error = this.gui.report(error instanceof RpcError && error.code === -32000
					? new Error('Antigravity authentication required. Sign in with agy acp --login in a terminal.')
					: error);
			}
		}).finally(() => {
			this.busy = false;
			this.flushNow();
			this.drainQueue();
		});
		return true;
	}

	private acceptPrompt(item: AgyPrompt): void {
		this.sent = item.id;
		if (this.draftText === item.text) {
			this.draftText = '';
		}
		if (item.input.images.length && this.draftImages.length) {
			const sent = new Set(item.input.images.map(image => image.id));
			this.draftImages = this.draftImages.filter(image => !sent.has(image.id));
			this.gui.drafts.saveImages('agy', this.chat, this.draftImages);
		}
		for (const file of item.input.files) {
			this.references.delete(file);
		}
		this.saveDraft();
	}

	private drainQueue(): void {
		if (this.closed || this.busy || this.choosingPermission || this.approvals.size) {
			return;
		}
		if (!this.error && this.hasPendingSettings()) {
			this.run(() => this.flushPendingSettings());
			return;
		}
		const item = this.queue.next();
		if (item) {
			this.run(async () => {
				try {
					await this.prompt(item, false);
				} catch (error) {
					this.queue.fail(item);
					throw error;
				}
			});
		}
	}

	private acknowledgeDraftPrompt(echoed: boolean): void {
		const item = this.draftPrompt;
		if (!item) {
			return;
		}
		this.draftPrompt = undefined;
		this.acceptPrompt(item);
		if (!echoed) {
			this.renderedDraftPrompt = true;
			this.upsert({
				id: 'message:' + ++this.sequence,
				label: 'You',
				text: withFileReferences(item.text, item.input.files),
				images: item.input.images.map(chatImageDataUrl),
			});
		}
		this.schedule();
	}

	private async prompt(item: AgyPrompt, draft: boolean): Promise<void> {
		await this.verifyDirectory();
		let rpc = await this.attach();
		if (this.closed) {
			return;
		}
		if (this.hasPendingSettings()) {
			await this.flushPendingSettings();
			if (this.closed) {
				return;
			}
			rpc = await this.attach();
			if (this.closed) {
				return;
			}
		}
		if (item.input.images.length && !this.canImages) {
			throw new Error('This Antigravity session does not accept images.');
		}
		this.prompting = true;
		const turnId = 'prompt:' + ++this.turnSequence;
		this.activeTurn = turnId;
		this.activity.start(turnId);
		this.draftPrompt = draft ? item : undefined;
		this.renderedDraftPrompt = false;
		this.chunk = undefined;
		this.flushNow();
		let outcome = 'failed';
		try {
			const text = withFileReferences(item.text, item.input.files);
			const response = record(await rpc.request('session/prompt', {
				sessionId: this.sessionId, prompt: [...(text ? [{ type: 'text', text }] : []), ...item.input.images.map(acpImageInput)],
			}, null));
			const stopReason = string(response?.stopReason);
			if (!stopReason) {
				throw new Error('Antigravity returned an invalid prompt response.');
			}
			outcome = stopReason === 'cancelled' ? 'interrupted' : 'completed';
			this.acknowledgeDraftPrompt(false);
			if (!this.closed && !this.stopping && stopReason !== 'cancelled' && !this.queue.hasReady()) {
				this.gui.notify('completed');
			}
			if (!this.closed && !this.stopping && outcome === 'completed') {
				this.triggerAutoName();
			}
		} finally {
			this.activity.finish(turnId, this.stopping ? 'interrupted' : outcome);
			this.activeTurn = undefined;
			this.prompting = false;
			this.draftPrompt = undefined;
			this.renderedDraftPrompt = false;
			this.stopping = false;
			this.chunk = undefined;
			if (this.rpc === rpc) {
				this.cancelApprovals(rpc);
			}
		}
		await this.flushPendingSettings();
	}

	private async answerElicitation(
		rpc: StdioRpc,
		key: string,
		approval: PendingApproval,
		decision: string,
		submission?: ApprovalFormSubmission,
	): Promise<void> {
		if (this.answering.has(key)) {
			return;
		}
		this.answering.add(key);
		try {
			const outcome = submission
				? await resolveElicitationSubmission(approval.params ?? {}, submission)
				: await resolveElicitationDecision(approval.params ?? {}, decision, this.cancellation.token);
			if (outcome === undefined) {
				if (!this.closed && this.approvals.get(key) === approval) {
					void this.panel.webview.postMessage({ type: 'approvalReset', key });
				}
				return;
			}
			if (this.closed || this.rpc !== rpc || this.approvals.get(key) !== approval) {
				return;
			}
			rpc.reply(
				approval.id,
				outcome.content !== undefined ? { action: outcome.action, content: outcome.content } : { action: outcome.action },
			);
			this.approvals.delete(key);
			this.flushNow();
		} catch (error) {
			if (!this.closed && this.approvals.get(key) === approval) {
				void this.panel.webview.postMessage({ type: 'approvalReset', key, error: message(error) });
			}
		} finally {
			this.answering.delete(key);
		}
	}

	private cancelApprovals(rpc: StdioRpc): void {
		for (const [key, approval] of this.approvals) {
			if (approval.kind === 'elicitation') {
				rpc.reply(approval.id, { action: 'cancel' });
			} else {
				rpc.reply(approval.id, { outcome: { outcome: 'cancelled' } });
			}
			this.approvals.delete(key);
		}
	}

	private event(rpc: StdioRpc, { id, method, params }: ServerEvent): void {
		const matches = !!this.sessionId && params.sessionId === this.sessionId;
		if (id !== undefined) {
			if (method === 'elicitation/create') {
				const sid = string(params.sessionId);
				const elicitationMatches = !sid || matches;
				if (!elicitationMatches || !(this.loadingSession || this.attached) || this.stopping) {
					rpc.reply(id, { action: 'cancel' });
					return;
				}
				this.acknowledgeDraftPrompt(false);
				this.elicitation(id, params);
				return;
			}
			if (method !== 'session/request_permission' || !matches || !(this.loadingSession || this.attached)) {
				if (method === 'session/request_permission') {
					rpc.reply(id, { outcome: { outcome: 'cancelled' } });
				} else {
					rpc.reject(id, 'This ACP client does not support this request.');
				}
				return;
			}
			this.acknowledgeDraftPrompt(false);
			this.permission(rpc, id, params);
			return;
		}
		if (method !== 'session/update') {
			return;
		}
		const update = record(params.update);
		const kind = string(update?.sessionUpdate);
		if (!update || !kind) {
			return;
		}
		if (!matches) {
			const sessionId = string(params.sessionId);
			if (this.openingUpdates && sessionId && ['available_commands_update', 'current_mode_update', 'config_option_update'].includes(kind)) {
				this.openingUpdates.push({ sessionId, update });
			}
			return;
		}
		this.options.update(update);
		if (this.loadingSession && kind === 'user_message_chunk' && (!this.replayTurn || this.replayHasResponse)) {
			if (this.replayTurn) {
				this.activity.load(this.replayTurn, 'completed');
			}
			this.replayTurn = 'replay:' + ++this.turnSequence;
			this.replayHasResponse = false;
		}
		if (kind === 'plan' || kind === 'tool_call' || kind === 'tool_call_update' || kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') {
			this.replayHasResponse = true;
			this.acknowledgeDraftPrompt(false);
		}
		switch (kind) {
			case 'usage_update':
				this.usage = agyContextUsage(update);
				this.schedule();
				break;
			case 'plan': {
				const entries = Array.isArray(update.entries) ? update.entries : [];
				const text = entries.flatMap(value => {
					const task = record(value);
					return typeof task?.content === 'string' ? [`${string(task.status) ?? 'pending'} · ${task.content}`] : [];
				}).join('\n');
				this.upsert({ id: 'task-plan:' + this.turnSequence, label: 'Plan progress', text, folded: true });
				break;
			}
			case 'available_commands_update':
			case 'current_mode_update':
			case 'config_option_update':
				this.schedule();
				break;
			case 'user_message_chunk':
			case 'agent_message_chunk':
			case 'agent_thought_chunk': {
				const content = record(update.content);
				const text = content?.type === 'text' ? string(content.text) : content?.type === 'image' ? '[Image]' : undefined;
				if (kind === 'user_message_chunk') {
					if (this.renderedDraftPrompt) {
						break;
					}
					if (text) {
						this.acknowledgeDraftPrompt(true);
					}
				}
				if (content?.type === 'image' && kind !== 'agent_thought_chunk') {
					try {
						const [image] = parseChatImages([content]);
						this.chunk = undefined;
						this.upsert({ id: 'message:' + ++this.sequence,
							label: kind === 'user_message_chunk' ? 'You' : 'Antigravity', text: '', images: [chatImageDataUrl(image)] });
					} catch {
						this.appendChunk(kind, '[Image unavailable]');
					}
				} else if (text) {
					this.appendChunk(kind, text);
				}
				break;
			}
			case 'tool_call':
			case 'tool_call_update': {
				this.chunk = undefined;
				const tool = string(update.toolCallId);
				if (tool) {
					const rowId = 'tool:' + tool;
					const previous = this.rows.get(rowId);
					const snapshots = agyFileSnapshots(update);
					if (snapshots.length) {
						this.snapshots.set(rowId, snapshots);
					}
					const detail = Array.isArray(update.content) ? update.content.map(value => {
						const block = record(value);
						const content = record(block?.content);
						if (block?.type === 'diff') {
							return string(block.path);
						}
						return content?.type === 'text' ? string(content.text) : undefined;
					}).filter(Boolean).join('\n').slice(0, 24000) : undefined;
					this.upsert({
						id: rowId, label: 'Tool', folded: true,
						activityKind: string(update.kind) ?? previous?.activityKind,
						text: string(update.title) ?? previous?.text ?? 'Tool call',
						status: string(update.status) ?? previous?.status ?? (kind === 'tool_call' ? 'pending' : undefined),
						detail: detail ?? previous?.detail, hasDiff: this.snapshots.has(rowId),
					});
				}
				break;
			}
		}
	}

	private appendChunk(kind: string, text: string): void {
		if (this.chunk?.kind === kind) {
			const row = this.chunk.row;
			row.text += text;
			// Send O(1) incremental deltas once the row has been published to the webview.
			if (!this.changed.has(row)) {
				const existing = this.deltas.get(row.id);
				if (existing) {
					existing.text = (existing.text ?? '') + text;
				} else {
					this.deltas.set(row.id, { id: row.id, text });
				}
			}
			this.schedule();
			return;
		}
		const label = kind === 'user_message_chunk' ? 'You' : kind === 'agent_thought_chunk' ? 'Reasoning' : 'Antigravity';
		const row = { id: 'message:' + ++this.sequence, label, text, folded: kind === 'agent_thought_chunk' };
		this.chunk = { kind, row };
		this.upsert(row);
	}

	private upsert(row: Row): void {
		const previous = this.rows.get(row.id);
		row.turnId = previous?.turnId ?? this.activeTurn ?? (this.loadingSession ? this.replayTurn : undefined);
		if (previous) {
			this.changed.delete(previous);
		}
		this.deltas.delete(row.id);
		this.rows.set(row.id, row);
		this.changed.add(row);
		this.schedule();
	}

	private elicitation(id: RpcId, params: Record<string, unknown>): void {
		const key = JSON.stringify(id);
		const serverName = string(params.serverName)?.trim();
		const view = elicitationApprovalView(key, serverName ? `Antigravity (${serverName})` : 'Antigravity', params);
		this.approvals.set(key, { id, kind: 'elicitation', view, params });
		if (!this.closed && !this.loadingSession) {
			this.gui.notify('question');
		}
		this.schedule();
	}

	private permission(rpc: StdioRpc, id: RpcId, params: Record<string, unknown>): void {
		const decisions: Decision[] = [];
		const warnings = new Set<string>();
		for (const value of Array.isArray(params.options) ? params.options : []) {
			const option = record(value);
			const optionId = string(option?.optionId);
			const label = string(option?.name);
			if (optionId && label) {
				decisions.push({ id: optionId, label });
				const warning = record(record(option?._meta)?.['agy.security.warning']);
				const text = string(warning?.message)?.trim() || string(warning?.title)?.trim();
				if (text) {
					warnings.add(text);
				}
			}
		}
		if (!decisions.length || this.stopping) {
			rpc.reply(id, { outcome: { outcome: 'cancelled' } });
			return;
		}
		const call = record(params.toolCall);
		const key = JSON.stringify(id);
		const detail = [string(call?.title) ?? 'Tool call', ...warnings].join('\n\n');
		const isQuestion = string(call?.kind) === 'question';
		this.approvals.set(key, {
			id,
			kind: 'permission',
			view: {
				key, title: isQuestion ? 'Antigravity needs input' : 'Antigravity requests permission', detail, decisions,
				kind: isQuestion ? 'question' : undefined,
			},
		});
		if (!this.closed && !this.loadingSession) {
			this.gui.notify(isQuestion ? 'question' : 'approval');
		}
		this.schedule();
	}

	private syncPanelMeta(): void {
		const model = this.options.selected('model')?.label ?? this.selectedModel?.model;
		this.panel.updateSession(this.chatName, this.prompting, {
			waitingApproval: this.approvals.size > 0,
			nativeId: this.nativeId(),
			isBlank: !this.hasConversation(),
			agentId: 'agy',
			modelLabel: model,
		});
	}

	private flushNow(): void {
		this.syncPanelMeta();
		if (!this.ready || this.closed) {
			return;
		}
		if (this.panel.visible === false) {
			this.pendingFlush = true;
			return;
		}
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = undefined;
		}
		this.pendingFlush = false;
		this.publish(this.reset);
	}

	private schedule(): void {
		this.syncPanelMeta();
		if (!this.ready || this.closed) {
			return;
		}
		if (this.panel.visible === false) {
			this.pendingFlush = true;
			return;
		}
		if (this.timer) {
			return;
		}
		this.timer = setTimeout(() => {
			this.timer = undefined;
			if (this.ready && !this.closed) {
				if (this.panel.visible === false) {
					this.pendingFlush = true;
					return;
				}
				this.pendingFlush = false;
				this.publish(this.reset);
			}
		}, 16);
	}

	private status(): string {
		if (this.stopping) {
			return 'Stopping…';
		}
		if (this.approvals.size) {
			return 'Waiting for approval…';
		}
		if (this.prompting) {
			return this.draftPrompt ? 'Sending…' : 'Antigravity is working…';
		}
		if (this.prewarming || (this.busy && !this.attached)) {
			return 'Preparing Antigravity…';
		}
		return this.busy ? 'Loading…' : 'Ready';
	}

	private publish(reset: boolean): void {
		const rows = [...(reset ? this.rows.values() : this.changed)];
		const deltas = reset ? undefined : [...this.deltas.values()];
		this.reset = false;
		this.changed.clear();
		this.deltas.clear();
		const pendingModelOption = this.pendingModel
			? this.options.pickerOptions('model').find(item => item.value === this.pendingModel)
				?? { value: this.pendingModel, label: this.pendingModel }
			: undefined;
		const pendingEffortOption = this.pendingEffort
			? this.options.pickerOptions('thought_level').find(item => item.value === this.pendingEffort)
				?? { value: this.pendingEffort, label: formatEffortLabel(this.pendingEffort) }
			: undefined;
		const shownModel = pendingModelOption
			?? this.options.selected('model')
			?? (!this.attached && this.selectedModel?.model ? { value: this.selectedModel.model, label: this.selectedModel.model } : undefined);
		const shownEffort = pendingEffortOption
			?? this.options.selected('thought_level')
			?? (!this.attached && this.selectedModel?.effort ? { value: this.selectedModel.effort, label: formatEffortLabel(this.selectedModel.effort) } : undefined);
		if (this.attached) this.gui.observeOptions(this.cwd, this.options);
		const permissionPicker = this.options.permissionPicker(
			this.fullAccess,
			this.prewarming || this.choosingPermission || this.stopping || (!this.prompting && (this.busy || this.approvals.size > 0)),
			this.pendingPermission,
		);
		const permission = permissionPicker.options.find(item => item.value === permissionPicker.selected)?.label;
		const modelPicker: ModelPickerState = {
			loading: this.prewarming || (!this.attached && this.busy),
			busy: this.applyingModel,
			model: shownModel,
			effort: shownEffort,
			models: this.options.pickerOptions('model'),
			efforts: this.options.pickerOptions('thought_level'),
			effortLabel: 'Thinking level',
		};
		const inflightImages = this.draftPrompt?.input.images.length
			? new Set(this.draftPrompt.input.images.map(image => image.id))
			: undefined;
		const resetDraft = reset
			? (this.draftPrompt && this.draftText === this.draftPrompt.text ? '' : this.draftText)
			: undefined;
		const resetDraftImages = reset
			? (inflightImages ? this.draftImages.filter(image => !inflightImages.has(image.id)) : this.draftImages)
			: undefined;
		void this.panel.webview.postMessage({
			type: 'update', reset, chat: this.chat, draft: resetDraft, draftImages: resetDraftImages, rows, deltas: deltas?.length ? deltas : undefined, sent: this.sent, queue: this.queue.view(), attachments: [...this.references], approvals: [...this.approvals.values()].map(approval => approval.view),
			turns: this.activity.drain(reset), activeTurn: this.activeTurn,
			state: {
				model: shownModel ? { model: shownModel.label, effort: shownEffort?.label } : this.attached ? undefined : this.selectedModel,
				modelPicker,
				permission, permissionPicker,
				status: this.status(), preparing: this.prewarming,
				waitingApproval: this.approvals.size > 0,
				busy: this.busy || this.approvals.size > 0, canStop: this.prompting && !this.stopping, chatName: this.chatName, usage: this.usage,
				canQueue: this.prompting && !this.stopping, canImages: this.canImages !== false, error: this.error,
			},
		});
	}
}
