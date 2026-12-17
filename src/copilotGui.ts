import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import type {
	ChatInputAnswer,
	ChatInputAnswerState,
	ChatInputAnswerValueKind,
	ChatInputQuestion,
	ChatInputRequest,
	ChatInputResponseKind,
	ChatState,
	StringOrMarkdown,
} from '@microsoft/agent-host-protocol' with { 'resolution-mode': 'import' };
import { AgentDock, AgentPanel, Surface } from './agentPanel';
import { agentEditorHtml, openTranscriptLink } from './agentEditor';
import { agentIcon } from './agentIcons';
import { pickChatName } from './chatActions';
import { copyResponse, withFileReferences } from './chatComposer';
import { parseChatImages } from './chatImages';
import { droppedWorktreeFile, WorktreeForFile, WorktreeCompletion, filterChatCompletions } from './chatCompletion';
import { ChatDrafts, ChatIdentity, ChatModel, DraftImage, newChatIdentity, readChatModel, readDraftImages } from './chatDrafts';
import { ApprovalForm, ApprovalFormField, ApprovalFormSubmission, readApprovalFormSubmission } from './chatQuestions';
import { CopilotHost, copilotAllHistory, copilotHistory, localTransport } from './copilotHost';
import { available, canonical, contains } from './git';
import { ChatDriver, HandoffMessage, HandoffSnapshot } from './handoff';
import { needsAutoTitle, sanitizeSessionTitle, SessionNamer } from './sessionNaming';
import { message, record } from './stdioRpc';
import { WorktreeNode, worktreeName } from './tree';

export function connectCopilot() {
	const cli = path.join(vscode.env.appRoot, 'bin', process.platform === 'win32' ? 'code-tunnel.exe' : 'code-tunnel');
	return localTransport(cli);
}

function plain(value: StringOrMarkdown) {
	return typeof value === 'string' ? value : value.markdown;
}

const turnStatus = { complete: 'completed', cancelled: 'interrupted', error: 'failed' };
const INPUT_KEY_PREFIX = 'input:';
const RECONNECT_DELAYS_MS = [800, 1500, 3000, 5000];

function formatInputAnswer(answer: ChatInputAnswer, question?: ChatInputQuestion): string {
	if (answer.state === 'skipped') {
		return answer.freeformValues?.length ? answer.freeformValues.join(', ') : 'Skipped';
	}
	const val = answer.value;
	switch (val.kind) {
		case 'text':
			return val.value;
		case 'number':
			return String(val.value);
		case 'boolean':
			return val.value ? 'Yes' : 'No';
		case 'selected': {
			const label = question && (question.kind === 'single-select' || question.kind === 'multi-select')
				? question.options.find(item => item.id === val.value)?.label
				: undefined;
			const parts = [label || val.value, ...(val.freeformValues ?? [])].filter(Boolean);
			return parts.join(', ');
		}
		case 'selected-many': {
			const labels = val.value.map(id =>
				question && (question.kind === 'single-select' || question.kind === 'multi-select')
					? (question.options.find(item => item.id === id)?.label ?? id)
					: id,
			);
			const parts = [...labels, ...(val.freeformValues ?? [])].filter(Boolean);
			return parts.join(', ');
		}
		default:
			return '';
	}
}

function formatInputRequestDetail(request: ChatInputRequest): string {
	const lines: string[] = [];
	if (request.message?.trim()) lines.push(request.message.trim());
	if (request.url) lines.push(request.url);
	for (const question of request.questions ?? []) {
		const heading = question.title && question.title !== question.message
			? `${question.title}: ${question.message}`
			: (question.message || question.title || question.id);
		if (heading) lines.push(heading);
		if ((question.kind === 'single-select' || question.kind === 'multi-select') && question.options.length) {
			for (const option of question.options) {
				const suffix = option.description ? ` — ${option.description}` : '';
				lines.push(`• ${option.label}${suffix}`);
			}
		}
	}
	return lines.join('\n');
}

function inputApprovalDecisions(request: ChatInputRequest): { id: string; label: string }[] {
	const questions = request.questions ?? [];
	if (!request.url && questions.length === 1) {
		const [only] = questions;
		if (only.kind === 'single-select' && only.options.length > 0 && only.options.length <= 4) {
			const decisions = only.options.map((option, index) => ({
				id: `option:${index}`,
				label: option.label,
			}));
			if (only.allowFreeformInput) {
				decisions.push({ id: 'custom', label: 'Other…' });
			}
			decisions.push({ id: 'decline', label: 'Dismiss' });
			return decisions;
		}
		if (only.kind === 'boolean') {
			return [
				{ id: 'bool:true', label: 'Yes' },
				{ id: 'bool:false', label: 'No' },
				{ id: 'decline', label: 'Dismiss' },
			];
		}
	}
	if (request.url && questions.length === 0) {
		return [
			{ id: 'openUrl', label: 'Open URL & Accept' },
			{ id: 'decline', label: 'Decline' },
		];
	}
	return [
		{ id: 'answer', label: 'Answer' },
		{ id: 'decline', label: 'Dismiss' },
	];
}

function copilotInputApprovalForm(request: ChatInputRequest): ApprovalForm {
	const fields: ApprovalFormField[] = (request.questions ?? []).map(question => {
		const title = question.title?.trim() || question.message || question.id;
		const description = question.title?.trim() && question.message && question.title.trim() !== question.message
			? question.message
			: undefined;
		switch (question.kind) {
			case 'text':
				return {
					id: question.id,
					kind: 'text',
					title,
					description,
					required: question.required,
					min: question.min,
					max: question.max,
					defaultValue: question.defaultValue,
				};
			case 'number':
			case 'integer':
				return {
					id: question.id,
					kind: question.kind,
					title,
					description,
					required: question.required,
					min: question.min,
					max: question.max,
					defaultValue: question.defaultValue,
				};
			case 'boolean':
				return {
					id: question.id,
					kind: 'boolean',
					title,
					description,
					required: question.required,
					allowCustom: true,
					defaultValue: question.defaultValue,
				};
			case 'single-select':
				return {
					id: question.id,
					kind: 'single-select',
					title,
					description,
					required: question.required,
					allowCustom: true,
					options: question.options.map(option => ({
						value: option.id,
						label: option.label,
						description: option.description,
						recommended: option.recommended,
					})),
				};
			case 'multi-select':
				return {
					id: question.id,
					kind: 'multi-select',
					title,
					description,
					required: question.required,
					allowCustom: true,
					min: question.min,
					max: question.max,
					options: question.options.map(option => ({
						value: option.id,
						label: option.label,
						description: option.description,
						recommended: option.recommended,
					})),
				};
			default: {
				const fallback = question as { id: string; required?: boolean };
				return {
					id: fallback.id,
					kind: 'text',
					title,
					description,
					required: fallback.required,
				};
			}
		}
	});
	const isUrlOnly = Boolean(request.url) && fields.length === 0;
	return {
		message: request.message?.trim() || undefined,
		url: request.url,
		fields,
		submitLabel: isUrlOnly ? 'Open URL & Accept' : (fields.length ? 'Submit' : 'Accept'),
		dismissLabel: isUrlOnly ? 'Decline' : 'Dismiss',
	};
}

