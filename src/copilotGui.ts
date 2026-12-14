import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import type { ChatState, StringOrMarkdown } from '@microsoft/agent-host-protocol' with { 'resolution-mode': 'import' };
import { AgentDock, AgentPanel, Surface } from './agentPanel';
import { agentEditorHtml, openTranscriptLink } from './agentEditor';
import { copyResponse, withFileReferences } from './chatComposer';
import { WorktreeCompletion } from './chatCompletion';
import { ChatIdentity, newChatIdentity } from './chatDrafts';
import { CopilotHost, localTransport } from './copilotHost';
import { available, canonical, contains } from './git';
import { message, record } from './stdioRpc';
import { WorktreeNode, worktreeName } from './tree';

function plain(value: StringOrMarkdown) {
	return typeof value === 'string' ? value : value.markdown;
}

function transcript(state: ChatState, reset: boolean) {
	const rows: { id: string; turnId: string; label: string; text: string; folded?: boolean; status?: string }[] = [];
	const approvals: { key: string; title: string; detail: string; decisions: { id: string; label: string }[] }[] = [];
	const turns = reset ? [...state.turns] : state.turns.slice(-1);
	for (const turn of state.activeTurn ? [...turns, state.activeTurn] : turns) {
		const turnId = turn.id;
		rows.push({ id: turnId + ':user', turnId, label: 'You', text: turn.message.text });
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
	return { rows, approvals };
}

export const copilotWebviewType = 'worktreeSidebar.copilotGui';

export class CopilotGui {
	private readonly panels = new Set<AgentPanel>();
	constructor(private readonly media: vscode.Uri, private readonly dock: AgentDock, private readonly changed: () => void, private readonly log: vscode.LogOutputChannel) {}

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

	private create(cwd: string, branch: string, chat = newChatIdentity(cwd), restored?: Surface) {
		let number = 1;
		const titles = new Set([...this.panels].filter(panel => panel.cwd === cwd).map(panel => panel.title));
		while (titles.has(`Copilot · ${branch} #${number}`)) number++;
		const panel = new AgentPanel(cwd, copilotWebviewType, `Copilot · ${branch} #${number}`,
			{ enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [this.media] }, restored, this.dock);
		this.panels.add(panel);
		const session = new CopilotSession(panel, chat, () => {
			const start = () => this.create(cwd, branch);
			if (panel.inSidebar) {
				void this.dock.open(start, 'sidebar');
			} else {
				start();
			}
		});
		panel.serialize = () => ({ agent: 'copilot', chat: { ...session.chat } });
		panel.onDidDispose(() => {
			this.panels.delete(panel);
			void session.dispose().catch(error => this.log.error(message(error)));
			this.changed();
		});
		panel.webview.html = agentEditorHtml(panel.webview, this.media, branch, cwd, { key: session.chat.key, agent: 'Copilot', model: false });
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
	private draft = '';
	private pending?: { turn: string; submission: string; timer: NodeJS.Timeout };
	private error?: string;
	private started = false;
	private closed = false;
	private timer?: NodeJS.Timeout;

	constructor(private readonly panel: AgentPanel, readonly chat: ChatIdentity, private readonly newChat: () => void) {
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
					const cli = path.join(vscode.env.appRoot, 'bin', process.platform === 'win32' ? 'code-tunnel.exe' : 'code-tunnel');
					await this.host.start(await localTransport(cli), this.panel.cwd);
				}
				break;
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
				await this.verify();
				if (this.closed) return;
				this.error = undefined;
				const turn = randomUUID();
				this.host.send(withFileReferences(input.text, [...this.files]), turn);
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
				const items = kind === 'reference' && typeof input.query === 'string' ? await this.completion.search(input.query) : [];
				void this.panel.webview.postMessage({ type, request, items });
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
		clearTimeout(this.pending?.timer);
		this.pending = undefined;
		this.publish();
	}

	private publish(reset = false, sent?: string) {
		if (this.closed) return;
		const state = this.host.state;
		const turn = state?.activeTurn;
		this.panel.updateSession(undefined, !!turn);
		if (!this.panel.visible) return;
		const loading = !state && !this.error;
		const { rows, approvals } = state ? transcript(state, reset) : { rows: [], approvals: [] };
		void this.panel.webview.postMessage({
			type: 'update', reset, sent, chat: this.chat, draft: reset ? this.draft : undefined,
			rows, approvals, attachments: [...this.files], activeTurn: turn?.id,
			state: { canImages: false, busy: loading || !!turn, canStop: !!turn, waitingApproval: approvals.length > 0,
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
