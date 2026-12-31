import { HistoryEntry, HistoryPage, historyTime } from './sessionHistory';
import { exportSessionToMarkdown, SessionExportData } from './sessionExport';
import { sanitizeSessionTitle, SessionNamer } from './sessionNaming';
import { AgentDock, AgentPanel, Surface } from './agentPanel';
import { ChatDriver, HandoffMessage, HandoffSnapshot } from './handoff';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { agentEditorHtml, openTranscriptLink } from './agentEditor';
import { agentIcon } from './agentIcons';
import {
	codexLaunchPermission, CodexPermission, codexPermissionLabel, codexPermissionPicker, CodexSkill, codexTurnPermission, readCodexPermission,
	copyResponse, withFileReferences,
} from './chatComposer';
import { archiveCodexChat, ChatDiffs, ContextUsage, codexContextUsage, codexDeepLink, compactCodexChat, copySessionId, deleteCodexChat, forkCodexChat, pickChatName, renameCodexChat, revertCodexChat, unarchiveCodexChat } from './chatActions';
import { ChatDrafts, ChatIdentity, ChatModel, readChatModel, DraftImage, newChatIdentity, readDraftImages } from './chatDrafts';
import { droppedWorktreeFile, WorktreeCompletion, filterChatCompletions, codexSkillCompletions, CodexSkillCompletion } from './chatCompletion';
import { codexImageInput, hydrateUserRowImages, readWorktreeChatImage } from './chatImages';
import { ChatQueue, QueuedPrompt } from './chatQueue';
import {
	ApprovalForm,
	ApprovalFormSubmission,
	codexUserInputApprovalView,
	elicitationApprovalView,
	readApprovalFormSubmission,
	resolveCodexUserInputDecision,
	resolveCodexUserInputSubmission,
	resolveElicitationDecision,
	resolveElicitationSubmission,
} from './chatQuestions';
import { CodexModelOption, codexModelPickerState, listCodexModels, pickCodexModel, resolveCodexSelection } from './codexModel';
import { available, canonical, contains } from './git';
import { NotificationSoundEvent, NotificationSoundNotifier, playNotificationSound } from './notificationSound';
import { StdioRpc, message, record, RpcError, RpcId, ServerEvent } from './stdioRpc';
import { CodexTranscript, Row, string, toRow } from './codexTranscript';
import { directExecutable, Preset, SessionFocus } from './terminals';
import { WorktreeNode, worktreeName } from './tree';

type CodexPrompt = QueuedPrompt<{ files: { relative: string }[]; skills: CodexSkill[]; images: DraftImage[] }>;

type Decision = { id: string; label: string };
type Approval = { key: string; title: string; detail: string; decisions: Decision[]; form?: ApprovalForm };
type PendingApproval = { id: RpcId; view: Approval; event: ServerEvent };
type Page = { data: unknown[]; nextCursor: string | null };

function page(value: unknown): Page {
	const result = record(value);
	if (!Array.isArray(result?.data) || (result.nextCursor !== null && typeof result.nextCursor !== 'string')) {
		throw new Error('Codex returned an invalid history page.');
	}
	return { data: result.data, nextCursor: result.nextCursor };
}

export function useCodexGui(preset?: Preset): boolean {
	return preset?.id === 'codex' && vscode.workspace.getConfiguration('worktreeSidebar').get('codexInterface') === 'gui';
}

const permissionPreference = 'codexGui.defaultPermission';
const modelPreference = 'codexGui.defaultModel';

type Server = {
	rpc: StdioRpc;
	ready: Promise<unknown>;
	threads: Map<string, CodexSession>;
	idle?: NodeJS.Timeout;
	models?: CodexModelOption[];
	modelsRequest?: Promise<CodexModelOption[]>;
};

export function extractCodexTurnPair(turns: readonly unknown[]): { userMessage?: string; assistantReply?: string } {
	let userMessage: string | undefined;
	let assistantReply: string | undefined;
	for (const value of turns) {
		const turn = record(value);
		const turnId = string(turn?.id) ?? 'turn';
		const items = Array.isArray(turn?.items) ? turn.items : [];
		for (const item of items) {
			const row = toRow(turnId, item);
			if (!row) {
				continue;
			}
			const rowText = row.text.trim()
				|| (row.label === 'You' && (row.images?.length || row.localImages?.length) ? '[Image]' : '');
			if (!rowText) {
				continue;
			}
			if (!userMessage && row.label === 'You') {
				userMessage = rowText;
			} else if (!assistantReply && !row.folded && row.label !== 'You') {
				assistantReply = rowText;
			}
			if (userMessage && assistantReply) {
				return { userMessage, assistantReply };
			}
		}
	}
	return { userMessage, assistantReply };
}

export class CodexGui implements vscode.Disposable {
	private readonly sessions = new Set<CodexSession>();
	private readonly servers = new Map<string, Server>();
	private readonly icon: ReturnType<typeof agentIcon>;
	private readonly media: vscode.Uri;
	namer?: SessionNamer;
	private onTitleChanged?: (cwd: string) => void;

