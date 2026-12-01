import { randomUUID } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as vscode from 'vscode';
import { available, canonical, contains } from './git';
import { CodexRpc, message, record, RpcError, RpcId, ServerEvent } from './codexRpc';
import { CodexTranscript, Row, string } from './codexTranscript';
import { directExecutable, Preset, SessionFocus } from './terminals';
import { WorktreeNode, worktreeName } from './tree';

type Decision = { id: string; label: string };
type Approval = { key: string; title: string; detail: string; decisions: Decision[] };
type PendingApproval = { id: RpcId; view: Approval; event: ServerEvent };
type Page = { data: unknown[]; nextCursor: string | null };

function page(value: unknown): Page {
	const result = record(value);
	if (!Array.isArray(result?.data) || (result.nextCursor !== null && typeof result.nextCursor !== 'string')) {
		throw new Error('Codex returned an invalid history page.');
	}
	return { data: result.data, nextCursor: result.nextCursor };
}

function escapeHtml(text: string): string {
	return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

function html(webview: vscode.Webview, media: vscode.Uri, branch: string, cwd: string): string {
	const nonce = randomUUID();
	const asset = (file: string) => webview.asWebviewUri(vscode.Uri.joinPath(media, file)).toString();
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'">
<link rel="stylesheet" href="${asset('codex.css')}">
<title>Codex · ${escapeHtml(branch)}</title>
</head>
<body>
<header>
	<div><strong>${escapeHtml(branch)}</strong><div id="cwd">${escapeHtml(cwd)}</div></div>
	<button id="history" type="button">History</button>
</header>
<main id="scroll">
	<button id="older" type="button" hidden>Load earlier messages</button>
	<div id="transcript"></div>
</main>
<section id="approvals" aria-label="Codex requests"></section>
<form id="composer">
	<div id="status" role="status"></div>
	<div id="error" role="alert" hidden></div>
	<ul id="attachments" aria-label="Attached worktree files" hidden></ul>
	<textarea id="prompt" aria-label="Message Codex" placeholder="Message Codex" rows="3"></textarea>
	<div id="actions">
		<span id="drop-hint">Hold Shift to drop files</span>
		<button id="stop" type="button" hidden>Stop</button>
		<button id="send" type="submit" disabled>Send</button>
	</div>
</form>
<script nonce="${nonce}" src="${asset('codex.js')}"></script>
</body>
</html>`;
}

export function useCodexGui(preset?: Preset): boolean {
	return preset?.id === 'codex' && vscode.workspace.getConfiguration('worktreeSidebar').get('codexInterface') === 'gui';
}

type Server = { rpc: CodexRpc; threads: Map<string, CodexSession>; idle?: NodeJS.Timeout };

export class CodexGui implements vscode.Disposable {
	private readonly sessions = new Set<CodexSession>();
	private readonly servers = new Map<string, Server>();
	private readonly media: vscode.Uri;

	constructor(
		extension: vscode.Uri,
		private readonly version: string,
		private readonly log: vscode.LogOutputChannel,
		private readonly onChange: () => void,
		private readonly worktreeForFile: (location: string) => string | undefined,
	) {
		this.media = vscode.Uri.joinPath(extension, 'media');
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
		const file = await realpath(fileURLToPath(uri));
		if (!contains(cwd, file) || this.worktreeForFile(file) !== cwd || !(await stat(file)).isFile()) {
			throw new Error('Drop files from this Codex editor’s worktree.');
		}
		return file;
	}

	private create(cwd: string, branch: string, executable: string, threadId?: string): CodexSession {
		const number = 1 + Math.max(0, ...[...this.sessions].filter(session => session.cwd === cwd).map(session => session.number));
		const panel = vscode.window.createWebviewPanel('worktreeSidebar.codexGui', `Codex · ${branch} #${number}`, vscode.ViewColumn.Active, {
			enableScripts: true,
			localResourceRoots: [this.media],
		});
		const session = new CodexSession(this, panel, cwd, branch, executable, number, threadId);
		this.sessions.add(session);
		panel.webview.html = html(panel.webview, this.media, branch, cwd);
		this.onChange();
		return session;
	}

	async server(executable: string): Promise<Server> {
		let server = this.servers.get(executable);
		if (!server) {
			const threads = new Map<string, CodexSession>();
			const rpc = new CodexRpc(executable, this.version, event => {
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
			server = { rpc, threads };
			this.servers.set(executable, server);
		}
		clearTimeout(server.idle);
		server.idle = undefined;
		await server.rpc.ready;
		return server;
	}

	async history(session: CodexSession, server: Server): Promise<void> {
		const token = session.cancellation.token;
		if (token.isCancellationRequested) {
			return;
		}

		type HistoryItem = vscode.QuickPickItem & (
			{ action: 'resume'; threadId: string } | { action: 'more'; cursor: string }
		);
		const picker = vscode.window.createQuickPick<HistoryItem>();
		picker.title = `Codex History · ${session.branch}`;
		picker.placeholder = 'Search session titles in this worktree';
		const subscriptions: vscode.Disposable[] = [];
		let debounce: NodeJS.Timeout | undefined;
		let revision = 0;
		let closed = false;
		let threadId: string | undefined;
		try {
			threadId = await new Promise<string | undefined>((resolve, reject) => {
				const load = async (cursor: string | null) => {
					const requestRevision = revision;
					try {
						const result = page(await server.rpc.request('thread/list', {
							cwd: session.cwd, limit: 24, cursor, searchTerm: picker.value.trim() || null,
						}));
						if (closed || requestRevision !== revision) {
							return;
						}
						const items: HistoryItem[] = cursor ? picker.items.filter(item => item.action === 'resume') : [];
						for (const value of result.data) {
							const thread = record(value);
							const id = string(thread?.id);
							const cwd = string(thread?.cwd);
							if (!id || !cwd) {
								throw new Error('Codex returned a session without an ID or working directory.');
							}
							if (cwd === session.cwd) {
								items.push({
									action: 'resume',
									threadId: id,
									label: string(thread?.name)?.trim() || string(thread?.preview)?.trim().slice(0, 100) || 'Untitled session',
									alwaysShow: true,
								});
							}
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
				subscriptions.push(
				token.onCancellationRequested(() => resolve(undefined)),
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
		if (existing) {
			existing.focus();
		} else {
			this.create(session.cwd, session.branch, session.executable, threadId);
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
	private flushTimer?: NodeJS.Timeout;
	private operation?: Promise<void>;
	private turn?: string;
	private completedTurn?: string;
	private interrupting = false;
	private historyCursor?: string | null;
	private olderRows: Row[] = [];
	private approvalsChanged = false;
	private sent?: string;
	private error?: string;

	constructor(
		private readonly gui: CodexGui,
		readonly panel: vscode.WebviewPanel,
		readonly cwd: string,
		readonly branch: string,
		readonly executable: string,
		readonly number: number,
		public threadId?: string,
	) {
		panel.onDidDispose(() => this.dispose());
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
		this.schedule();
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
			? { threadId: this.threadId, cwd: this.cwd, excludeTurns: true }
			: { cwd: this.cwd }));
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
		this.threadId = id;
		this.server = server;
		server.threads.set(id, this);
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
		this.olderRows = [...this.transcript.prepend(result.data), ...this.olderRows];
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
					this.schedule();
				}
				break;
			case 'ready':
				this.ready = true;
				this.publish(true);
				if (this.threadId && !this.server && !this.error) {
					this.run(async () => {
						const server = await this.attach();
						if (!this.closed) {
							await this.loadHistory(server);
						}
					});
				}
				break;
			case 'send': {
				const text = string(input.text);
				const submission = string(input.submission);
				if (!this.turn && text?.trim() && submission) {
					this.run(async () => {
						await this.fileDrops;
						const files = [...this.attachments.values()];
						const prompt = files.length
							? `${text}\n\nWorktree file references:\n${files.map(file => '- ' + JSON.stringify(file.relative)).join('\n')}`
							: text;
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
						const result = record(await server.rpc.request('turn/start', {
							threadId: this.threadId, cwd: this.cwd, clientUserMessageId: submission,
							input: [{ type: 'text', text: prompt, text_elements: [] }],
						}));
						const turn = record(result?.turn);
						const id = string(turn?.id);
						if (!id) {
							throw new Error('Codex returned an invalid turn.');
						}
						if (id !== this.completedTurn && turn?.status === 'inProgress') {
							this.turn = id;
						}
						this.sent = submission;
						for (const file of files) {
							if (this.attachments.get(file.relative) === file) {
								this.attachments.delete(file.relative);
								this.attachmentsChanged = true;
							}
						}
					});
				}
				break;
			}
			case 'stop':
				if (this.server && this.turn && !this.interrupting) {
					this.interrupting = true;
					const server = this.server;
					void this.interrupt(server, this.turn).catch(error => {
						this.error = this.gui.report(error);
					}).finally(() => {
						this.interrupting = false;
						this.schedule();
					});
					this.schedule();
				}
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
				if (request && decision && request.view.decisions.some(option => option.id === decision)) {
					void this.answer(request, decision).catch(error => {
						this.error = this.gui.report(error);
						this.schedule();
					});
				}
				break;
			}
		}
	}

	private run(action: () => Promise<void>): void {
		if (this.operation || this.closed) {
			return;
		}
		this.error = undefined;
		this.operation = action().catch(error => {
			this.error = this.gui.report(error);
		}).finally(() => {
			this.operation = undefined;
			this.schedule();
		});
		this.schedule();
	}

	event(event: ServerEvent): void {
		const { method, params, id } = event;
		if (id !== undefined) {
			this.request(event, id);
			return;
		}
		switch (method) {
			case 'turn/started':
				this.turn = string(record(params.turn)?.id);
				this.error = undefined;
				break;
			case 'turn/completed': {
				const turn = record(params.turn);
				const id = string(turn?.id);
				if (id === this.turn) {
					this.turn = undefined;
				}
				this.completedTurn = id;
				const error = string(record(turn?.error)?.message);
				if (error) {
					this.error = error;
				}
				break;
			}
			case 'serverRequest/resolved':
				this.pending.delete(JSON.stringify(params.requestId));
				this.approvalsChanged = true;
				break;
			default:
				if (!this.transcript.event(method, params)) {
					return;
				}
		}
		this.schedule();
	}

	private request(event: ServerEvent, id: RpcId): void {
		const { method, params } = event;
		const key = JSON.stringify(id);
		const reason = string(params.reason);
		let view: Approval;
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
				break;
			}
			case 'item/tool/requestUserInput':
				view = { key, title: 'Codex needs input', detail: '',
					decisions: [{ id: 'answer', label: 'Answer' }, { id: 'decline', label: 'Dismiss' }] };
				break;
			default:
				this.server?.rpc.reject(id, `Unsupported Codex request: ${method}`);
				this.error = `This Codex request is unavailable in the GUI: ${method}.`;
				this.schedule();
				return;
		}
		this.pending.set(key, { id, view, event });
		this.approvalsChanged = true;
		this.schedule();
	}

	private async answer(request: PendingApproval, decision: string): Promise<void> {
		const server = this.server;
		if (!server) {
			return;
		}
		this.pending.delete(request.view.key);
		this.approvalsChanged = true;
		this.schedule();
		if (request.event.method === 'item/tool/requestUserInput') {
			const answers = decision === 'answer' ? await this.ask(request.event.params.questions) : {};
			if (!this.closed && this.server === server) {
				server.rpc.reply(request.id, { answers });
			}
		} else {
			server.rpc.reply(request.id, { decision });
		}
	}

	private async ask(value: unknown): Promise<Record<string, { answers: string[] }>> {
		const answers: [string, { answers: string[] }][] = [];
		for (const raw of Array.isArray(value) ? value : []) {
			const question = record(raw);
			const id = string(question?.id);
			const prompt = string(question?.question);
			if (!id || !prompt || this.closed) {
				break;
			}
			const options: (vscode.QuickPickItem & { other?: boolean })[] = [];
			for (const item of Array.isArray(question?.options) ? question.options : []) {
				const option = record(item);
				const label = string(option?.label);
				if (label) {
					options.push({ label, detail: string(option?.description) });
				}
			}
			if (options.length && question?.isOther) {
				options.push({ label: 'Enter a different answer…', other: true });
			}
			const token = this.cancellation.token;
			const choice = options.length ? await vscode.window.showQuickPick(options, { title: prompt }, token) : undefined;
			const answer = !options.length || choice?.other
				? await vscode.window.showInputBox({ prompt, password: question?.isSecret === true }, token) : choice?.label;
			if (answer === undefined) {
				break;
			}
			answers.push([id, { answers: [answer] }]);
		}
		return Object.fromEntries(answers);
	}

	private async interrupt(server: Server, turnId: string): Promise<void> {
		await server.rpc.request('turn/interrupt', { threadId: this.threadId, turnId });
	}

	disconnected(error: Error): void {
		this.server = undefined;
		this.turn = undefined;
		this.pending.clear();
		this.approvalsChanged = true;
		this.error = this.gui.report(error);
		this.schedule();
	}

	private schedule(): void {
		if (!this.ready || this.closed || this.flushTimer) {
			return;
		}
		this.flushTimer = setTimeout(() => {
			this.flushTimer = undefined;
			if (this.ready && !this.closed) {
				this.publish(false);
			}
		}, 32);
	}

	private publish(reset: boolean): void {
		const changes = this.transcript.drain();
		const older = this.olderRows;
		this.olderRows = [];
		const approvals = reset || this.approvalsChanged ? [...this.pending.values()].map(request => request.view) : undefined;
		this.approvalsChanged = false;
		const attachments = reset || this.attachmentsChanged ? [...this.attachments.keys()] : undefined;
		this.attachmentsChanged = false;
		void this.panel.webview.postMessage({
			type: 'update', reset, approvals, attachments, sent: this.sent,
			rows: reset ? this.transcript.all() : changes.rows,
			deltas: reset ? undefined : changes.deltas,
			older: reset ? undefined : older,
			state: {
				status: this.interrupting ? 'Stopping…' : this.turn ? 'Codex is working…' : this.operation ? 'Loading…' : 'Ready',
				busy: Boolean(this.operation || this.turn),
				canStop: Boolean(this.turn && !this.interrupting),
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
