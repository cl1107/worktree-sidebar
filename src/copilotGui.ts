import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import type { ChatState, StringOrMarkdown } from '@microsoft/agent-host-protocol' with { 'resolution-mode': 'import' };
import { AgentDock, AgentPanel, Surface } from './agentPanel';
import { agentEditorHtml, openTranscriptLink } from './agentEditor';
import { copyResponse, withFileReferences } from './chatComposer';
import { parseChatImages } from './chatImages';
import { droppedWorktreeFile, WorktreeForFile, WorktreeCompletion, filterChatCompletions } from './chatCompletion';
import { ChatIdentity, newChatIdentity, readChatModel } from './chatDrafts';
import { CopilotHost, copilotHistory, localTransport } from './copilotHost';
import { available, canonical, contains } from './git';
import { message, record } from './stdioRpc';
import { WorktreeNode, worktreeName } from './tree';

function connectCopilot() {
	const cli = path.join(vscode.env.appRoot, 'bin', process.platform === 'win32' ? 'code-tunnel.exe' : 'code-tunnel');
	return localTransport(cli);
}

function plain(value: StringOrMarkdown) {
	return typeof value === 'string' ? value : value.markdown;
}

const turnStatus = { complete: 'completed', cancelled: 'interrupted', error: 'failed' };

function transcript(state: ChatState, reset: boolean) {
	const rows: { id: string; turnId: string; label: string; text: string; images?: string[]; folded?: boolean; status?: string }[] = [];
	const approvals: { key: string; title: string; detail: string; decisions: { id: string; label: string }[] }[] = [];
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
			}
		}
	}
	return { rows, approvals, turns };
}

const modelPreference = 'copilotGui.defaultModel';

export const copilotWebviewType = 'worktreeSidebar.copilotGui';

export class CopilotGui {
	private readonly panels = new Set<AgentPanel>();
	constructor(private readonly media: vscode.Uri, private readonly dock: AgentDock, private readonly changed: () => void, private readonly log: vscode.LogOutputChannel,
		private readonly preferences: vscode.Memento, private readonly worktreeForFile: WorktreeForFile) {}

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
		this.create(chat.cwd, branch, chat, surface);
	}

	async listHistory(cwd: string, signal?: AbortSignal) {
		return copilotHistory(await connectCopilot(), cwd, signal);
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

	resumeHistory(cwd: string, branch: string, sessionId: string, target?: 'sidebar' | 'editor') {
		return this.dock.open(() => this.create(cwd, branch, newChatIdentity(cwd, sessionId)), target);
	}

	private create(cwd: string, branch: string, chat = newChatIdentity(cwd), restored?: Surface) {
		let number = 1;
		const titles = new Set([...this.panels].filter(panel => panel.cwd === cwd).map(panel => panel.title));
		while (titles.has(`Copilot · ${branch} #${number}`)) number++;
		const panel = new AgentPanel(cwd, copilotWebviewType, `Copilot · ${branch} #${number}`,
			{ enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [this.media] }, restored, this.dock);
		this.panels.add(panel);
		const session = new CopilotSession(panel, chat, this.preferences, this.worktreeForFile, () => {
			const start = () => this.create(cwd, branch);
			if (panel.inSidebar) {
				void this.dock.open(start, 'sidebar');
			} else {
				start();
			}
		}, current => this.pickHistory(cwd, branch, panel.inSidebar ? 'sidebar' : 'editor', current));
		panel.serialize = () => ({ agent: 'copilot', chat: { ...session.chat } });
		panel.onDidDispose(() => {
			this.panels.delete(panel);
			void session.dispose().catch(error => this.log.error(message(error)));
			this.changed();
		});
		panel.webview.html = agentEditorHtml(panel.webview, this.media, branch, cwd, { key: session.chat.key, agent: 'Copilot', model: true, files: true });
		panel.stateChanged();
		this.changed();
	}

	dispose() {
		for (const panel of this.panels) panel.dispose();
	}
}

class CopilotSession {
	private readonly host = new CopilotHost(state => this.update(state), error => this.fail(error));
	private readonly completion;
	private readonly files = new Set<string>();
	private drops = Promise.resolve();
	private restored = false;
	private loaded = false;
	private firstTurn?: string;
	private draft = '';
	private pending?: { turn: string; submission: string; timer: NodeJS.Timeout };
	private error?: string;
	private started = false;
	private closed = false;
	private timer?: NodeJS.Timeout;