export function buildCopilotInputAnswers(
	request: ChatInputRequest,
	submission: ApprovalFormSubmission,
): Record<string, ChatInputAnswer> {
	const submitted = 'submitted' as ChatInputAnswerState.Submitted;
	const skipped = 'skipped' as ChatInputAnswerState.Skipped;
	const answers: Record<string, ChatInputAnswer> = {};
	const incoming = submission.answers ?? {};

	for (const question of request.questions ?? []) {
		const entry = incoming[question.id];
		if (!entry || entry.skipped) {
			answers[question.id] = { state: skipped };
			continue;
		}
		const custom = entry.custom?.trim();
		switch (question.kind) {
			case 'text': {
				const text = typeof entry.value === 'string' ? entry.value : (custom ?? '');
				if (!text.trim() && !question.required) {
					answers[question.id] = { state: skipped };
				} else {
					answers[question.id] = {
						state: submitted,
						value: { kind: 'text' as ChatInputAnswerValueKind.Text, value: text },
					};
				}
				break;
			}
			case 'number':
			case 'integer': {
				const num = typeof entry.value === 'number'
					? entry.value
					: (typeof entry.value === 'string' && entry.value.trim() ? Number(entry.value.trim()) : undefined);
				if (num === undefined || !Number.isFinite(num)) {
					answers[question.id] = { state: skipped };
				} else {
					answers[question.id] = {
						state: submitted,
						value: {
							kind: 'number' as ChatInputAnswerValueKind.Number,
							value: question.kind === 'integer' ? Math.trunc(num) : num,
						},
					};
				}
				break;
			}
			case 'boolean': {
				if (typeof entry.value === 'boolean') {
					answers[question.id] = {
						state: submitted,
						value: { kind: 'boolean' as ChatInputAnswerValueKind.Boolean, value: entry.value },
					};
				} else if (custom) {
					answers[question.id] = { state: skipped, freeformValues: [custom] };
				} else {
					answers[question.id] = { state: skipped };
				}
				break;
			}
			case 'single-select': {
				const selected = typeof entry.value === 'string' ? entry.value : '';
				if (custom && !selected) {
					answers[question.id] = {
						state: submitted,
						value: { kind: 'selected' as ChatInputAnswerValueKind.Selected, value: '', freeformValues: [custom] },
					};
				} else if (selected) {
					answers[question.id] = {
						state: submitted,
						value: {
							kind: 'selected' as ChatInputAnswerValueKind.Selected,
							value: selected,
							...(custom ? { freeformValues: [custom] } : {}),
						},
					};
				} else {
					answers[question.id] = { state: skipped };
				}
				break;
			}
			case 'multi-select': {
				const selected = Array.isArray(entry.value) ? entry.value : [];
				if (selected.length || custom) {
					answers[question.id] = {
						state: submitted,
						value: {
							kind: 'selected-many' as ChatInputAnswerValueKind.SelectedMany,
							value: selected,
							...(custom ? { freeformValues: [custom] } : {}),
						},
					};
				} else {
					answers[question.id] = { state: skipped };
				}
				break;
			}
		}
	}
	return answers;
}

export function formatCopilotTranscript(state: ChatState, reset: boolean) {
	const rows: { id: string; turnId: string; label: string; text: string; images?: string[]; folded?: boolean; status?: string }[] = [];
	const approvals: { key: string; title: string; detail: string; decisions: { id: string; label: string }[]; form?: ApprovalForm }[] = [];
	const completed = reset ? state.turns : state.turns.slice(-1);
	const visible = state.activeTurn ? [...completed, state.activeTurn] : completed;
	const turns = visible.map(turn => ({
		id: turn.id,
		status: 'state' in turn ? turnStatus[turn.state] : 'inProgress',
		startedAt: turn.startedAt ? Date.parse(turn.startedAt) : undefined,
		durationMs: 'duration' in turn ? turn.duration : undefined,
	}));
	for (const turn of visible) {
		const turnId = turn.id;
		const images = turn.message.attachments?.flatMap(item => item.type === 'embeddedResource' && item.contentType.startsWith('image/')
			? ['data:' + item.contentType + ';base64,' + item.data] : []);
		rows.push({ id: turnId + ':user', turnId, label: 'You', text: turn.message.text, images });
		for (const [index, part] of turn.responseParts.entries()) {
			const id = turnId + ':' + index;
			switch (part.kind) {
				case 'markdown':
					rows.push({ id, turnId, label: 'Copilot', text: part.content });
					break;
				case 'reasoning':
					rows.push({ id, turnId, label: 'Reasoning', text: part.content, folded: true });
					break;
				case 'error':
					rows.push({ id, turnId, label: 'Error', text: part.error.message, status: 'failed' });
					break;
				case 'systemNotification':
					rows.push({ id, turnId, label: 'Copilot', text: plain(part.content) });
					break;
				case 'toolCall': {
					const call = part.toolCall;
					const text = call.invocationMessage ? plain(call.invocationMessage) : call.displayName;
					rows.push({ id, turnId, label: call.displayName, text, folded: true, status: call.status });
					if (turn === state.activeTurn && (call.status === 'pending-confirmation' || call.status === 'pending-result-confirmation')) {
						const options = call.status === 'pending-confirmation' ? call.options : undefined;
						approvals.push({
							key: call.toolCallId, title: call.displayName,
							detail: typeof call.toolInput === 'string' ? text + '\n' + call.toolInput : text,
							decisions: options?.length ? options.map(({ id, label }) => ({ id, label }))
								: [{ id: 'allow', label: 'Allow once' }, { id: 'deny', label: 'Deny' }],
						});
					}
					break;
				}
				case 'inputRequest': {
					const request = part.request;
					const detail = formatInputRequestDetail(request);
					const answerLines: string[] = [];
					if (part.response === 'accept' && request.answers) {
						for (const question of request.questions ?? []) {
							const answer = request.answers[question.id];
							if (!answer) continue;
							const heading = question.title || question.message || question.id;
							answerLines.push(`${heading}: ${formatInputAnswer(answer, question)}`);
						}
					} else if (part.response === 'decline' || part.response === 'cancel') {
						answerLines.push(part.response === 'decline' ? 'Declined' : 'Cancelled');
					}
					const text = [detail || 'Copilot needs input', ...answerLines].filter(Boolean).join('\n');
					const status = part.response === undefined
						? 'pending-confirmation'
						: part.response === 'accept' ? 'completed' : 'cancelled';
					rows.push({ id, turnId, label: 'Ask User', text, folded: true, status });
					if (turn === state.activeTurn && part.response === undefined) {
						const singleTitle = request.questions?.length === 1 ? request.questions[0].title?.trim() : undefined;
						approvals.push({
							key: INPUT_KEY_PREFIX + request.id,
							title: singleTitle || 'Copilot needs input',
							detail,
							decisions: inputApprovalDecisions(request),
							form: copilotInputApprovalForm(request),
						});
					}
					break;
				}
			}
		}
	}
	return { rows, approvals, turns };
}