	constructor(
		extension: vscode.Uri,
		private readonly version: string,
		private readonly log: vscode.LogOutputChannel,
		private readonly onChange: () => void,
		private readonly worktreeForFile: (location: string) => string | undefined,
		private readonly globalState: vscode.Memento,
		readonly drafts: ChatDrafts,
		readonly diffs: ChatDiffs,
		private readonly notifySound: NotificationSoundNotifier = playNotificationSound,
		private readonly dock?: AgentDock,
	) {
		this.icon = agentIcon(extension, 'codex');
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

	findSessionByPanel(panel: AgentPanel): CodexSession | undefined {
		for (const session of this.sessions) {
			if (!session.closed && session.panel === panel) {
				return session;
			}
		}
		return undefined;
	}

	findSessionByThread(cwd: string, threadId: string): CodexSession | undefined {
		return this.matchingByThread(cwd, threadId);
	}

	private matching(node: WorktreeNode): CodexSession[] {
		return [...this.sessions].filter(session => !session.closed && session.cwd === node.location).sort((a, b) => b.focused - a.focused);
	}

	choices(node: WorktreeNode): SessionFocus[] {
		return this.matching(node).map(session => ({ label: session.panel.title, focus: () => session.focus() }));
	}

	count(node: WorktreeNode): number {
		let count = 0;
		for (const session of this.sessions) {
			if (!session.closed && session.cwd === node.location) {
				count++;
			}
		}
		return count;
	}

	inDirectory(location: string): boolean {
		return [...this.sessions].some(session => contains(location, session.cwd));
	}

	open(node: WorktreeNode, preset: Preset, fresh: boolean, file?: string): void {
		const existing = fresh ? undefined : this.matching(node)[0];
		const session = existing ?? this.create(node.location, worktreeName(node.entry), preset.executable);
		if (file) {
			session.addFiles([file]);
		}
		existing?.focus();
	}

	async droppedFile(uri: string, cwd: string): Promise<string> {
		return droppedWorktreeFile(uri, cwd, this.worktreeForFile);
	}

	newChat(session: CodexSession): void {
		const create = () => this.create(session.cwd, session.branch, session.executable);
		if (session.panel.inSidebar && this.dock) {
			void this.dock.open(create, 'sidebar');
		} else {
			create();
		}
	}

	restore(panel: Surface, chat: ChatIdentity, branch: string, executable: string): void {
		const existing = chat.nativeId ? this.matchingByThread(chat.cwd, chat.nativeId) : undefined;
		if (existing && !existing.closed) {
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

	openFork(session: CodexSession, id: string): void {
		const create = () => this.create(session.cwd, session.branch, session.executable, id);
		if (session.panel.inSidebar && this.dock) {
			void this.dock.open(create, 'sidebar');
		} else {
			create();
		}
	}

	private create(cwd: string, branch: string, executable: string, threadId?: string,
		chat = newChatIdentity(cwd, threadId), restored?: Surface): CodexSession {
		const number = 1 + Math.max(0, ...[...this.sessions].filter(session => session.cwd === cwd).map(session => session.number));
		const panel = new AgentPanel(cwd, 'worktreeSidebar.codexGui', `Codex · ${branch} #${number}`, {
			enableScripts: true,
			retainContextWhenHidden: true,
			localResourceRoots: [this.media],
		}, restored, this.dock);
		panel.iconPath = this.icon;
		panel.serialize = () => ({ agent: 'codex', chat: { ...chat } });
		panel.webview.options = { enableScripts: true, localResourceRoots: [this.media] };
		const saved = restored
			? this.drafts.panelPermission('codex', chat)
			: threadId ? undefined : this.globalState.get(permissionPreference);
		const permission = saved === 'auto' || saved === 'full' ? saved : 'manual';
		const model = this.drafts.model('codex', chat)
			?? (threadId ? undefined : readChatModel(this.globalState.get(modelPreference)));
		const session = new CodexSession(this, panel, cwd, branch, executable, number, permission, chat, model, threadId);
		if (model && !threadId) {
			this.drafts.saveModel('codex', chat, model);
		}
		this.drafts.savePanelPermission('codex', chat, permission);
		this.sessions.add(session);
		panel.updateSession(undefined, false, { agentId: 'codex', nativeId: threadId, isBlank: !threadId });
		panel.render = () => agentEditorHtml(panel.webview, this.media, branch, cwd, { sidebarId: panel.sidebarId, key: chat.key, agent: 'Codex', files: true, model: true });
		panel.webview.html = panel.render();
		panel.stateChanged();
		this.onChange();
		return session;
	}

	attachSurface(
		panel: AgentPanel,
		cwd: string,
		branch: string,
		executable: string,
		options?: {
			threadId?: string;
			chat?: ChatIdentity;
			restored?: boolean;
			initialDraft?: string;
			initialFiles?: readonly string[];
			initialImages?: DraftImage[];
			initialModel?: ChatModel;
			initialPermission?: string;
		},
	): ChatDriver {
		const threadId = options?.threadId;
		const chat = options?.chat ?? newChatIdentity(cwd, threadId);
		const number = 1 + Math.max(0, ...[...this.sessions].filter(session => session.cwd === cwd).map(session => session.number));
		const saved = options?.restored
			? this.drafts.panelPermission('codex', chat)
			: threadId ? undefined : this.globalState.get(permissionPreference);
		const initialPermission = readCodexPermission(options?.initialPermission);
		if (options?.initialPermission !== undefined && !initialPermission) throw new Error('This Codex permission is unavailable.');
		const permission = initialPermission ?? readCodexPermission(saved) ?? 'manual';
		const model = options?.initialModel
			?? this.drafts.model('codex', chat)
			?? (threadId ? undefined : readChatModel(this.globalState.get(modelPreference)));
		const session = new CodexSession(this, panel, cwd, branch, executable, number, permission, chat, model, threadId);
		if (model && !threadId) {
			this.drafts.saveModel('codex', chat, model);
		}
		this.drafts.savePanelPermission('codex', chat, permission);
		if (options?.initialDraft !== undefined || options?.initialFiles?.length || options?.initialImages?.length) {
			session.setInitialDraft(options.initialDraft ?? '', options.initialFiles, options.initialImages);
		}
		this.sessions.add(session);
		panel.updateSession(session.currentChatName(), false, {
			agentId: 'codex',
			nativeId: threadId,
			isBlank: !session.hasConversation(),
			waitingApproval: false,
		});
		this.onChange();
		return session;
	}

	defaultModelPreference(): ChatModel | undefined {
		return readChatModel(this.globalState.get(modelPreference));
	}

	defaultPermissionPreference(): CodexPermission {
		return readCodexPermission(this.globalState.get(permissionPreference)) ?? 'manual';
	}

	async homeModelPicker(preset: Preset, override?: ChatModel): Promise<ReturnType<typeof codexModelPickerState>> {
		const name = process.platform === 'win32' && !path.extname(preset.executable) ? preset.executable + '.exe' : preset.executable;
		const executable = await directExecutable(name);
		const server = await this.server(executable);
		try {
			const catalog = await this.models(server);
			const saved = override ?? this.defaultModelPreference();
			return codexModelPickerState(catalog, saved, false);
		} finally {
			this.idle(executable);
		}
	}

	async selectHomeModel(preset: Preset, model: string, effort?: string): Promise<ReturnType<typeof codexModelPickerState>> {
		const name = process.platform === 'win32' && !path.extname(preset.executable) ? preset.executable + '.exe' : preset.executable;
		const executable = await directExecutable(name);
		const server = await this.server(executable);
		try {
			const catalog = await this.models(server);
			const preferredEffort = effort ?? this.defaultModelPreference()?.effort;
			const selection = resolveCodexSelection(catalog, model, preferredEffort);
			await this.rememberModel(selection);
			return codexModelPickerState(catalog, selection, false);
		} finally {
			this.idle(executable);
		}
	}

	async selectHomeEffort(preset: Preset, effort: string): Promise<ReturnType<typeof codexModelPickerState>> {
		const name = process.platform === 'win32' && !path.extname(preset.executable) ? preset.executable + '.exe' : preset.executable;
		const executable = await directExecutable(name);
		const server = await this.server(executable);
		try {
			const catalog = await this.models(server);
			const current = this.defaultModelPreference();
			const model = current?.model ?? catalog.find(item => item.isDefault)?.value ?? catalog[0]?.value;
			if (!model) {
				return codexModelPickerState(catalog, current, false);
			}
			const selection = resolveCodexSelection(catalog, model, effort);
			await this.rememberModel(selection);
			return codexModelPickerState(catalog, selection, false);
		} finally {
			this.idle(executable);
		}
	}

	rememberPermission(mode: CodexPermission): Thenable<void> {
		return this.globalState.update(permissionPreference, mode);
	}

	rememberModel(model: ChatModel): Thenable<void> {
		return this.globalState.update(modelPreference, model);
	}

	async server(executable: string): Promise<Server> {
		let server = this.servers.get(executable);
		if (!server) {
			const threads = new Map<string, CodexSession>();
			const home = process.env.CODEX_HOME;
			const cwd = home && path.isAbsolute(home) && existsSync(home) ? home : homedir();
			const rpc = new StdioRpc({
				executable, args: ['app-server'], cwd, label: 'Codex app-server',
			}, event => {
				const threadId = string(event.params.threadId);
				const session = threadId ? threads.get(threadId) : undefined;
				if (session) {
					session.event(event);
				} else if (event.id !== undefined) {
					rpc.reject(event.id, 'This Codex thread has no open Worktrees editor.');
				}
			}, error => {
				const current = this.servers.get(executable);
				if (current?.rpc !== rpc) {
					return;
				}
				clearTimeout(current.idle);
				this.servers.delete(executable);
				for (const session of threads.values()) {
					session.disconnected(error);
				}
				threads.clear();
			}, line => this.log.debug(line));
			const ready = rpc.request('initialize', {
				clientInfo: { name: 'worktree_sidebar', title: 'Worktrees', version: this.version },
				capabilities: { experimentalApi: true },
			}).then(() => rpc.notify('initialized')).catch(error => {
				const failure = new Error(`Codex app-server initialization failed: ${message(error)}`);
				rpc.close(failure);
				throw failure;
			});
			server = { rpc, ready, threads };
			this.servers.set(executable, server);
		}
		clearTimeout(server.idle);
		server.idle = undefined;
		await server.ready;
		return server;
	}

	async models(server: Server): Promise<CodexModelOption[]> {
		if (server.models) {
			return server.models;
		}
		server.modelsRequest ??= listCodexModels(server.rpc).then(list => {
			server.models = list;
			return list;
		}).catch(error => {
			server.modelsRequest = undefined;
			throw error;
		});
		return server.modelsRequest;
	}

	async listHistory(cwd: string, preset: Preset, search: string, cursor?: string, archived = false): Promise<HistoryPage> {
		const name = process.platform === 'win32' && !path.extname(preset.executable) ? preset.executable + '.exe' : preset.executable;
		const executable = await directExecutable(name);
		const server = await this.server(executable);
		try {
			return await this.threadPage(server, cwd, search, cursor ?? null, archived);
		} finally {
			this.idle(executable);
		}
	}

	async listAllHistory(cwd: string, preset: Preset, maxPages = 10, signal?: AbortSignal): Promise<HistoryEntry[]> {
		const name = process.platform === 'win32' && !path.extname(preset.executable) ? preset.executable + '.exe' : preset.executable;
		const executable = await directExecutable(name);
		const server = await this.server(executable);
		const seen = new Set<string>();
		const all: HistoryEntry[] = [];
		let cursor: string | null = null;
		let pages = 0;
		try {
			do {
				signal?.throwIfAborted();
				const pageResult = await this.threadPage(server, cwd, '', cursor);
				for (const item of pageResult.items) {
					if (!seen.has(item.sessionId)) {
						seen.add(item.sessionId);
						all.push(item);
					}
				}
				cursor = pageResult.nextCursor ?? null;
				pages++;
			} while (cursor && pages < maxPages);
			return all;
		} finally {
			this.idle(executable);
		}
	}

	async readThreadSample(
		cwd: string,
		preset: Preset,
		threadId: string,
	): Promise<{ userMessage?: string; assistantReply?: string; name?: string; preview?: string }> {
		const open = this.matchingByThread(cwd, threadId);
		if (open) {
			const pair = open.firstTurnTexts();
			if (pair.userMessage || pair.assistantReply) {
				return { ...pair, name: open.currentChatName() };
			}
		}
		const name = process.platform === 'win32' && !path.extname(preset.executable) ? preset.executable + '.exe' : preset.executable;
		const executable = await directExecutable(name);
		const server = await this.server(executable);
		try {
			const read = record(record(await server.rpc.request('thread/read', { threadId, includeTurns: true }, 30000))?.thread);
			const threadName = string(read?.name)?.trim() || undefined;
			const threadPreview = string(read?.preview)?.trim() || undefined;
			let turns = Array.isArray(read?.turns) ? read.turns : [];
			if (!turns.length) {
				try {
					const list = page(await server.rpc.request('thread/turns/list', {
						threadId, limit: 6, itemsView: 'full', sortDirection: 'asc',
					}, 30000));
					turns = list.data;
				} catch {
					// Keep empty turns and rely on preview.
				}
			}
			const pair = extractCodexTurnPair(turns);
			return {
				userMessage: pair.userMessage || threadPreview,
				assistantReply: pair.assistantReply,
				name: threadName,
				preview: threadPreview,
			};
		} finally {
			this.idle(executable);
		}
	}

	async readFullThread(
		cwd: string,
		branch: string,
		preset: Preset,
		threadId: string,
		fallbackTitle?: string,
	): Promise<SessionExportData> {
		const open = this.matchingByThread(cwd, threadId);
		if (open && !open.closed) {
			return open.exportSessionData();
		}
		const name = process.platform === 'win32' && !path.extname(preset.executable) ? preset.executable + '.exe' : preset.executable;
		const executable = await directExecutable(name);
		const server = await this.server(executable);
		try {
			const { rows, title } = await this.fetchThreadRows(server, threadId);
			const localName = this.drafts.name('codex', { key: threadId, cwd, nativeId: threadId })?.trim() || undefined;
			return {
				agent: 'codex',
				title: title || localName || fallbackTitle,
				branch,
				cwd,
				sessionId: threadId,
				rows,
			};
		} finally {
			this.idle(executable);
		}
	}

	async fetchThreadRows(server: Server, threadId: string): Promise<{ rows: Row[]; title?: string }> {
		let turns: unknown[] = [];
		let title: string | undefined;
		try {
			const read = record(record(await server.rpc.request('thread/read', { threadId, includeTurns: true }, 30000))?.thread);
			title = string(read?.name)?.trim() || undefined;
			if (Array.isArray(read?.turns)) {
				turns = read.turns;
			}
		} catch {
			// Fall back to paginated turn listing below.
		}
		if (!turns.length) {
			let cursor: string | null | undefined = undefined;
			const seenCursors = new Set<string>();
			for (let pageIndex = 0; pageIndex < 100; pageIndex++) {
				const list = page(await server.rpc.request('thread/turns/list', {
					threadId, cursor, limit: 50, itemsView: 'full', sortDirection: 'asc',
				}, 30000));
				turns.push(...list.data);
				if (!list.nextCursor || seenCursors.has(list.nextCursor)) {
					break;
				}
				seenCursors.add(list.nextCursor);
				cursor = list.nextCursor;
			}
		}
		const rows: Row[] = [];
		const seenIds = new Set<string>();
		for (const value of turns) {
			const turn = record(value);
			const turnId = string(turn?.id);
			if (!turnId || !Array.isArray(turn?.items)) {
				continue;
			}
			for (const item of turn.items) {
				const row = toRow(turnId, item);
				if (row && !seenIds.has(row.id)) {
					seenIds.add(row.id);
					row.turnId = turnId;
					rows.push(row);
				}
			}
		}
		return { rows, title };
	}

	async renameThread(cwd: string, preset: Preset, threadId: string, title: string): Promise<void> {
		const trimmed = title.trim();
		if (!trimmed) {
			return;
		}
		const name = process.platform === 'win32' && !path.extname(preset.executable) ? preset.executable + '.exe' : preset.executable;
		const executable = await directExecutable(name);
		const server = await this.server(executable);
		try {
			await renameCodexChat(server.rpc, threadId, trimmed);
			await this.drafts.rename('codex', { key: threadId, cwd, nativeId: threadId }, trimmed);
			const open = this.matchingByThread(cwd, threadId);
			if (open && !open.closed) {
				open.applyExternalTitle(trimmed);
				await this.drafts.rename('codex', open.chat, trimmed);
			}
			this.notifyTitleChanged(cwd);
		} finally {
			this.idle(executable);
		}
	}

	async archiveThread(cwd: string, preset: Preset, threadId: string): Promise<void> {
		const open = this.matchingByThread(cwd, threadId);
		if (open) {
			open.panel.dispose(true);
			await open.released;
		}
		const name = process.platform === 'win32' && !path.extname(preset.executable) ? preset.executable + '.exe' : preset.executable;
		const executable = await directExecutable(name);
		const server = await this.server(executable);
		try {
			await archiveCodexChat(server.rpc, threadId);
			this.notifyTitleChanged(cwd);
		} finally {
			this.idle(executable);
		}
	}

	async unarchiveThread(cwd: string, preset: Preset, threadId: string): Promise<void> {
		const name = process.platform === 'win32' && !path.extname(preset.executable) ? preset.executable + '.exe' : preset.executable;
		const executable = await directExecutable(name);
		const server = await this.server(executable);
		try {
			await unarchiveCodexChat(server.rpc, threadId);
			this.notifyTitleChanged(cwd);
		} finally {
			this.idle(executable);
		}
	}

	async deleteThread(cwd: string, preset: Preset, threadId: string): Promise<void> {
		const open = this.matchingByThread(cwd, threadId);
		const openChat = open?.chat;
		if (open) {
			open.panel.dispose(true);
			await open.released;
		}
		const name = process.platform === 'win32' && !path.extname(preset.executable) ? preset.executable + '.exe' : preset.executable;
		const executable = await directExecutable(name);
		const server = await this.server(executable);
		try {
			await deleteCodexChat(server.rpc, threadId);
			this.drafts.clearSession('codex', { key: threadId, cwd, nativeId: threadId });
			if (openChat) {
				this.drafts.clearSession('codex', openChat);
			}
			this.notifyTitleChanged(cwd);
		} finally {
			this.idle(executable);
		}
	}

	private async threadPage(server: Server, cwd: string, search: string, cursor: string | null, archived = false): Promise<HistoryPage> {
		const result = page(await server.rpc.request('thread/list', {
			cwd, limit: 24, cursor, modelProviders: [], searchTerm: search.trim() || null,
			...(archived ? { archived: true } : {}),
		}));
		const items: HistoryEntry[] = [];
		for (const value of result.data) {
			const thread = record(value);
			const sessionId = string(thread?.id);
			if (!sessionId || !thread || !string(thread.cwd) || typeof thread.updatedAt !== 'number') {
				throw new Error('Codex returned an invalid session ID, working directory or update time.');
			}
			if (thread.cwd === cwd) {
				const updatedAt = thread.updatedAt * 1000;
				const nativeName = string(thread.name)?.trim() || undefined;
				const rawPreview = string(thread.preview)?.trim() || undefined;
				const localName = this.drafts.name('codex', { key: sessionId, cwd, nativeId: sessionId })?.trim() || undefined;
				const label = nativeName || localName || sanitizeSessionTitle(rawPreview) || 'Untitled session';
				items.push({
					sessionId,
					label,
					description: historyTime(updatedAt),
					updatedAt,
					agent: 'codex',
					cwd,
					hasNativeName: Boolean(nativeName),
					rawPreview,
					archived: archived || undefined,
				});
			}
		}
		return { items, nextCursor: result.nextCursor ?? undefined };
	}

	async pickHistory(node: WorktreeNode, preset: Preset, target?: 'sidebar' | 'editor'): Promise<void> {
		const name = process.platform === 'win32' && !path.extname(preset.executable) ? preset.executable + '.exe' : preset.executable;
		const executable = await directExecutable(name);
		const server = await this.server(executable);
		const branch = worktreeName(node.entry);
		try {
			const threadId = await this.pickThreadId(node.location, branch, server);
			if (threadId) await this.resumeHistory(node, preset, threadId, target);
		} finally {
			this.idle(executable);
		}
	}

	async resumeHistory(node: WorktreeNode, preset: Preset, threadId: string, target?: 'sidebar' | 'editor'): Promise<void> {
		const branch = worktreeName(node.entry);
		let existing = this.matchingByThread(node.location, threadId);
		if (existing?.closed) {
			await existing.released;
			existing = this.matchingByThread(node.location, threadId);
		}
		if (existing) {
			if (target === 'sidebar' && this.dock && !existing.panel.inSidebar) {
				await this.dock.show(existing.panel);
			} else {
				existing.focus();
			}
		} else if (this.dock) {
			await this.dock.open(() => this.create(node.location, branch, preset.executable, threadId), target);
		} else {
			this.create(node.location, branch, preset.executable, threadId);
		}
	}

	async history(session: CodexSession, server: Server): Promise<void> {
		const token = session.cancellation.token;
		if (token.isCancellationRequested) {
			return;
		}
		const threadId = await this.pickThreadId(session.cwd, session.branch, server, token);
		if (!threadId || session.closed) {
			return;
		}
		let existing = this.matchingByThread(session.cwd, threadId);
		if (existing?.closed) {
			await existing.released;
			existing = this.matchingByThread(session.cwd, threadId);
		}
		if (session.closed) {
			return;
		}
		const target = session.panel.inSidebar ? 'sidebar' : undefined;
		if (existing) {
			if (target === 'sidebar' && this.dock && !existing.panel.inSidebar) {
				await this.dock.show(existing.panel);
			} else {
				existing.focus();
			}
		} else if (target === 'sidebar' && this.dock) {
			await this.dock.open(() => this.create(session.cwd, session.branch, session.executable, threadId), 'sidebar');
		} else {
			this.create(session.cwd, session.branch, session.executable, threadId);
		}
	}

	private async pickThreadId(cwd: string, branch: string, server: Server, token?: vscode.CancellationToken): Promise<string | undefined> {
		if (token?.isCancellationRequested) {
			return;
		}

		type HistoryItem = vscode.QuickPickItem & (
			{ action: 'resume'; threadId: string } | { action: 'more'; cursor: string }
		);
		const picker = vscode.window.createQuickPick<HistoryItem>();
		picker.title = `Codex History · ${branch}`;
		picker.placeholder = 'Search session titles in this worktree';
		const subscriptions: vscode.Disposable[] = [];
		let debounce: NodeJS.Timeout | undefined;
		let revision = 0;
		let closed = false;
		try {
			return await new Promise<string | undefined>((resolve, reject) => {
				const load = async (cursor: string | null) => {
					const requestRevision = revision;
					try {
						const result = await this.threadPage(server, cwd, picker.value, cursor);
						if (closed || requestRevision !== revision) {
							return;
						}
						const items: HistoryItem[] = cursor ? picker.items.filter(item => item.action === 'resume') : [];
						for (const item of result.items) {
							items.push({ ...item, action: 'resume', threadId: item.sessionId, alwaysShow: true });
						}
						if (result.nextCursor) {
							items.push({
								action: 'more',
								label: 'Load more sessions…', cursor: result.nextCursor, alwaysShow: true,
							});
						}
						picker.items = items;
						picker.busy = false;
					} catch (error) {
						if (!closed && requestRevision === revision) {
							reject(error);
						}
					}
				};
				if (token) {
					subscriptions.push(token.onCancellationRequested(() => resolve(undefined)));
				}
				subscriptions.push(
				picker.onDidHide(() => resolve(undefined)),
				picker.onDidChangeValue(() => {
					revision++;
					clearTimeout(debounce);
					picker.items = [];
					picker.busy = true;
					debounce = setTimeout(() => void load(null), 250);
				}),
				picker.onDidAccept(() => {
					const choice = picker.selectedItems[0];
					if (picker.busy || !choice) {
						return;
					}
					if (choice.action === 'resume') {
						resolve(choice.threadId);
					} else {
						picker.busy = true;
						void load(choice.cursor);
					}
				}),
				);
				picker.busy = true;
				picker.show();
				void load(null);
			});
		} finally {
			closed = true;
			clearTimeout(debounce);
			subscriptions.forEach(subscription => subscription.dispose());
			picker.dispose();
		}
	}

	private matchingByThread(cwd: string, threadId: string): CodexSession | undefined {
		return [...this.sessions].find(session => session.cwd === cwd && session.threadId === threadId);
	}

	remove(session: CodexSession): void {
		this.sessions.delete(session);
		this.onChange();
	}

	idle(executable: string): void {
		const server = this.servers.get(executable);
		if (server && !server.idle && !server.threads.size
			&& ![...this.sessions].some(session => session.resolvedExecutable === executable)) {
			server.idle = setTimeout(() => server.rpc.close(), 30000);
		}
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
		for (const server of this.servers.values()) {
			server.rpc.close();
		}
	}
}

class CodexSession {
	private readonly transcript = new CodexTranscript();
	private readonly pending = new Map<string, PendingApproval>();
	private readonly answering = new Set<string>();
	private readonly attachments = new Map<string, { relative: string }>();
	private attachmentsChanged = false;
	private fileDrops = Promise.resolve();
	readonly cancellation = new vscode.CancellationTokenSource();
	released?: Promise<void>;
	private server?: Server;
	resolvedExecutable?: string;
	closed = false;
	focused = performance.now();
	private ready = false;
	private reset = true;
	private pendingFlush = false;
	private flushTimer?: NodeJS.Timeout;
	private operation?: Promise<void>;
	private turn?: string;
	private completedTurn?: string;
	private interrupting = false;
	private historyCursor?: string | null;
	private olderRows: Row[] = [];
	private approvalsChanged = false;
	private sent?: string;
	private draftText = '';
	private chatName?: string;
	private autoNamed = false;
	private autoNaming = false;
	private usage?: ContextUsage;
	private draftImages: DraftImage[];
	private draftImageKey?: string;
	private readonly completion: WorktreeCompletion;
	private readonly queue: ChatQueue<CodexPrompt['input']>;
	private completionSkills?: { time: number; promise: Promise<CodexSkillCompletion[]> };
	private readonly pickedSkills = new Map<string, CodexSkill>();
	private effectiveModel?: ChatModel;
	private modelCatalog?: CodexModelOption[];
	private loadingModels = false;
	private showingChatActions = false;
	private prewarming = false;
	private error?: string;

	constructor(
		private readonly gui: CodexGui,
		readonly panel: AgentPanel,
		readonly cwd: string,
		readonly branch: string,
		readonly executable: string,
		readonly number: number,
		private permissionMode: CodexPermission,
		readonly chat: ChatIdentity,
		private selectedModel: ChatModel | undefined,
		public threadId?: string,
	) {
		this.completion = new WorktreeCompletion(cwd);
		this.queue = new ChatQueue(gui.drafts.queue('codex', chat), items => gui.drafts.saveQueue('codex', chat, items));
		this.draftImages = gui.drafts.getImages('codex', chat);
		this.draftImageKey = chat.nativeId;
		const draft = gui.drafts.get('codex', chat);
		this.draftText = draft?.text ?? '';
		this.chatName = gui.drafts.name('codex', chat);
		for (const relative of draft?.files ?? []) {
			this.attachments.set(relative, { relative });
		}
		panel.onDidDispose(() => this.dispose());
		panel.onDidChangeViewState(() => {
			if (panel.active) {
				this.focused = performance.now();
			}
			if (panel.visible !== false && this.ready && this.pendingFlush && !this.closed) {
				this.flushNow();
			}
		});
		panel.onFile = file => this.addFiles([file]);
		panel.onMessage((value: unknown) => this.receive(value));
	}

	nativeId(): string | undefined {
		return this.threadId ?? this.chat.nativeId;
	}

	currentChatName(): string | undefined {
		return this.chatName;
	}

	applyExternalTitle(name: string): void {
		this.chatName = name;
		this.autoNamed = true;
		this.flushNow();
	}

	firstTurnTexts(): { userMessage?: string; assistantReply?: string } {
		let userMessage: string | undefined;
		let assistantReply: string | undefined;
		for (const row of this.transcript.all()) {
			const rowText = row.text.trim()
				|| (row.label === 'You' && (row.images?.length || row.localImages?.length) ? '[Image]' : '');
			if (!rowText) continue;
			if (!userMessage && row.label === 'You') {
				userMessage = rowText;
			} else if (!assistantReply && !row.folded && row.label !== 'You') {
				assistantReply = rowText;
			}
			if (userMessage && assistantReply) break;
		}
		return { userMessage, assistantReply };
	}

	private async persistTitle(name: string): Promise<void> {
		const trimmed = name.trim();
		if (!trimmed || this.closed) return;
		const server = await this.attach();
		if (this.threadId && !this.closed) {
			await renameCodexChat(server.rpc, this.threadId, trimmed);
			this.chatName = trimmed;
			this.autoNamed = true;
			await this.gui.drafts.rename('codex', this.chat, trimmed);
			this.gui.notifyTitleChanged(this.cwd);
			this.flushNow();
		}
	}

	private triggerAutoName(): void {
		if (this.closed || this.autoNamed || this.autoNaming || this.chatName || !this.threadId || !this.gui.namer) {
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
			files: [...this.attachments.keys()],
		}).then(async result => {
			if (!result?.title || this.closed || this.chatName || !this.threadId) {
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
						files: [...this.attachments.keys()],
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
		return Boolean(this.threadId || this.chat.nativeId || this.turn || this.transcript.all().length > 0 || this.queue.view().length > 0);
	}

	setInitialDraft(text: string, files?: readonly string[], images?: DraftImage[]): void {
		this.draftText = text;
		if (files?.length) {
			for (const file of files) {
				const relative = path.isAbsolute(file) ? path.relative(this.cwd, file) : file;
				if (relative && !this.attachments.has(relative)) {
					this.attachments.set(relative, { relative });
					this.attachmentsChanged = true;
				}
			}
		}
		if (images?.length) {
			this.draftImages = [...images];
			this.gui.drafts.saveImages('codex', this.chat, this.draftImages);
		}
		this.saveDraft();
		this.reset = true;
	}

	handoffSnapshot(): HandoffSnapshot {
		const messages: HandoffMessage[] = [];
		for (const row of this.transcript.all()) {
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
			files: [...this.attachments.keys()],
			draft: this.draftText,
			messages,
		};
	}

	async exportSessionData(): Promise<SessionExportData> {
		let rows = this.transcript.all();
		let title = this.chatName;
		if (this.threadId && this.historyCursor !== null) {
			try {
				const server = await this.attach();
				if (!this.closed && this.threadId) {
					const full = await this.gui.fetchThreadRows(server, this.threadId);
					if (full.rows.length >= rows.length) {
						rows = full.rows;
					}
					title = title || full.title;
				}
			} catch {
				// Fall back to currently loaded rows when full fetch is unavailable.
			}
		}
		return {
			agent: 'codex',
			title,
			branch: this.branch,
			cwd: this.cwd,
			sessionId: this.nativeId(),
			rows,
		};
	}

	focus(): void {
		if (this.closed) {
			throw new Error('This Codex editor has closed. Open the session menu again.');
		}
		this.focused = performance.now();
		this.panel.reveal();
	}

	addFiles(files: readonly string[]): void {
		for (const file of files) {
			const relative = path.relative(this.cwd, file);
			if (!this.attachments.has(relative)) {
				this.attachments.set(relative, { relative });
				this.attachmentsChanged = true;
			}
		}
		this.saveDraft();
		this.flushNow();
	}

	private async drop(values: unknown[]): Promise<void> {
		try {
			const uris = values.filter((value): value is string => typeof value === 'string' && value.startsWith('file:'));
			if (!uris.length) {
				throw new Error('Drag files from VS Code Explorer or the Worktrees sidebar.');
			}
			const files = await Promise.all([...new Set(uris)].map(uri => this.gui.droppedFile(uri, this.cwd)));
			if (!this.closed) {
				this.error = undefined;
				this.addFiles(files);
			}
		} catch (error) {
			this.error = this.gui.report(error);
			this.schedule();
		}
	}

	private async verifyDirectory(): Promise<void> {
		if (await canonical(this.cwd) !== this.cwd || !await available(this.cwd)) {
			throw new Error('The Codex worktree directory changed or is unavailable. Reopen Codex from the Worktrees view.');
		}
	}

	private async connection(): Promise<Server> {
		const name = process.platform === 'win32' && !path.extname(this.executable) ? this.executable + '.exe' : this.executable;
		this.resolvedExecutable ??= await directExecutable(name);
		if (this.closed) {
			throw new Error('The Codex editor has closed.');
		}
		return this.gui.server(this.resolvedExecutable);
	}

	private async attach(): Promise<Server> {
		if (this.server) {
			return this.server;
		}
		await this.verifyDirectory();
		const server = await this.connection();
		if (this.closed) {
			return server;
		}
		const resumed = this.threadId !== undefined;
		const result = record(await server.rpc.request(resumed ? 'thread/resume' : 'thread/start', resumed
			? { threadId: this.threadId, cwd: this.cwd, excludeTurns: true, ...codexLaunchPermission(this.permissionMode) }
			: { cwd: this.cwd, model: this.selectedModel?.model, ...codexLaunchPermission(this.permissionMode) }));
		const thread = record(result?.thread);
		const id = string(thread?.id);
		const cwd = string(result?.cwd);
		if (!id || !cwd || (resumed && id !== this.threadId)) {
			throw new Error('Codex returned an invalid session.');
		}
		if (this.closed || cwd !== this.cwd) {
			await server.rpc.request('thread/unsubscribe', { threadId: id });
			if (cwd !== this.cwd) {
				throw new Error(`Codex opened a different working directory: ${cwd}.`);
			}
			return server;
		}
		this.chatName = string(thread?.name) || this.chatName;
		const model = string(result?.model);
		if (model) {
			this.effectiveModel = { model, effort: string(result?.reasoningEffort) };
		}
		this.threadId = id;
		this.chat.nativeId = id;
		this.panel.stateChanged();
		if (!resumed && this.selectedModel) {
			this.gui.drafts.saveModel('codex', this.chat, this.selectedModel);
		}
		this.saveDraft();
		this.server = server;
		server.threads.set(id, this);
		if (server.models) {
			this.modelCatalog = server.models;
		} else {
			void this.loadModels(false);
		}
		return server;
	}

	private async loadHistory(server: Server): Promise<void> {
		if (this.historyCursor === null) {
			return;
		}
		let result: Page;
		try {
			result = page(await server.rpc.request('thread/turns/list', {
				threadId: this.threadId, cursor: this.historyCursor, limit: 12, itemsView: 'full', sortDirection: 'desc',
			}));
		} catch (error) {
			if (!(error instanceof RpcError) || error.code !== -32601 || this.historyCursor !== undefined) {
				throw error;
			}
			const thread = record(record(await server.rpc.request('thread/read', { threadId: this.threadId, includeTurns: true }))?.thread);
			if (!Array.isArray(thread?.turns)) {
				throw new Error('Codex returned invalid conversation history.');
			}
			result = { data: thread.turns.slice().reverse(), nextCursor: null };
		}
		this.historyCursor = result.nextCursor;
		if (!this.turn) {
			const active = result.data.map(record).find(turn => turn?.status === 'inProgress');
			const id = string(active?.id);
			if (id && id !== this.completedTurn) {
				this.turn = id;
			}
		}
		const prepended = this.transcript.prepend(result.data);
		await hydrateUserRowImages(prepended);
		this.olderRows = [...prepended, ...this.olderRows];
	}

	private skillCatalog(): Promise<CodexSkillCompletion[]> {
		if (this.completionSkills && Date.now() - this.completionSkills.time < 15000) {
			return this.completionSkills.promise;
		}
		const promise = this.connection().then(async server => {
			const result = await server.rpc.request('skills/list', { cwds: [this.cwd], forceReload: true });
			return codexSkillCompletions(result, this.cwd);
		});
		this.completionSkills = { time: Date.now(), promise };
		void promise.catch(() => {
			if (this.completionSkills?.promise === promise) {
				this.completionSkills = undefined;
			}
		});
		return promise;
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
				const items = input.kind === 'reference' ? await this.completion.search(query) : filterChatCompletions((await this.skillCatalog()).map(skill => skill.item), query);
				void this.panel.webview.postMessage({ type: 'completionResults', request, items });
				return;
			}
			const id = string(input.id);
			let inserted: string | undefined;
			if (id && (input.kind === 'file' || input.kind === 'directory' || input.kind === 'symbol')) {
				const symbol = input.kind === 'symbol' ? await this.completion.resolveSymbol(id) : undefined;
				const file = input.kind === 'symbol' ? symbol?.file : await this.completion.resolve(input.kind, id);
				if (file && !this.closed) {
					this.addFiles([file]);
					this.completion.remember(id);
					inserted = symbol?.label ?? '';
				}
			} else if (id) {
				const skill = (await this.skillCatalog()).find(candidate => candidate.item.id === id)?.skill;
				if (skill && !this.closed) {
					this.pickedSkills.set(skill.name, skill);
					inserted = '$' + skill.name + ' ';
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
			this.gui.drafts.saveImages('codex', this.chat, this.draftImages);
		}
		this.draftImageKey = this.chat.nativeId;
		this.gui.drafts.save('codex', this.chat, this.draftText, [...this.attachments.keys()], this.draftImages.length > 0);
	}

	private receive(value: unknown): void {
		const input = record(value);
		switch (input?.type) {
			case 'dropFiles':
				if (Array.isArray(input.uris)) {
					const uris: unknown[] = input.uris;
					this.fileDrops = this.fileDrops.then(() => this.drop(uris));
				}
				break;
			case 'removeFile':
				if (typeof input.relative === 'string' && this.attachments.delete(input.relative)) {
					this.attachmentsChanged = true;
					this.saveDraft();
					this.flushNow();
				}
				break;
			case 'newChat':
				this.gui.newChat(this);
				break;
			case 'copyResponse':
				copyResponse(input.text);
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
					this.gui.drafts.saveImages('codex', this.chat, this.draftImages);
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
				if (this.threadId && !this.server && !this.error) {
					this.run(async () => {
						const server = await this.attach();
						if (!this.closed) {
							await this.loadHistory(server);
						}
					});
				} else {
					if (!this.threadId && !this.resolvedExecutable && !this.prewarming && !this.error) {
						this.prewarming = true;
						void this.connection().then(server => this.loadModelsFrom(server, false)).catch(error => {
							if (!this.closed && !this.operation) {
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
			case 'rowFork':
			case 'rowRewind': {
				const id = string(input.id);
				if (id) {
					this.run(() => this.forkOrRewind(input.type === 'rowFork' ? 'fork' : 'rewind', id));
				}
				break;
			}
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
				if (this.turn && input.steer !== true) {
					const item = this.capturePrompt(text, id, images);
					if (this.queue.add(item)) {
						this.acceptPrompt(item);
					} else {
						this.error = 'The message could not be queued. Remove a queued message and try again.';
					}
					this.flushNow();
				} else if (this.turn && input.steer === true) {
					const expectedTurnId = this.turn;
					const started = this.run(async () => {
						await this.fileDrops;
						const item = this.capturePrompt(text, id, images);
						await this.sendPrompt(item, expectedTurnId);
						this.acceptPrompt(item);
					});
					if (!started) {
						this.rejectSubmission(id);
					}
				} else {
					const started = this.run(async () => {
						await this.fileDrops;
						const item = this.capturePrompt(text, id, images);
						await this.sendPrompt(item);
						this.acceptPrompt(item);
					});
					if (!started) {
						this.rejectSubmission(id);
					}
				}
				break;
			}
			case 'stop':
				if (this.server && this.turn && !this.interrupting) {
					this.queue.pause();
					this.interrupting = true;
					const server = this.server;
					void this.interrupt(server, this.turn).catch(error => {
						this.error = this.gui.report(error);
					}).finally(() => {
						this.interrupting = false;
						this.flushNow();
					});
					this.flushNow();
				}
				break;
			case 'permissions':
				this.flushNow();
				if (!this.closed) void this.panel.webview.postMessage({ type: 'permissionsDone' });
				break;
			case 'selectPermission': {
				const selected = readCodexPermission(input.permission);
				if (!selected || (selected === 'full' && input.confirmed !== true) || this.operation || this.closed) {
					if (!this.closed) {
						void this.panel.webview.postMessage({ type: 'permissionsDone' });
					}
					break;
				}
				this.run(async () => {
					try {
						if (this.permissionMode !== selected) {
							this.permissionMode = selected;
							this.gui.drafts.savePanelPermission('codex', this.chat, selected);
							await this.gui.rememberPermission(selected);
						}
					} finally {
						if (!this.closed) {
							void this.panel.webview.postMessage({ type: 'permissionsDone' });
						}
					}
				});
				break;
			}
			case 'loadModels':
				void this.loadModels(true);
				break;
			case 'selectModel': {
				const model = string(input.model);
				if (model && !this.interrupting && !this.closed) {
					const preferredEffort = string(input.effort) ?? (this.selectedModel ?? this.effectiveModel)?.effort;
					const selection = resolveCodexSelection(this.modelCatalog, model, preferredEffort);
					this.selectedModel = selection;
					this.gui.drafts.saveModel('codex', this.chat, selection);
					void this.gui.rememberModel(selection).then(undefined, error => this.gui.report(error));
					this.flushNow();
				}
				break;
			}
			case 'selectEffort': {
				const effort = string(input.effort);
				const model = (this.selectedModel ?? this.effectiveModel)?.model
					?? this.modelCatalog?.find(item => item.isDefault)?.value
					?? this.modelCatalog?.[0]?.value;
				if (effort && model && !this.interrupting && !this.closed) {
					const selection = resolveCodexSelection(this.modelCatalog, model, effort);
					this.selectedModel = selection;
					this.gui.drafts.saveModel('codex', this.chat, selection);
					void this.gui.rememberModel(selection).then(undefined, error => this.gui.report(error));
					this.flushNow();
				}
				break;
			}
			case 'model':
				this.run(async () => {
					const server = await this.connection();
					const selection = await pickCodexModel(server.rpc, this.cancellation.token, this.selectedModel ?? this.effectiveModel);
					if (selection) {
						this.selectedModel = selection;
						this.gui.drafts.saveModel('codex', this.chat, selection);
						await this.gui.rememberModel(selection);
					}
				});
				break;
			case 'history':
				this.run(async () => this.gui.history(this, await this.connection()));
				break;
			case 'older':
				if (this.server) {
					const server = this.server;
					this.run(() => this.loadHistory(server));
				}
				break;
			case 'approve': {
				const key = string(input.key);
				const decision = string(input.decision);
				const request = key ? this.pending.get(key) : undefined;
				if (request && key && decision) {
					const submission = request.view.form ? readApprovalFormSubmission(input.submission) : undefined;
					if (request.view.form && input.submission !== undefined && !submission) {
						void this.panel.webview.postMessage({ type: 'approvalReset', key, error: 'The answer could not be read. Please try again.' });
					} else if (submission || request.view.decisions.some(option => option.id === decision)) {
						void this.answer(request, decision, submission).catch(error => {
							this.error = this.gui.report(error);
							this.schedule();
						});
					}
				}
				break;
			}
		}
	}

	private async loadModelsFrom(server: Server, reportError: boolean): Promise<void> {
		if (this.closed) {
			return;
		}
		if (server.models) {
			this.modelCatalog = server.models;
			this.schedule();
			return;
		}
		if (this.loadingModels) {
			return;
		}
		this.loadingModels = true;
		this.schedule();
		try {
			const models = await this.gui.models(server);
			if (!this.closed) {
				this.modelCatalog = models;
			}
		} catch (error) {
			if (!this.closed) {
				const text = this.gui.report(error);
				if (reportError) {
					this.error = text;
				}
			}
		} finally {
			this.loadingModels = false;
			this.schedule();
		}
	}

	private async loadModels(reportError: boolean): Promise<void> {
		if (this.closed || this.loadingModels) {
			return;
		}
		if (this.modelCatalog?.length) {
			this.schedule();
			return;
		}
		this.loadingModels = true;
		this.schedule();
		try {
			const server = this.server ?? await this.connection();
			const models = await this.gui.models(server);
			if (!this.closed) {
				this.modelCatalog = models;
			}
		} catch (error) {
			if (!this.closed) {
				const text = this.gui.report(error);
				if (reportError) {
					this.error = text;
				}
			}
		} finally {
			this.loadingModels = false;
			this.schedule();
		}
	}

	private async openDiff(id: string): Promise<void> {
		const changes = this.transcript.diff(id);
		if (changes.length) {
			await this.gui.diffs.openSnapshots(this.cwd, changes);
		}
	}

	private async chatActions(): Promise<void> {
		this.showingChatActions = true;
		try {
			const busy = Boolean(this.turn || this.operation || this.pending.size || this.interrupting);
			const nativeId = this.nativeId() ?? this.threadId ?? this.chat.nativeId;
			const choices = [
				'Copy session ID',
				'Rename chat',
				'Generate title with AI',
				'Export to Markdown',
				...(!busy ? ['Compact context', 'Fork chat'] : []),
				'Copy deep link',
				'View worktree diff',
				...(nativeId ? ['Archive chat', 'Delete chat'] : []),
			];
			const choice = await vscode.window.showQuickPick(choices, { title: 'Codex Chat' }, this.cancellation.token);
			if (!choice || this.closed) {
				return;
			}
			if (choice === 'Copy session ID') {
				await copySessionId(nativeId);
				return;
			}
			if (choice === 'Archive chat' && nativeId) {
				await vscode.commands.executeCommand('worktreeSidebar.archiveSession', { agent: 'codex', cwd: this.cwd, nativeId });
				return;
			}
			if (choice === 'Delete chat' && nativeId) {
				await vscode.commands.executeCommand('worktreeSidebar.deleteSession', { agent: 'codex', cwd: this.cwd, nativeId });
				return;
			}
			if (choice === 'Export to Markdown') {
				await exportSessionToMarkdown(() => this.exportSessionData(), this.cancellation.token);
				return;
			}
			if (choice === 'View worktree diff') {
				await this.verifyDirectory();
				await this.gui.diffs.openWorktree(this.cwd);
				return;
			}
			if (choice === 'Copy deep link') {
				const threadId = this.threadId ?? this.chat.nativeId;
				if (!threadId) {
					void vscode.window.showInformationMessage('Start a chat first to copy its deep link.');
					return;
				}
				const link = codexDeepLink(threadId);
				await vscode.env.clipboard.writeText(link);
				void vscode.window.showInformationMessage(`Copied deep link: ${link}`);
				return;
			}
			if (choice === 'Rename chat') {
				const name = await pickChatName(this.chatName ?? '', this.cancellation.token);
				if (name && !this.closed) {
					await this.persistTitle(name);
				}
				return;
			}
			if (choice === 'Generate title with AI') {
				await this.generateTitleNow();
				return;
			}
			if (choice === 'Fork chat') {
				this.run(() => this.forkOrRewind('fork'));
				return;
			}
			if (choice === 'Compact context' && this.threadId && !this.turn && !this.pending.size) {
				this.run(async () => {
					if (!this.threadId || this.turn || this.pending.size) {
						return;
					}
					const server = await this.attach();
					if (this.threadId && !this.closed) {
						await compactCodexChat(server.rpc, this.threadId);
					}
				});
			}
		} catch (error) {
			if (!this.closed) {
				void vscode.window.showErrorMessage(this.gui.report(error));
			}
		} finally {
			this.showingChatActions = false;
		}
	}

	private async forkOrRewind(action: 'fork' | 'rewind', rowId?: string): Promise<void> {
		if (!this.threadId || this.turn || this.pending.size) {
			return;
		}
		const row = rowId ? this.transcript.all().find(candidate => candidate.id === rowId && candidate.turnId) : undefined;
		if (rowId && !row?.turnId) {
			return;
		}
		if (action === 'rewind') {
			const confirmed = await vscode.window.showWarningMessage(
				'Rewind this conversation and remove the selected turn and all later messages? Worktree changes will remain.',
				{ modal: true }, 'Rewind');
			if (confirmed !== 'Rewind' || !row?.turnId) {
				return;
			}
		}
		if (this.closed) {
			return;
		}
		await this.verifyDirectory();
		const server = await this.attach();
		if (action === 'fork') {
			const id = await forkCodexChat(server.rpc, {
				threadId: this.threadId, cwd: this.cwd,
				beforeTurnId: row?.label === 'You' ? row.turnId : undefined,
				lastTurnId: row && row.label !== 'You' ? row.turnId : undefined,
			}, codexLaunchPermission(this.permissionMode));
			await server.rpc.request('thread/unsubscribe', { threadId: id });
			if (!this.closed) {
				this.gui.openFork(this, id);
			}
		} else if (row?.turnId) {
			await revertCodexChat(server.rpc, this.threadId, row.turnId);
			this.transcript.clear();
			this.olderRows = [];
			this.historyCursor = undefined;
			this.usage = undefined;
			try {
				await this.loadHistory(server);
			} finally {
				if (this.ready && !this.closed) {
					this.reset = true;
					this.flushNow();
				}
			}
		}
	}

	private capturePrompt(text: string, id: string, images: DraftImage[]): CodexPrompt {
		const words = new Set(text.split(/\s+/));
		return { id, text, input: {
			files: [...this.attachments.values()], images,
			skills: [...this.pickedSkills.values()].filter(skill => words.has('$' + skill.name)),
		} };
	}

	private acceptPrompt(item: CodexPrompt): void {
		this.sent = item.id;
		if (this.draftText === item.text) {
			this.draftText = '';
		}
		if (item.input.images.length && this.draftImages.length) {
			const sent = new Set(item.input.images.map(image => image.id));
			this.draftImages = this.draftImages.filter(image => !sent.has(image.id));
			this.gui.drafts.saveImages('codex', this.chat, this.draftImages);
		}
		for (const file of item.input.files) {
			if (this.attachments.get(file.relative) === file) {
				this.attachments.delete(file.relative);
				this.attachmentsChanged = true;
			}
		}
		this.saveDraft();
	}

	private async sendPrompt(item: CodexPrompt, expectedTurnId?: string): Promise<void> {
		if (this.closed) {
			return;
		}
		if (this.server) {
			await this.verifyDirectory();
		}
		const server = await this.attach();
		if (this.closed) {
			return;
		}
		const prompt = withFileReferences(item.text, item.input.files.map(file => file.relative));
		const words = new Set(item.text.split(/\s+/));
		const input = [...(prompt ? [{ type: 'text', text: prompt, text_elements: [] }] : []), ...item.input.skills.filter(skill => words.has('$' + skill.name)), ...item.input.images.map(codexImageInput)];
		if (expectedTurnId) {
			await server.rpc.request('turn/steer', { threadId: this.threadId, expectedTurnId, clientUserMessageId: item.id, input });
			return;
		}
		const result = record(await server.rpc.request('turn/start', {
			threadId: this.threadId, cwd: this.cwd, clientUserMessageId: item.id,
			...this.selectedModel, ...codexTurnPermission(this.permissionMode, this.cwd), input,
		}));
		const turn = record(result?.turn);
		const id = string(turn?.id);
		if (!id) {
			throw new Error('Codex returned an invalid turn.');
		}
		if (id !== this.completedTurn && turn?.status === 'inProgress') {
			this.turn = id;
			this.transcript.activity.start(id, turn);
		}
	}

	private drainQueue(): void {
		if (this.closed || this.turn || this.operation || this.pending.size || this.interrupting) {
			return;
		}
		const item = this.queue.next();
		if (item) {
			this.run(async () => {
				try {
					await this.sendPrompt(item);
				} catch (error) {
					this.queue.fail(item);
					throw error;
				}
			});
		}
	}

	private rejectSubmission(id: string): void {
		if (this.closed) {
			return;
		}
		void this.panel.webview.postMessage({ type: 'sendRejected', submission: id });
		this.flushNow();
	}

	private run(action: () => Promise<void>): boolean {
		if (this.operation || this.closed) {
			return false;
		}
		this.error = undefined;
		this.operation = action().catch(error => {
			this.error = this.gui.report(error);
		}).finally(() => {
			this.operation = undefined;
			this.flushNow();
			this.drainQueue();
		});
		this.flushNow();
		return true;
	}

	event(event: ServerEvent): void {
		const { method, params, id } = event;
		if (id !== undefined) {
			this.request(event, id);
			return;
		}
		switch (method) {
			case 'thread/tokenUsage/updated':
				this.usage = codexContextUsage(params);
				break;
			case 'turn/started': {
				const turn = record(params.turn);
				const id = string(turn?.id);
				if (id && id !== this.completedTurn) {
					this.turn = id;
					this.transcript.activity.start(id, turn);
				}
				this.error = undefined;
				break;
			}
			case 'turn/completed': {
				const turn = record(params.turn);
				const id = string(turn?.id);
				const status = string(turn?.status);
				const interrupted = this.interrupting || status === 'interrupted' || status === 'cancelled';
				if (id) {
					this.transcript.activity.finish(id, status ?? (interrupted ? 'interrupted' : 'completed'), turn);
				}
				if (id === this.turn) {
					this.turn = undefined;
				}
				this.completedTurn = id;
				const error = string(record(turn?.error)?.message);
				if (error) {
					this.error = error;
					this.queue.pause();
				}
				if (!this.closed && !interrupted && !this.queue.hasReady()) {
					this.gui.notify('completed');
				}
				if (!this.closed && !interrupted && !error) {
					this.triggerAutoName();
				}
				break;
			}
			case 'serverRequest/resolved':
				this.pending.delete(JSON.stringify(params.requestId));
				this.approvalsChanged = true;
				break;
			default: {
				if (!this.transcript.event(method, params)) {
					return;
				}
				if ((method === 'item/started' || method === 'item/completed') && record(params.item)?.type === 'userMessage') {
					const turnId = string(params.turnId);
					const itemId = string(record(params.item)?.id);
					const row = turnId && itemId ? this.transcript.get(JSON.stringify([turnId, itemId])) : undefined;
					if (row?.label === 'You') {
						void hydrateUserRowImages([row]).then(updated => {
							if (updated.length && !this.closed) {
								for (const changed of updated) {
									this.transcript.markChanged(changed);
								}
								this.schedule();
							}
						});
					}
				}
				break;
			}
		}
		this.schedule();
		this.drainQueue();
	}

	private request(event: ServerEvent, id: RpcId): void {
		const { method, params } = event;
		const key = JSON.stringify(id);
		const reason = string(params.reason);
		let view: Approval;
		let sound: NotificationSoundEvent;
		switch (method) {
			case 'item/commandExecution/requestApproval':
			case 'item/fileChange/requestApproval': {
				const command = method === 'item/commandExecution/requestApproval';
				const network = record(params.networkApprovalContext);
				const turnId = string(params.turnId);
				const itemId = string(params.itemId);
				const diff = !command && turnId && itemId ? this.transcript.fileChange(turnId, itemId) : undefined;
				const detail = [string(params.command), string(params.cwd), string(network?.host), string(params.grantRoot), reason, diff].filter(Boolean).join('\n');
				const decisions = [
					{ id: 'accept', label: 'Allow once' },
					{ id: 'decline', label: 'Decline' },
					{ id: 'cancel', label: 'Cancel turn' },
				].filter(option => !Array.isArray(params.availableDecisions) || params.availableDecisions.includes(option.id));
				if (!decisions.length) {
					this.server?.rpc.reject(id, 'No supported approval decision is available.');
					return;
				}
				view = { key, title: command ? 'Command approval' : 'File change approval', detail, decisions };
				sound = 'approval';
				break;
			}
			case 'item/tool/requestUserInput':
				view = codexUserInputApprovalView(key, params.questions);
				sound = 'question';
				break;
			case 'mcpServer/elicitation/request': {
				const serverName = string(params.serverName);
				view = elicitationApprovalView(key, serverName ? `Codex (${serverName})` : 'Codex', params);
				sound = 'question';
				break;
			}
			default:
				this.server?.rpc.reject(id, `Unsupported Codex request: ${method}`);
				this.error = `This Codex request is unavailable in the GUI: ${method}.`;
				this.schedule();
				return;
		}
		this.pending.set(key, { id, view, event });
		this.approvalsChanged = true;
		if (!this.closed) {
			this.gui.notify(sound);
		}
		this.schedule();
	}

	private async answer(request: PendingApproval, decision: string, submission?: ApprovalFormSubmission): Promise<void> {
		const server = this.server;
		if (!server) {
			return;
		}
		const key = request.view.key;
		if (request.event.method === 'item/tool/requestUserInput' || request.event.method === 'mcpServer/elicitation/request') {
			if (this.answering.has(key)) {
				return;
			}
			this.answering.add(key);
			try {
				if (request.event.method === 'item/tool/requestUserInput') {
					const answers = submission
						? resolveCodexUserInputSubmission(request.event.params.questions, submission)
						: await resolveCodexUserInputDecision(
							request.event.params.questions,
							decision,
							this.cancellation.token,
						);
					if (answers === undefined) {
						if (!this.closed && this.pending.get(key) === request) {
							void this.panel.webview.postMessage({ type: 'approvalReset', key });
						}
						return;
					}
					if (this.closed || this.server !== server || this.pending.get(key) !== request) {
						return;
					}
					server.rpc.reply(request.id, { answers });
					this.pending.delete(key);
					this.approvalsChanged = true;
					this.flushNow();
				} else {
					const outcome = submission
						? await resolveElicitationSubmission(request.event.params, submission)
						: await resolveElicitationDecision(
							request.event.params,
							decision,
							this.cancellation.token,
						);
					if (outcome === undefined) {
						if (!this.closed && this.pending.get(key) === request) {
							void this.panel.webview.postMessage({ type: 'approvalReset', key });
						}
						return;
					}
					if (this.closed || this.server !== server || this.pending.get(key) !== request) {
						return;
					}
					server.rpc.reply(request.id, {
						action: outcome.action,
						content: outcome.content ?? null,
						_meta: null,
					});
					this.pending.delete(key);
					this.approvalsChanged = true;
					this.flushNow();
				}
			} catch (error) {
				if (!this.closed && this.pending.get(key) === request) {
					void this.panel.webview.postMessage({ type: 'approvalReset', key, error: message(error) });
				}
			} finally {
				this.answering.delete(key);
			}
			return;
		}
		this.pending.delete(key);
		this.approvalsChanged = true;
		this.flushNow();
		server.rpc.reply(request.id, { decision });
	}

	private async interrupt(server: Server, turnId: string): Promise<void> {
		await server.rpc.request('turn/interrupt', { threadId: this.threadId, turnId });
	}

	disconnected(error: Error): void {
		this.server = undefined;
		this.queue.pause();
		if (this.turn) {
			this.transcript.activity.finish(this.turn, 'disconnected');
		}
		this.turn = undefined;
		this.pending.clear();
		this.approvalsChanged = true;
		this.error = this.gui.report(error);
		this.schedule();
	}

	private syncPanelMeta(): void {
		const model = this.selectedModel ?? this.effectiveModel;
		this.panel.updateSession(this.chatName, Boolean(this.turn), {
			waitingApproval: this.pending.size > 0,
			nativeId: this.nativeId(),
			isBlank: !this.hasConversation(),
			agentId: 'codex',
			modelLabel: model?.model,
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
		if (this.flushTimer) {
			clearTimeout(this.flushTimer);
			this.flushTimer = undefined;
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
		if (this.flushTimer) {
			return;
		}
		this.flushTimer = setTimeout(() => {
			this.flushTimer = undefined;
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

	private publish(reset: boolean): void {
		this.reset = false;
		const changes = this.transcript.drain();
		const older = this.olderRows;
		this.olderRows = [];
		const approvals = reset || this.approvalsChanged ? [...this.pending.values()].map(request => request.view) : undefined;
		this.approvalsChanged = false;
		const attachments = reset || this.attachmentsChanged ? [...this.attachments.keys()] : undefined;
		this.attachmentsChanged = false;
		void this.panel.webview.postMessage({
			type: 'update', reset, chat: this.chat, draft: reset ? this.draftText : undefined, draftImages: reset ? this.draftImages : undefined, approvals, attachments, sent: this.sent, queue: this.queue.view(),
			rows: reset ? this.transcript.all() : changes.rows,
			turns: this.transcript.activity.drain(reset),
			activeTurn: this.turn,
			deltas: reset ? undefined : changes.deltas,
			older: reset ? undefined : older,
			state: {
				status: this.interrupting ? 'Stopping…' : this.turn ? 'Codex is working…' : this.operation ? 'Loading…' : 'Preparing Codex…',
				waitingApproval: this.pending.size > 0,
				preparing: this.prewarming,
				busy: Boolean(this.operation || this.turn),
				canStop: Boolean(this.turn && !this.interrupting),
				chatName: this.chatName, usage: this.usage,
				canQueue: Boolean(this.turn && !this.interrupting),
				canSteer: Boolean(this.turn && !this.operation && !this.interrupting && !this.pending.size),
				model: this.selectedModel ?? this.effectiveModel,
				modelPicker: codexModelPickerState(this.modelCatalog, this.selectedModel ?? this.effectiveModel, this.loadingModels || this.prewarming),
				permission: codexPermissionLabel(this.permissionMode),
				permissionPicker: codexPermissionPicker(this.permissionMode, Boolean(this.operation)),
				canImages: true, canFork: Boolean(this.threadId),
				hasOlder: typeof this.historyCursor === 'string',
				error: this.error,
			},
		});
	}

	private dispose(): void {
		this.closed = true;
		this.cancellation.cancel();
		this.cancellation.dispose();
		clearTimeout(this.flushTimer);
		this.released = this.release();
	}

	private async release(): Promise<void> {
		await this.operation;
		const { server, threadId, turn, resolvedExecutable } = this;
		if (server && threadId) {
			try {
				if (turn) {
					await this.interrupt(server, turn);
				}
			} catch (error) {
				this.gui.report(error);
			} finally {
				server.threads.delete(threadId);
				try {
					await server.rpc.request('thread/unsubscribe', { threadId });
				} catch (error) {
					this.gui.report(error);
				}
			}
		}
		this.gui.remove(this);
		if (resolvedExecutable) {
			this.gui.idle(resolvedExecutable);
		}
	}
}