	constructor(private readonly panel: AgentPanel, readonly chat: ChatIdentity, private readonly preferences: vscode.Memento,
		private readonly worktreeForFile: WorktreeForFile, private readonly newChat: () => void,
		private readonly history: (current?: string) => Promise<void>) {
		this.completion = new WorktreeCompletion(panel.cwd);
		panel.onFile = file => {
			this.files.add(path.relative(panel.cwd, file));
			this.publish();
		};
		panel.onMessage(value => void this.receive(value).catch(error => this.fail(error)));
		panel.onDidChangeViewState(() => {
			if (panel.visible) this.publish(true);
		});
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
				this.publish(true);
				if (!this.started) {
					this.started = true;
					await this.verify();
					await this.host.start(await connectCopilot(), this.panel.cwd, this.chat.nativeId);
				}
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
				try {
					const options = this.host.options;
					const choice = await vscode.window.showQuickPick(options.approvals.map(item => ({
						...item, picked: item.label === options.permission,
					})), { title: 'Copilot permissions' });
					if (choice && !this.closed) this.host.setPermission(choice.value);
				} finally {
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
					this.publish();
				}).catch(error => this.fail(error));
				break;
			}
			case 'newChat': this.newChat(); break;
			case 'openLink': await openTranscriptLink(input.href, this.panel.cwd); break;
			case 'copyResponse': copyResponse(input.text); break;
			case 'draft':
				if (typeof input.text === 'string') this.draft = input.text;
				break;
			case 'removeFile':
				if (typeof input.relative === 'string' && this.files.delete(input.relative)) this.publish();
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
				try {
					await this.drops;
					await this.verify();
					if (this.closed) return;
					this.error = undefined;
					this.host.send(withFileReferences(input.text, [...this.files]), turn, parseChatImages(input.images));
				} catch (error) {
					void this.panel.webview.postMessage({ type: 'sendRejected', submission: input.submission });
					throw error;
				}
				this.pending = { turn, submission: input.submission, timer: setTimeout(() => this.fail(new Error('Copilot did not acknowledge the turn.')), 30000) };
				break;
			}
			case 'stop': this.host.stop(); break;
			case 'approve':
				if (typeof input.key === 'string' && typeof input.decision === 'string') this.host.approve(input.key, input.decision);
				break;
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
				this.publish();
				void this.panel.webview.postMessage({ type, request, inserted: symbol?.label ?? '' });
			}
		} catch (error) {
			void this.panel.webview.postMessage({ type, request, error: message(error) });
		}
	}

	private update(state: ChatState) {
		if (this.closed) return;
		if (!this.chat.nativeId && (state.activeTurn || state.turns.length)) {
			this.chat.nativeId = this.host.sessionId;
			this.panel.stateChanged();
		}
		if (!this.restored && this.host.options.hasModels) {
			this.restored = true;
			const last = state.activeTurn?.message.model ?? state.turns.at(-1)?.message.model;
			const saved = readChatModel(this.preferences.get(modelPreference));
			if (last) {
				const effort = last.config?.thinkingLevel;
				this.host.options.restore(last.id, typeof effort === 'string' ? effort : undefined);
			} else if (saved) this.host.options.restore(saved.model, saved.effort);
		}
		if (this.pending && state.activeTurn?.id === this.pending.turn) {
			const { submission, timer } = this.pending;
			clearTimeout(timer);
			this.pending = undefined;
			this.files.clear();
			this.draft = '';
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
		const chatName = this.chat.nativeId ? this.host.options.session?.title : undefined;
		this.panel.updateSession(chatName, !!turn);
		if (!this.panel.visible) return;
		const loading = !state && !this.error;
		if (state) {
			const first = state.turns[0]?.id;
			reset ||= !this.loaded || (!!this.firstTurn && this.firstTurn !== first);
			this.loaded = true;
			this.firstTurn = first;
		}
		const content = state ? transcript(state, reset) : { rows: [], approvals: [], turns: [] };
		void this.panel.webview.postMessage({
			type: 'update', reset, sent, chat: this.chat, draft: reset ? this.draft : undefined,
			...content, attachments: [...this.files], activeTurn: turn?.id,
			state: { chatName, hasOlder: !!state?.turnsNextCursor, modelPicker: this.host.options.picker(loading), permission: this.host.options.permission,
				canImages: this.host.options.canImages, busy: loading || !!turn, canStop: !!turn, waitingApproval: content.approvals.length > 0,
				status: loading ? 'Connecting to Agent Host…' : 'Copilot is working…', error: this.error },
		});
	}

	dispose() {
		this.closed = true;
		clearTimeout(this.pending?.timer);
		clearTimeout(this.timer);
		return this.host.dispose();
	}
}