const modelPreference = 'copilotGui.defaultModel';

export const copilotWebviewType = 'worktreeSidebar.copilotGui';

export class CopilotGui {
	private readonly panels = new Set<AgentPanel>();
	private readonly sessionPanels = new Map<AgentPanel, CopilotSession>();
	drafts?: ChatDrafts;
	namer?: SessionNamer;
	private onTitleChanged?: (cwd: string) => void;
	constructor(private readonly media: vscode.Uri, private readonly dock: AgentDock, private readonly changed: () => void, private readonly log: vscode.LogOutputChannel,
		private readonly preferences: vscode.Memento, private readonly worktreeForFile: WorktreeForFile) {}

	setNaming(drafts: ChatDrafts, namer: SessionNamer, onTitleChanged?: (cwd: string) => void): void {
		this.drafts = drafts;
		this.namer = namer;
		this.onTitleChanged = onTitleChanged;
	}

	notifyTitleChanged(cwd: string): void {
		this.onTitleChanged?.(cwd);
	}

	reportError(error: unknown): void {
		this.log.error(`Copilot: ${message(error)}`);
	}

	async renameSessionTitle(cwd: string, sessionId: string, title: string): Promise<void> {
		const trimmed = title.trim();
		if (!trimmed) return;
		await this.drafts?.rename('copilot', { key: sessionId, cwd, nativeId: sessionId }, trimmed);
		for (const [panel, session] of this.sessionPanels) {
			if (panel.cwd === cwd && (session.chat.nativeId === sessionId || session.nativeId() === sessionId)) {
				session.applyExternalTitle(trimmed);
				await this.drafts?.rename('copilot', session.chat, trimmed);
			}
		}
		this.notifyTitleChanged(cwd);
	}

	choices(node: WorktreeNode) {
		return [...this.panels].filter(panel => panel.cwd === node.location).sort((a, b) => b.lastFocus - a.lastFocus)
			.map(panel => ({ label: panel.title, focus: () => panel.reveal() }));
	}

	inDirectory(location: string) {
		return [...this.panels].some(panel => contains(location, panel.cwd));
	}

	open(node: WorktreeNode, fresh: boolean) {
		const existing = this.choices(node)[0];
		if (!fresh && existing) return existing.focus();
		this.create(node.location, worktreeName(node.entry));
	}

	restore(surface: Surface, chat: ChatIdentity, branch: string) {
		const existing = chat.nativeId ? this.matchingBySession(chat.cwd, chat.nativeId) : undefined;
		if (existing) {
			if ('onDidChangeViewState' in surface) {
				surface.dispose();
				existing.reveal();
			} else {
				void this.dock.show(existing);
			}
			return;
		}
		this.create(chat.cwd, branch, chat, surface);
	}

	async listHistory(cwd: string, signal?: AbortSignal) {
		const result = await copilotHistory(await connectCopilot(), cwd, signal);
		return {
			items: result.items.map(item => {
				const localName = this.drafts?.name('copilot', { key: item.sessionId, cwd: item.cwd ?? cwd, nativeId: item.sessionId })?.trim();
				return localName ? { ...item, label: localName } : item;
			}),
		};
	}

	async listAllHistory(signal?: AbortSignal) {
		const result = await copilotAllHistory(await connectCopilot(), signal);
		return {
			items: result.items.map(item => {
				const localName = item.cwd
					? this.drafts?.name('copilot', { key: item.sessionId, cwd: item.cwd, nativeId: item.sessionId })?.trim()
					: undefined;
				return localName ? { ...item, label: localName } : item;
			}),
		};
	}

	defaultModelPreference(): ChatModel | undefined {
		return readChatModel(this.preferences.get(modelPreference));
	}

	async rememberModel(model: ChatModel) {
		await this.preferences.update(modelPreference, model);
	}

	matchingBySession(cwd: string, sessionId: string): AgentPanel | undefined {
		for (const [panel, session] of this.sessionPanels) {
			if (panel.cwd === cwd && (session.chat.nativeId === sessionId || session.nativeId() === sessionId)) {
				return panel;
			}
		}
		return undefined;
	}

	async pickHistory(cwd: string, branch: string, target?: 'sidebar' | 'editor', current?: string) {
		const { items } = await this.listHistory(cwd);
		const choices = items.filter(item => item.sessionId !== current);
		if (!choices.length) {
			void vscode.window.showInformationMessage(`No other Copilot history for ${branch}.`);
			return;
		}
		const choice = await vscode.window.showQuickPick(choices, {
			title: `Copilot History · ${branch}`, matchOnDescription: true,
		});
		if (choice) await this.resumeHistory(cwd, branch, choice.sessionId, target);
	}

	async resumeHistory(cwd: string, branch: string, sessionId: string, target?: 'sidebar' | 'editor') {
		const existing = this.matchingBySession(cwd, sessionId);
		if (existing) {
			if (target === 'sidebar' && !existing.inSidebar) {
				await this.dock.show(existing);
			} else {
				existing.reveal();
			}
			return;
		}
		return this.dock.open(() => this.create(cwd, branch, newChatIdentity(cwd, sessionId)), target);
	}

