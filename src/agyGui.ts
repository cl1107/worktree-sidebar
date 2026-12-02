import * as path from 'node:path';
import * as vscode from 'vscode';
import { agentEditorHtml } from './agentEditor';
import { Row, string } from './codexTranscript';
import { available, canonical, contains } from './git';
import { message, record, RpcError, RpcId, ServerEvent, StdioRpc } from './stdioRpc';
import { directExecutable, Preset, SessionFocus } from './terminals';
import { WorktreeNode, worktreeName } from './tree';

type HistoryItem = vscode.QuickPickItem & { sessionId: string };
type Decision = { id: string; label: string };
type Approval = { key: string; title: string; detail: string; decisions: Decision[] };
type PendingApproval = { id: RpcId; view: Approval };

export class AgyGui implements vscode.Disposable {
	private readonly sessions = new Set<AgySession>();
	private readonly media: vscode.Uri;

	constructor(
		extension: vscode.Uri,
		private readonly version: string,
		private readonly log: vscode.LogOutputChannel,
		private readonly onChange: () => void,
	) {
		this.media = vscode.Uri.joinPath(extension, 'media');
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

	private create(cwd: string, branch: string, executable: string, sessionId?: string): void {
		const number = 1 + Math.max(0, ...this.matching(cwd).map(session => session.number));
		const panel = vscode.window.createWebviewPanel('worktreeSidebar.agyGui', `Antigravity · ${branch} #${number}`, vscode.ViewColumn.Active, {
			enableScripts: true,
			localResourceRoots: [this.media],
		});
		const session = new AgySession(this, panel, cwd, branch, executable, number, this.version, sessionId);
		this.sessions.add(session);
		panel.webview.html = agentEditorHtml(panel.webview, this.media, branch, cwd, { agent: 'Antigravity' });
		this.onChange();
	}

	resume(source: AgySession, sessionId: string): void {
		const existing = this.matching(source.cwd).find(session => session.sessionId === sessionId);
		if (existing) {
			existing.focus();
		} else {
			this.create(source.cwd, source.branch, source.executable, sessionId);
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
	private readonly changed = new Set<Row>();
	private readonly approvals = new Map<string, PendingApproval>();
	private rpc?: StdioRpc;
	private canLoad = false;
	private canList = false;
	private attached = false;
	private loadingSession = false;
	private ready = false;
	private closed = false;
	private busy = false;
	private prompting = false;
	private stopping = false;
	private reset = true;
	private sequence = 0;
	private chunk?: { kind: string; row: Row };
	private sent?: string;
	private submission?: string;
	private error?: string;
	private timer?: NodeJS.Timeout;
	focused = performance.now();

	constructor(
		private readonly gui: AgyGui,
		readonly panel: vscode.WebviewPanel,
		readonly cwd: string,
		readonly branch: string,
		readonly executable: string,
		readonly number: number,
		private readonly version: string,
		public sessionId?: string,
	) {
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
			if (!panel.visible) {
				this.ready = false;
			}
		});
		panel.webview.onDidReceiveMessage((value: unknown) => this.receive(value));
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

	private async connect(): Promise<StdioRpc> {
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
			executable, args: ['acp'], cwd: this.cwd, label: 'Antigravity ACP', jsonrpc: '2.0',
			env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
		}, event => this.event(rpc, event), error => {
			this.rpc = undefined;
			this.attached = false;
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
				clientCapabilities: {},
			}));
			if (result?.protocolVersion !== 1) {
				throw new Error('Antigravity did not negotiate ACP v1.');
			}
			const capabilities = record(result.agentCapabilities);
			this.canLoad = capabilities?.loadSession === true;
			this.canList = record(record(capabilities?.sessionCapabilities)?.list) !== undefined;
			return rpc;
		} catch (error) {
			rpc.close(new Error(message(error)));
			throw error;
		}
	}

	private async attach(): Promise<StdioRpc> {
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
				this.changed.clear();
				this.chunk = undefined;
				this.reset = true;
				this.loadingSession = true;
				await rpc.request('session/load', { ...params, sessionId }, 60000);
			} else {
				const result = record(await rpc.request('session/new', params, 60000));
				this.sessionId = string(result?.sessionId);
				if (!this.sessionId) {
					throw new Error('Antigravity did not return a session ID.');
				}
			}
		} catch (error) {
			rpc.close(new Error(message(error)));
			throw error;
		} finally {
			this.loadingSession = false;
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
		const items = new Map<string, HistoryItem>();
		const cursors = new Set<string>();
		let cursor: string | undefined;
		do {
			const result = record(await rpc.request('session/list', { cwd: this.cwd, cursor }));
			if (!Array.isArray(result?.sessions)) {
				throw new Error('Antigravity returned an invalid session list.');
			}
			for (const value of result.sessions) {
				const session = record(value);
				const sessionId = string(session?.sessionId);
				const cwd = string(session?.cwd);
				if (!sessionId || !cwd) {
					throw new Error('Antigravity returned a session without an ID or working directory.');
				}
				if (cwd === this.cwd && !items.has(sessionId)) {
					items.set(sessionId, {
						sessionId,
						label: string(session?.title)?.trim() || 'Untitled session',
						description: string(session?.updatedAt),
						detail: sessionId,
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
		} while (cursor && !this.closed);
		if (this.closed) {
			return;
		}
		if (!items.size) {
			void vscode.window.showInformationMessage(`No Antigravity history for ${this.branch}.`);
			return;
		}
		const item = await vscode.window.showQuickPick([...items.values()], {
			title: `Antigravity History · ${this.branch}`,
			placeHolder: 'Search sessions in this worktree',
			matchOnDetail: true,
		}, this.cancellation.token);
		if (item && !this.closed) {
			this.gui.resume(this, item.sessionId);
		}
	}

	private receive(value: unknown): void {
		const input = record(value);
		switch (input?.type) {
			case 'ready':
				this.ready = true;
				this.publish(true);
				if (this.sessionId && !this.attached && !this.error) {
					this.run(async () => { await this.attach(); });
				}
				break;
			case 'history':
				this.run(() => this.history());
				break;
			case 'send': {
				const text = string(input.text);
				const submission = string(input.submission);
				if (text?.trim() && submission && !this.approvals.size) {
					this.run(() => this.prompt(text, submission));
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
					this.schedule();
				}
				break;
			case 'approve': {
				const key = string(input.key);
				const decision = string(input.decision);
				const approval = key ? this.approvals.get(key) : undefined;
				if (this.rpc && key && approval?.view.decisions.some(option => option.id === decision)) {
					try {
						this.rpc.reply(approval.id, { outcome: { outcome: 'selected', optionId: decision } });
						this.approvals.delete(key);
					} catch (error) {
						this.error = this.gui.report(error);
					}
					this.schedule();
				}
				break;
			}
		}
	}

	private run(action: () => Promise<void>): void {
		if (this.busy || this.closed) {
			return;
		}
		this.error = undefined;
		this.busy = true;
		this.schedule();
		void action().catch(error => {
			if (!this.closed) {
				this.error = this.gui.report(error instanceof RpcError && error.code === -32000
					? new Error('Antigravity authentication required. Sign in with agy acp --login in a terminal.')
					: error);
			}
		}).finally(() => {
			this.busy = false;
			this.schedule();
		});
	}

	private async prompt(text: string, submission: string): Promise<void> {
		await this.verifyDirectory();
		const rpc = await this.attach();
		if (this.closed) {
			return;
		}
		this.prompting = true;
		this.submission = submission;
		this.chunk = undefined;
		this.schedule();
		try {
			const response = record(await rpc.request('session/prompt', {
				sessionId: this.sessionId, prompt: [{ type: 'text', text }],
			}, null));
			if (!string(response?.stopReason)) {
				throw new Error('Antigravity returned an invalid prompt response.');
			}
			this.sent = submission;
		} finally {
			this.prompting = false;
			this.submission = undefined;
			this.stopping = false;
			this.chunk = undefined;
			if (this.rpc === rpc) {
				this.cancelApprovals(rpc);
			}
		}
	}

	private cancelApprovals(rpc: StdioRpc): void {
		for (const [key, approval] of this.approvals) {
			rpc.reply(approval.id, { outcome: { outcome: 'cancelled' } });
			this.approvals.delete(key);
		}
	}

	private event(rpc: StdioRpc, { id, method, params }: ServerEvent): void {
		const matches = !!this.sessionId && params.sessionId === this.sessionId;
		if (id !== undefined) {
			if (method !== 'session/request_permission' || !matches || !(this.loadingSession || this.attached)) {
				if (method === 'session/request_permission') {
					rpc.reply(id, { outcome: { outcome: 'cancelled' } });
				} else {
					rpc.reject(id, 'This ACP client does not support this request.');
				}
				return;
			}
			this.permission(rpc, id, params);
			return;
		}
		if (method !== 'session/update' || !matches) {
			return;
		}
		const update = record(params.update);
		const kind = string(update?.sessionUpdate);
		if (!update || !kind) {
			return;
		}
		switch (kind) {
			case 'user_message_chunk':
			case 'agent_message_chunk':
			case 'agent_thought_chunk': {
				const content = record(update.content);
				const text = content?.type === 'text' ? string(content.text) : content?.type === 'image' ? '[Image]' : undefined;
				if (text) {
					if (kind === 'user_message_chunk' && this.submission) {
						this.sent = this.submission;
					}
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
						text: string(update.title) ?? previous?.text ?? 'Tool call',
						status: string(update.status) ?? previous?.status,
						detail: detail ?? previous?.detail,
					});
				}
				break;
			}
		}
	}

	private appendChunk(kind: string, text: string): void {
		if (this.chunk?.kind === kind) {
			this.chunk.row.text += text;
			this.changed.add(this.chunk.row);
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
		if (previous) {
			this.changed.delete(previous);
		}
		this.rows.set(row.id, row);
		this.changed.add(row);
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
		this.approvals.set(key, {
			id, view: { key, title: 'Antigravity requests permission', detail, decisions },
		});
		this.schedule();
	}

	private schedule(): void {
		if (!this.ready || this.closed || this.timer) {
			return;
		}
		this.timer = setTimeout(() => {
			this.timer = undefined;
			if (this.ready && !this.closed) {
				this.publish(this.reset);
			}
		}, 32);
	}

	private publish(reset: boolean): void {
		const rows = [...(reset ? this.rows.values() : this.changed)];
		this.reset = false;
		this.changed.clear();
		void this.panel.webview.postMessage({
			type: 'update', reset, rows, sent: this.sent, approvals: [...this.approvals.values()].map(approval => approval.view),
			state: {
				status: this.stopping ? 'Stopping…' : this.prompting ? 'Antigravity is working…' : this.busy ? 'Loading…' : 'Ready',
				busy: this.busy || this.approvals.size > 0, canStop: this.prompting && !this.stopping, error: this.error,
			},
		});
	}
}