	attachSurface(
		panel: AgentPanel,
		cwd: string,
		branch: string,
		options?: {
			sessionId?: string;
			chat?: ChatIdentity;
			initialDraft?: string;
			initialFiles?: readonly string[];
			initialImages?: DraftImage[];
			initialModel?: ChatModel;
			initialPermission?: string;
			onNewChat?: () => void;
			onHistory?: (current?: string) => Promise<void>;
		},
	): ChatDriver {
		const chat = options?.chat ?? newChatIdentity(cwd, options?.sessionId);
		const session = new CopilotSession(
			this,
			panel,
			branch,
			chat,
			this.preferences,
			this.worktreeForFile,
			options?.onNewChat ?? (() => this.create(cwd, branch)),
			options?.onHistory ?? (current => this.pickHistory(cwd, branch, panel.inSidebar ? 'sidebar' : 'editor', current)),
			options?.initialModel,
			options?.initialPermission,
		);
		if (options?.initialDraft !== undefined || options?.initialFiles?.length || options?.initialImages?.length) {
			session.setInitialDraft(options.initialDraft ?? '', options.initialFiles, options.initialImages);
		}
		this.panels.add(panel);
		this.sessionPanels.set(panel, session);
		panel.onDidDispose(() => {
			this.panels.delete(panel);
			this.sessionPanels.delete(panel);
			void session.dispose().catch(error => this.log.error(message(error)));
			this.changed();
		});
		panel.updateSession(undefined, false, {
			agentId: 'copilot',
			nativeId: session.nativeId(),
			isBlank: !session.hasConversation(),
			waitingApproval: false,
		});
		this.changed();
		return session;
	}

	private create(cwd: string, branch: string, chat = newChatIdentity(cwd), restored?: Surface) {
		let number = 1;
		const titles = new Set([...this.panels].filter(panel => panel.cwd === cwd).map(panel => panel.title));
		while (titles.has(`Copilot · ${branch} #${number}`)) number++;
		const panel = new AgentPanel(cwd, copilotWebviewType, `Copilot · ${branch} #${number}`,
			{ enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [this.media] }, restored, this.dock);
		panel.iconPath = agentIcon(vscode.Uri.joinPath(this.media, '..'), 'copilot');
		this.panels.add(panel);
		const session = new CopilotSession(this, panel, branch, chat, this.preferences, this.worktreeForFile, () => {
			const start = () => this.create(cwd, branch);
			if (panel.inSidebar) {
				void this.dock.open(start, 'sidebar');
			} else {
				start();
			}
		}, current => this.pickHistory(cwd, branch, panel.inSidebar ? 'sidebar' : 'editor', current));
		this.sessionPanels.set(panel, session);
		panel.serialize = () => ({ agent: 'copilot', chat: { ...session.chat } });
		panel.onDidDispose(() => {
			this.panels.delete(panel);
			this.sessionPanels.delete(panel);
			void session.dispose().catch(error => this.log.error(message(error)));
			this.changed();
		});
		panel.updateSession(undefined, false, { agentId: 'copilot', nativeId: chat.nativeId, isBlank: !chat.nativeId });
		panel.webview.html = agentEditorHtml(panel.webview, this.media, branch, cwd, { key: session.chat.key, agent: 'Copilot', model: true, files: true });
		panel.stateChanged();
		this.changed();
	}

	dispose() {
		for (const panel of this.panels) panel.dispose();
	}
}

class CopilotSession {
	private host: CopilotHost;
	private readonly completion;
	private activeInputCts?: vscode.CancellationTokenSource;
	private readonly files = new Set<string>();
	private drops = Promise.resolve();
	private restored = false;
	private loaded = false;
	private firstTurn?: string;
	private draft = '';
	private draftImages: DraftImage[];
	private chatName?: string;
	private autoNamed = false;
	private autoNaming = false;
	private pending?: { turn: string; submission: string; timer: NodeJS.Timeout; draft: string; images: DraftImage[] };
	private error?: string;
	private connecting?: Promise<void>;
	private readyWaiters: { resolve(): void; reject(error: unknown): void }[] = [];
	private retryTimer?: NodeJS.Timeout;
	private retryAttempt = 0;
	private closed = false;
	private timer?: NodeJS.Timeout;

	constructor(private readonly gui: CopilotGui, private readonly panel: AgentPanel, private readonly branch: string, readonly chat: ChatIdentity, private readonly preferences: vscode.Memento,
		private readonly worktreeForFile: WorktreeForFile, private readonly newChat: () => void,
		private readonly history: (current?: string) => Promise<void>, private readonly initialModel?: ChatModel,
		private readonly initialPermission?: string) {
		this.host = this.createHost();
		this.completion = new WorktreeCompletion(panel.cwd);
		this.chatName = gui.drafts?.name('copilot', chat);
		const saved = gui.drafts?.get('copilot', chat);
		this.draft = saved?.text ?? '';
		for (const file of saved?.files ?? []) this.files.add(file);
		this.draftImages = gui.drafts?.getImages('copilot', chat) ?? [];
		panel.onFile = file => {
			this.files.add(path.relative(panel.cwd, file));
			this.persistDraft();
			this.publish();
		};
		panel.onMessage(value => void this.receive(value).catch(error => this.fail(error)));
		panel.onDidChangeViewState(() => {
			if (panel.visible) {
				if (!this.host.connected && !this.connecting) {
					this.retryAttempt = 0;
					this.startConnection();
				}
				this.publish(true);
			}
		});
	}

	private createHost(): CopilotHost {
		return new CopilotHost(state => this.update(state), error => this.fail(error));
	}

	private settleReadyWaiters(error?: unknown): void {
		const waiters = this.readyWaiters.splice(0);
		for (const waiter of waiters) {
			if (error) waiter.reject(error);
			else waiter.resolve();
		}
	}

	private isRetryableConnectionError(error: unknown): boolean {
		const text = message(error);
		return !/worktree is no longer available|Sign in to GitHub Copilot|did not open the requested worktree/i.test(text);
	}

	private startConnection(): void {
		if (this.closed || this.connecting || this.host.connected) return;
		if (this.retryTimer) {
			clearTimeout(this.retryTimer);
			this.retryTimer = undefined;
		}
		const previous = this.host;
		const existingId = this.chat.nativeId ?? previous.sessionId;
		const host = this.createHost();
		this.host = host;
		this.restored = false;
		this.loaded = false;
		this.firstTurn = undefined;
		void previous.dispose().catch(() => {});

		const permission = existingId ? undefined : this.initialPermission;
		this.connecting = (async () => {
			try {
				await this.verify();
				if (this.closed || this.host !== host) return;
				await host.start(await connectCopilot(), this.panel.cwd, existingId, permission);
			} catch (error) {
				if (this.closed || this.host !== host) return;
				this.settleReadyWaiters(error);
				this.fail(error);
				if (this.isRetryableConnectionError(error) && this.retryAttempt < RECONNECT_DELAYS_MS.length) {
					const delay = RECONNECT_DELAYS_MS[this.retryAttempt++];
					this.retryTimer = setTimeout(() => {
						this.retryTimer = undefined;
						this.startConnection();
						this.publish();
					}, delay);
				}
			} finally {
				if (this.host === host) {
					this.connecting = undefined;
					if (!host.connected) this.settleReadyWaiters(new Error(this.error || 'Copilot Agent Host disconnected.'));
				}
			}
		})();
	}

	private async ensureConnected(): Promise<void> {
		if (this.host.connected) return;
		if (!this.connecting) {
			this.retryAttempt = 0;
			this.error = undefined;
			this.publish();
			this.startConnection();
		}
		if (this.host.connected) return;
		await new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => {
				const idx = this.readyWaiters.findIndex(item => item === waiter);
				if (idx >= 0) this.readyWaiters.splice(idx, 1);
				reject(new Error('Copilot Agent Host did not respond in time.'));
			}, 15000);
			const waiter = {
				resolve: () => {
					clearTimeout(timer);
					resolve();
				},
				reject: (error: unknown) => {
					clearTimeout(timer);
					reject(error);
				},
			};
			this.readyWaiters.push(waiter);
		});
	}

	nativeId(): string | undefined {
		return this.hasConversation() ? (this.chat.nativeId ?? this.host.sessionId) : undefined;
	}

	hasConversation(): boolean {
		return Boolean(this.chat.nativeId || this.pending || this.host.state?.activeTurn || (this.host.state?.turns.length ?? 0) > 0);
	}

	setInitialDraft(text: string, files?: readonly string[], images?: DraftImage[]): void {
		this.draft = text;
		if (files?.length) {
			for (const file of files) {
				const relative = path.isAbsolute(file) ? path.relative(this.panel.cwd, file) : file;
				if (relative) {
					this.files.add(relative);
				}
			}
		}
		if (images) this.draftImages = [...images];
		this.persistDraft(true);
		// The initial reset is sent on ready, after the unified driver has been attached.
	}

	addFiles(files: readonly string[]): void {
		for (const file of files) {
			const relative = path.isAbsolute(file) ? path.relative(this.panel.cwd, file) : file;
			if (relative) {
				this.files.add(relative);
			}
		}
		this.persistDraft();
		this.publish();
	}

	private persistDraft(saveImages = false): void {
		if (saveImages) this.gui.drafts?.saveImages('copilot', this.chat, this.draftImages);
		this.gui.drafts?.save('copilot', this.chat, this.draft, [...this.files], this.draftImages.length > 0);
	}

	private effectiveChatName(): string | undefined {
		if (this.chatName) {
			return this.chatName;
		}
		if (!this.chat.nativeId) {
			return undefined;
		}
		const native = this.host.options.session?.title?.trim();
		if (!native) {
			return undefined;
		}
		return needsAutoTitle(native) ? sanitizeSessionTitle(native) : native;
	}

	applyExternalTitle(name: string): void {
		this.chatName = name;
		this.autoNamed = true;
		this.publish();
	}

	private firstTurnTexts(): { userMessage?: string; assistantReply?: string } {
		const turn = this.host.state?.turns[0] ?? this.host.state?.activeTurn;
		if (!turn) return {};
		const userMessage = turn.message.text.trim() || undefined;
		const assistantReply = turn.responseParts
			.filter(part => part.kind === 'markdown' && part.content.trim())
			.map(part => (part.kind === 'markdown' ? part.content.trim() : ''))
			.join('\n') || undefined;
		return { userMessage, assistantReply };
	}

	private async persistTitle(name: string): Promise<void> {
		const trimmed = name.trim();
		if (!trimmed || this.closed) return;
		this.chatName = trimmed;
		this.autoNamed = true;
		await this.gui.drafts?.rename('copilot', this.chat, trimmed);
		this.gui.notifyTitleChanged(this.panel.cwd);
		this.publish();
	}

	private triggerAutoName(): void {
		if (this.closed || this.autoNamed || this.autoNaming || this.chatName || !this.chat.nativeId || !this.gui.namer) {
			return;
		}
		if (!needsAutoTitle(this.host.options.session?.title)) {
			this.autoNamed = true;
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
			files: [...this.files],
		}).then(async result => {
			if (!result?.title || this.closed || this.chatName || !this.chat.nativeId) {
				return;
			}
			this.autoNamed = true;
			await this.persistTitle(result.title);
		}).catch(() => {
			// Logged inside SessionNamer.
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
						files: [...this.files],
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
		const cts = new vscode.CancellationTokenSource();
		try {
			const name = await pickChatName(this.effectiveChatName() ?? '', cts.token);
			if (name && !this.closed) {
				await this.persistTitle(name);
				return name;
			}
			return undefined;
		} finally {
			cts.dispose();
		}
	}

	async applyTitle(name: string): Promise<void> {
		await this.persistTitle(name);
	}

	handoffSnapshot(): HandoffSnapshot {
		const messages: HandoffMessage[] = [];
		const state = this.host.state;
		if (state) {
			const turns = state.activeTurn ? [...state.turns, state.activeTurn] : state.turns;
			for (const turn of turns) {
				if (turn.message.text.trim()) {
					messages.push({ role: 'user', text: turn.message.text });
				}
				for (const part of turn.responseParts) {
					if (part.kind === 'markdown' && part.content.trim()) {
						messages.push({ role: 'assistant', label: 'Copilot', text: part.content });
					} else if (part.kind === 'toolCall') {
						const text = part.toolCall.invocationMessage ? plain(part.toolCall.invocationMessage) : part.toolCall.displayName;
						messages.push({ role: 'tool', label: part.toolCall.displayName, text });
					}
				}
			}
		}
		return {
			title: this.effectiveChatName(),
			nativeId: this.nativeId(),
			files: [...this.files],
			draft: this.draft,
			messages,
		};
	}

	private async verify() {
		if (!await available(this.panel.cwd) || await canonical(this.panel.cwd) !== this.panel.cwd) {
			throw new Error('Copilot worktree is no longer available.');
		}
	}

	private async receive(value: unknown) {
		const input = record(value);
		if (!input || this.closed) return;
		switch (input.type) {
			case 'ready':
				if (!this.host.connected && !this.connecting) {
					this.retryAttempt = 0;
					this.startConnection();
				}
				this.publish(true);
				break;
			case 'history':
				try {
					await this.verify();
					await this.history(this.host.sessionId);
				} finally {
					this.publish();
				}
				break;
			case 'older':
				await this.host.older();
				break;
			case 'selectModel':
			case 'selectEffort': {
				const options = this.host.options;
				if (input.type === 'selectModel' && typeof input.model === 'string') options.selectModel(input.model);
				if (input.type === 'selectEffort' && typeof input.effort === 'string') options.selectEffort(input.effort);
				this.error = undefined;
				this.publish();
				await this.preferences.update(modelPreference, options.preference);
				break;
			}
			case 'permissions': {
				this.publish();
				void this.panel.webview.postMessage({ type: 'permissionsDone' });
				break;
			}
			case 'selectPermission': {
				try {
					const choice = this.host.options.approvals.find(item => item.value === input.permission);
					if (!choice) throw new Error('This Copilot permission is unavailable.');
					if (choice.requiresConfirmation && input.confirmed !== true) {
						throw new Error('Confirm this Copilot permission before applying it.');
					}
					const applied = this.host.setPermission(choice.value);
					this.error = undefined;
					this.publish();
					await applied;
				} catch (error) {
					this.fail(error);
				} finally {
					this.publish();
					void this.panel.webview.postMessage({ type: 'permissionsDone' });
				}
				break;
			}
			case 'dropFiles': {
				const uris = input.uris;
				if (!Array.isArray(uris)) return;
				this.drops = this.drops.then(async () => {
					const paths = uris.filter((uri): uri is string => typeof uri === 'string' && uri.startsWith('file:'));
					if (!paths.length) throw new Error('Drop a file from this worktree.');
					const files = await Promise.all(paths.map(uri => droppedWorktreeFile(uri, this.panel.cwd, this.worktreeForFile)));
					for (const file of files) this.files.add(path.relative(this.panel.cwd, file));
					this.persistDraft();
					this.publish();
				}).catch(error => this.fail(error));
				break;
			}
			case 'newChat': this.newChat(); break;
			case 'chatActions': {
				const choice = await vscode.window.showQuickPick(['Rename chat', 'Generate title with AI'], { title: 'Copilot Chat' });
				if (this.closed || !choice) break;
				if (choice === 'Rename chat') {
					await this.renameInteractive();
				} else if (choice === 'Generate title with AI') {
					await this.generateTitleNow();
				}
				break;
			}
			case 'openLink': await openTranscriptLink(input.href, this.panel.cwd); break;
			case 'copyResponse': copyResponse(input.text); break;
			case 'draft':
				if (typeof input.text === 'string') {
					this.draft = input.text;
					this.persistDraft();
				}
				break;
			case 'draftImages':
				this.draftImages = readDraftImages(input.images);
				this.persistDraft(true);
				break;
			case 'removeFile':
				if (typeof input.relative === 'string' && this.files.delete(input.relative)) {
					this.persistDraft();
					this.publish();
				}
				break;
			case 'completionSearch':
			case 'completionSelect':
				await this.complete(input);
				break;
			case 'send': {
				if (typeof input.submission !== 'string' || typeof input.text !== 'string' || this.pending || this.host.state?.activeTurn) {
					void this.panel.webview.postMessage({ type: 'sendRejected', submission: input.submission });
					return;
				}
				const turn = randomUUID();
				const draft = this.draft;
				let images: DraftImage[] = [];
				try {
					await this.drops;
					await this.verify();
					await this.ensureConnected();
					if (this.closed) return;
					this.error = undefined;
					const submitted = parseChatImages(input.images);
					images = this.draftImages.filter(image => submitted.some(item => item.data === image.data && item.mimeType === image.mimeType));
					this.host.send(withFileReferences(input.text, [...this.files]), turn, submitted);
				} catch (error) {
					void this.panel.webview.postMessage({ type: 'sendRejected', submission: input.submission });
					throw error;
				}
				this.pending = { turn, submission: input.submission, draft, images, timer: setTimeout(() => this.fail(new Error('Copilot did not acknowledge the turn.')), 30000) };
				break;
			}
			case 'stop': this.host.stop(); break;
			case 'approve':
				if (typeof input.key === 'string' && typeof input.decision === 'string') {
					if (input.key.startsWith(INPUT_KEY_PREFIX)) {
						const submission = readApprovalFormSubmission(input.submission);
						await this.answerInput(input.key.slice(INPUT_KEY_PREFIX.length), input.decision, submission);
					} else {
						this.host.approve(input.key, input.decision);
					}
				}
				break;
		}
	}

	private async answerInput(requestId: string, decision: string, submission?: ApprovalFormSubmission): Promise<void> {
		const request = this.host.openInputRequest(requestId);
		if (!request || this.closed) return;
		const key = INPUT_KEY_PREFIX + requestId;
		if (submission) {
			if (submission.action === 'decline' || submission.action === 'cancel') {
				this.host.completeInput(requestId, submission.action as ChatInputResponseKind);
				return;
			}
			if (submission.action === 'openUrl' && request.url) {
				try {
					await vscode.env.openExternal(vscode.Uri.parse(request.url));
				} catch (error) {
					this.gui.reportError(error);
				}
				if (!this.closed && !(request.questions?.length)) {
					this.host.completeInput(requestId, 'accept' as ChatInputResponseKind);
					return;
				}
			}
			const answers = buildCopilotInputAnswers(request, submission);
			if (!this.closed) {
				this.host.completeInput(
					requestId,
					'accept' as ChatInputResponseKind,
					Object.keys(answers).length ? answers : undefined,
				);
			}
			return;
		}
		if (decision === 'decline' || decision === 'cancel') {
			this.host.completeInput(requestId, decision as ChatInputResponseKind);
			return;
		}
		if (decision === 'openUrl' && request.url) {
			try {
				await vscode.env.openExternal(vscode.Uri.parse(request.url));
			} catch (error) {
				this.gui.reportError(error);
			}
			if (!this.closed) {
				this.host.completeInput(requestId, 'accept' as ChatInputResponseKind);
			}
			return;
		}
		const questions = request.questions ?? [];
		if (decision.startsWith('option:') && questions.length === 1 && questions[0].kind === 'single-select') {
			const index = Number(decision.slice('option:'.length));
			const option = Number.isInteger(index) ? questions[0].options[index] : undefined;
			if (!option) {
				void this.panel.webview.postMessage({ type: 'approvalReset', key });
				return;
			}
			this.host.completeInput(requestId, 'accept' as ChatInputResponseKind, {
				[questions[0].id]: {
					state: 'submitted' as ChatInputAnswerState.Submitted,
					value: { kind: 'selected' as ChatInputAnswerValueKind.Selected, value: option.id },
				},
			});
			return;
		}
		if ((decision === 'bool:true' || decision === 'bool:false') && questions.length === 1 && questions[0].kind === 'boolean') {
			this.host.completeInput(requestId, 'accept' as ChatInputResponseKind, {
				[questions[0].id]: {
					state: 'submitted' as ChatInputAnswerState.Submitted,
					value: { kind: 'boolean' as ChatInputAnswerValueKind.Boolean, value: decision === 'bool:true' },
				},
			});
			return;
		}
		const answers: Record<string, ChatInputAnswer> = {};
		const forceFreeform = decision === 'custom';
		this.activeInputCts?.cancel();
		this.activeInputCts?.dispose();
		const cts = new vscode.CancellationTokenSource();
		this.activeInputCts = cts;
		try {
			for (let i = 0; i < questions.length; i++) {
				if (this.closed) return;
				const question = questions[i];
				const stepPrefix = questions.length > 1 ? `(${i + 1}/${questions.length}) ` : '';
				const result = await this.askInputQuestion(question, stepPrefix, forceFreeform && i === 0, cts.token);
				if (result === undefined) {
					if (!this.closed) {
						void this.panel.webview.postMessage({ type: 'approvalReset', key });
					}
					return;
				}
				answers[question.id] = result;
			}
			if (!this.closed) {
				this.host.completeInput(requestId, 'accept' as ChatInputResponseKind, Object.keys(answers).length ? answers : undefined);
			}
		} finally {
			if (this.activeInputCts === cts) this.activeInputCts = undefined;
			cts.dispose();
		}
	}

	private async askInputQuestion(question: ChatInputQuestion, prefix: string, forceFreeform: boolean, token: vscode.CancellationToken): Promise<ChatInputAnswer | undefined> {
		const title = prefix + (question.title?.trim() || question.message || question.id);
		const prompt = question.message || question.title || question.id;
		const submitted = 'submitted' as ChatInputAnswerState.Submitted;
		const skipped = 'skipped' as ChatInputAnswerState.Skipped;

		switch (question.kind) {
			case 'text': {
				const value = await vscode.window.showInputBox({
					title,
					prompt,
					value: question.defaultValue,
					placeHolder: question.required ? undefined : 'Optional (leave empty to skip)',
					validateInput: text => {
						if (!text.trim() && question.required) return 'This field is required.';
						if (text && question.min !== undefined && text.length < question.min) return `Minimum length is ${question.min}.`;
						if (text && question.max !== undefined && text.length > question.max) return `Maximum length is ${question.max}.`;
						return undefined;
					},
				}, token);
				if (value === undefined) return undefined;
				if (!value.trim() && !question.required) return { state: skipped };
				return { state: submitted, value: { kind: 'text' as ChatInputAnswerValueKind.Text, value } };
			}
			case 'number':
			case 'integer': {
				const value = await vscode.window.showInputBox({
					title,
					prompt,
					value: question.defaultValue !== undefined ? String(question.defaultValue) : undefined,
					placeHolder: question.required ? undefined : 'Optional (leave empty to skip)',
					validateInput: text => {
						const trimmed = text.trim();
						if (!trimmed) return question.required ? 'Enter a number.' : undefined;
						const parsed = Number(trimmed);
						if (!Number.isFinite(parsed)) return 'Enter a valid number.';
						if (question.kind === 'integer' && !Number.isInteger(parsed)) return 'Enter a whole number.';
						if (question.min !== undefined && parsed < question.min) return `Must be at least ${question.min}.`;
						if (question.max !== undefined && parsed > question.max) return `Must be at most ${question.max}.`;
						return undefined;
					},
				}, token);
				if (value === undefined) return undefined;
				if (!value.trim() && !question.required) return { state: skipped };
				return { state: submitted, value: { kind: 'number' as ChatInputAnswerValueKind.Number, value: Number(value.trim()) } };
			}
			case 'boolean': {
				const items: (vscode.QuickPickItem & { value?: boolean; skip?: boolean })[] = [
					{ label: 'Yes', value: true, description: question.defaultValue === true ? 'Default' : undefined },
					{ label: 'No', value: false, description: question.defaultValue === false ? 'Default' : undefined },
				];
				if (!question.required) items.push({ label: 'Skip', skip: true });
				const choice = await vscode.window.showQuickPick(items, { title, placeHolder: prompt }, token);
				if (!choice) return undefined;
				if (choice.skip) return { state: skipped };
				return { state: submitted, value: { kind: 'boolean' as ChatInputAnswerValueKind.Boolean, value: Boolean(choice.value) } };
			}
			case 'single-select': {
				if (forceFreeform) {
					const custom = await vscode.window.showInputBox({ title, prompt }, token);
					if (custom === undefined) return undefined;
					if (!custom.trim() && !question.required) return { state: skipped };
					return { state: submitted, value: { kind: 'selected' as ChatInputAnswerValueKind.Selected, value: '', freeformValues: [custom] } };
				}
				const items: (vscode.QuickPickItem & { optionId?: string; other?: boolean; skip?: boolean })[] = question.options.map(option => ({
					label: option.label,
					description: option.recommended ? 'Recommended' : undefined,
					detail: option.description,
					optionId: option.id,
				}));
				if (question.allowFreeformInput) {
					items.push({ label: 'Enter a different answer…', other: true });
				}
				if (!question.required) {
					items.push({ label: 'Skip', skip: true });
				}
				const choice = await vscode.window.showQuickPick(items, { title, placeHolder: prompt, matchOnDetail: true }, token);
				if (!choice) return undefined;
				if (choice.skip) return { state: skipped };
				if (choice.other) {
					const custom = await vscode.window.showInputBox({ title, prompt }, token);
					if (custom === undefined) return undefined;
					return { state: submitted, value: { kind: 'selected' as ChatInputAnswerValueKind.Selected, value: '', freeformValues: [custom] } };
				}
				return { state: submitted, value: { kind: 'selected' as ChatInputAnswerValueKind.Selected, value: choice.optionId ?? '' } };
			}
			case 'multi-select': {
				const items: (vscode.QuickPickItem & { optionId?: string; other?: boolean })[] = question.options.map(option => ({
					label: option.label,
					description: option.recommended ? 'Recommended' : undefined,
					detail: option.description,
					picked: option.recommended,
					optionId: option.id,
				}));
				if (question.allowFreeformInput) {
					items.push({ label: 'Add custom answer…', other: true });
				}
				const picked = await vscode.window.showQuickPick(items, { title, placeHolder: prompt, canPickMany: true, matchOnDetail: true }, token);
				if (!picked) return undefined;
				const selectedIds = picked.filter(item => item.optionId !== undefined).map(item => item.optionId!);
				let freeformValues: string[] | undefined;
				if (picked.some(item => item.other)) {
					const custom = await vscode.window.showInputBox({ title, prompt: 'Enter additional answer' }, token);
					if (custom === undefined) return undefined;
					if (custom.trim()) freeformValues = [custom.trim()];
				}
				if (!selectedIds.length && !freeformValues?.length && !question.required) {
					return { state: skipped };
				}
				return {
					state: submitted,
					value: {
						kind: 'selected-many' as ChatInputAnswerValueKind.SelectedMany,
						value: selectedIds,
						...(freeformValues ? { freeformValues } : {}),
					},
				};
			}
		}
	}

	private async complete(input: Record<string, unknown>) {
		const { request, kind, id } = input;
		const search = input.type === 'completionSearch';
		const type = search ? 'completionResults' : 'completionSelected';
		try {
			if (search) {
				const query = typeof input.query === 'string' ? input.query : '';
				const items = kind === 'reference' ? await this.completion.search(query) : filterChatCompletions(this.host.options.skills, query);
				void this.panel.webview.postMessage({ type, request, items });
			} else if (kind === 'skill') {
				const skill = this.host.options.skills.find(item => item.id === id);
				if (!skill) throw new Error('This skill is no longer available.');
				void this.panel.webview.postMessage({ type, request, inserted: '/' + skill.label + ' ' });
			} else if (typeof id === 'string' && (kind === 'file' || kind === 'symbol' || kind === 'directory')) {
				const symbol = kind === 'symbol' ? await this.completion.resolveSymbol(id) : undefined;
				const file = kind === 'symbol' ? symbol?.file : await this.completion.resolve(kind, id);
				if (!file) throw new Error('The reference is no longer available.');
				this.files.add(path.relative(this.panel.cwd, file));
				this.persistDraft();
				this.publish();
				void this.panel.webview.postMessage({ type, request, inserted: symbol?.label ?? '' });
			}
		} catch (error) {
			void this.panel.webview.postMessage({ type, request, error: message(error) });
		}
	}

	private update(state: ChatState) {
		if (this.closed) return;
		this.retryAttempt = 0;
		if (this.host.connected) {
			if (this.error && /Agent Host|disconnected|not ready/i.test(this.error)) {
				this.error = undefined;
			}
			this.settleReadyWaiters();
		}
		if (!this.chat.nativeId && (state.activeTurn || state.turns.length)) {
			this.chat.nativeId = this.host.sessionId;
			this.persistDraft(true);
			this.chatName = this.chatName ?? this.gui.drafts?.name('copilot', this.chat);
			this.panel.stateChanged();
		}
		if (!state.activeTurn && state.turns.length > 0 && this.chat.nativeId) {
			this.triggerAutoName();
		}
		if (!this.restored && this.host.options.hasModels) {
			this.restored = true;
			const last = state.activeTurn?.message.model ?? state.turns.at(-1)?.message.model;
			const saved = this.initialModel ?? readChatModel(this.preferences.get(modelPreference));
			if (last) {
				const effort = last.config?.thinkingLevel;
				this.host.options.restore(last.id, typeof effort === 'string' ? effort : undefined);
			} else if (saved) this.host.options.restore(saved.model, saved.effort);
		}
		if (this.pending && state.activeTurn?.id === this.pending.turn) {
			const { submission, timer, draft, images } = this.pending;
			clearTimeout(timer);
			this.pending = undefined;
			this.files.clear();
			if (this.draft === draft) this.draft = '';
			const sentImages = new Set(images);
			this.draftImages = this.draftImages.filter(image => !sentImages.has(image));
			this.persistDraft(true);
			this.publish(false, submission);
		} else if (!this.timer) {
			this.timer = setTimeout(() => {
				this.timer = undefined;
				this.publish();
			}, 40);
		}
	}

	private fail(error: unknown) {
		if (this.closed) return;
		this.gui.reportError(error);
		this.error = message(error);
		if (this.pending) {
			clearTimeout(this.pending.timer);
			void this.panel.webview.postMessage({ type: 'sendRejected', submission: this.pending.submission });
			this.pending = undefined;
		}
		this.publish();
	}

	private publish(reset = false, sent?: string) {
		if (this.closed) return;
		const state = this.host.state;
		const turn = state?.activeTurn;
		const chatName = this.effectiveChatName();
		const waitingApproval = Boolean(turn?.responseParts.some(part =>
			(part.kind === 'toolCall'
				&& (part.toolCall.status === 'pending-confirmation' || part.toolCall.status === 'pending-result-confirmation'))
			|| (part.kind === 'inputRequest' && part.response === undefined)));
		this.panel.updateSession(chatName, !!turn, {
			waitingApproval,
			nativeId: this.nativeId(),
			isBlank: !this.hasConversation(),
			agentId: 'copilot',
			modelLabel: this.host.options.picker(false).model?.label,
		});
		if (!this.panel.visible) return;
		const loading = !state && (!this.error || Boolean(this.connecting));
		const permissionBusy = this.host.permissionBusy;
		if (state) {
			const first = state.turns[0]?.id;
			reset ||= !this.loaded || (!!this.firstTurn && this.firstTurn !== first);
			this.loaded = true;
			this.firstTurn = first;
		}
		const content = state ? formatCopilotTranscript(state, reset) : { rows: [], approvals: [], turns: [] };
		void this.panel.webview.postMessage({
			type: 'update', reset, sent, chat: this.chat, draft: reset ? this.draft : undefined,
			draftImages: reset ? this.draftImages : undefined,
			...content, attachments: [...this.files], activeTurn: turn?.id,
			state: { chatName, hasOlder: !!state?.turnsNextCursor, modelPicker: this.host.options.picker(loading), permission: this.host.options.permission,
				permissionPicker: this.host.options.permissionPicker(loading || permissionBusy),
				canImages: this.host.options.canImages, busy: loading || permissionBusy || !!turn, preparing: permissionBusy,
				canStop: !!turn, waitingApproval: content.approvals.length > 0,
				status: loading ? 'Connecting to Agent Host…' : permissionBusy ? 'Applying Copilot permissions…' : 'Copilot is working…', error: this.error },
		});
	}

	dispose() {
		this.closed = true;
		this.activeInputCts?.cancel();
		this.activeInputCts?.dispose();
		this.activeInputCts = undefined;
		clearTimeout(this.pending?.timer);
		clearTimeout(this.retryTimer);
		clearTimeout(this.timer);
		this.settleReadyWaiters(new Error('Copilot session closed.'));
		return this.host.dispose();
	}
}
