import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { on, once } from 'node:events';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import WebSocket = require('ws');
import type { SessionState, MessageEmbeddedResourceAttachment, SessionAction, ChatAction, ChatInputAnswer, ChatInputRequest, ChatInputResponseKind, ChatState, Snapshot, StateAction } from '@microsoft/agent-host-protocol' with { 'resolution-mode': 'import' };
import type { AhpClient, AhpTransport } from '@microsoft/agent-host-protocol/client' with { 'resolution-mode': 'import' };
import type { ChatImage } from './chatImages';
import { CopilotOptions } from './copilotOptions';
import { HistoryEntry, historyTime } from './sessionHistory';
import { needsAutoTitle, sanitizeSessionTitle } from './sessionTitle';
import { record } from './stdioRpc';

export async function localTransport(cli: string): Promise<AhpTransport> {
	const { stdout } = await promisify(execFile)(cli, ['agent', 'endpoints'], { timeout: 10000 });
	const endpoints = record(JSON.parse(stdout))?.endpoints;
	if (!Array.isArray(endpoints)) throw new Error('Invalid Agent Host endpoint registry.');
	const editors = endpoints.map(record).filter(entry => entry?.type === 'editor');
	const host = editors.find(entry => entry?.pid === process.ppid) ?? (editors.length === 1 ? editors[0] : undefined);
	const endpoint = record(host?.endpoint);
	if (endpoint?.type !== 'socket' || typeof endpoint.path !== 'string' || typeof host?.connectionToken !== 'string') {
		throw new Error('No unique local VS Code Agent Host socket. Enable Agent Host and sign in to Copilot in VS Code.');
	}
	const socket = new WebSocket('ws+unix://' + endpoint.path + ':/?tkn=' + encodeURIComponent(host.connectionToken),
		{ handshakeTimeout: 10000 });
	await once(socket, 'open');
	const messages = on(socket, 'message', { close: ['close'] });
	return {
		send: frame => socket.send(typeof frame === 'string' ? frame : JSON.stringify(frame)),
		async recv() {
			const next = await messages.next();
			if (next.done) return null;
			return { kind: 'text', text: next.value[0].toString() };
		},
		close: () => socket.close(),
	};
}

function isChatState(state: Snapshot['state']): state is ChatState {
	return 'turns' in state && Array.isArray(state.turns) && typeof state.resource === 'string';
}

// SessionStatus.IsArchived bit from @microsoft/agent-host-protocol.
const SESSION_STATUS_ARCHIVED = 64;

export async function copilotHistory(transport: AhpTransport, cwd: string, signal?: AbortSignal) {
	const all = await copilotAllHistory(transport, signal);
	return { items: all.items.filter(item => item.cwd === cwd) };
}

export async function copilotAllHistory(transport: AhpTransport, signal?: AbortSignal) {
	const { AhpClient } = await import('@microsoft/agent-host-protocol/client');
	const { PROTOCOL_VERSION } = await import('@microsoft/agent-host-protocol');
	const client = new AhpClient(transport);
	client.connect();
	try {
		signal?.throwIfAborted();
		await client.initialize({ clientId: randomUUID(), protocolVersions: [PROTOCOL_VERSION] });
		const items: HistoryEntry[] = [];
		let cursor: string | undefined;
		do {
			signal?.throwIfAborted();
			const page = await client.request('listSessions', { channel: 'ahp-root://', cursor });
			for (const session of page.items) {
				if (session.provider !== 'copilotcli' || session.workingDirectories?.length !== 1) continue;
				const [folder] = session.workingDirectories;
				if (!folder.startsWith('file:')) continue;
				let folderPath: string;
				try {
					folderPath = fileURLToPath(folder);
				} catch {
					continue;
				}
				const parsedTime = Date.parse(session.modifiedAt);
				const updatedAt = Number.isFinite(parsedTime) ? parsedTime : undefined;
				const rawTitle = session.title?.trim() || undefined;
				const hasNativeName = Boolean(rawTitle && !needsAutoTitle(rawTitle));
				const archived = typeof session.status === 'number' && (session.status & SESSION_STATUS_ARCHIVED) !== 0;
				items.push({
					sessionId: session.resource,
					label: (hasNativeName ? rawTitle : sanitizeSessionTitle(rawTitle)) || 'Untitled session',
					description: updatedAt !== undefined ? historyTime(updatedAt) : undefined,
					updatedAt,
					agent: 'copilot',
					cwd: folderPath,
					hasNativeName,
					rawPreview: rawTitle,
					archived: archived || undefined,
				});
			}
			cursor = page.nextCursor;
		} while (cursor);
		items.sort((a, b) => (b.updatedAt ?? -Infinity) - (a.updatedAt ?? -Infinity) || (b.description ?? '').localeCompare(a.description ?? ''));
		return { items };
	} finally {
		await client.shutdown();
	}
}

export async function copilotDeleteSession(transport: AhpTransport, sessionId: string): Promise<void> {
	const { AhpClient } = await import('@microsoft/agent-host-protocol/client');
	const { PROTOCOL_VERSION } = await import('@microsoft/agent-host-protocol');
	const client = new AhpClient(transport);
	client.connect();
	try {
		await client.initialize({ clientId: randomUUID(), protocolVersions: [PROTOCOL_VERSION] });
		await client.request('disposeSession', { channel: sessionId });
	} finally {
		await client.shutdown();
	}
}

export async function copilotSetSessionArchived(transport: AhpTransport, sessionId: string, isArchived: boolean): Promise<boolean> {
	const { AhpClient } = await import('@microsoft/agent-host-protocol/client');
	const { ActionType, PROTOCOL_VERSION } = await import('@microsoft/agent-host-protocol');
	const client = new AhpClient(transport);
	client.connect();
	try {
		const clientId = randomUUID();
		await client.initialize({ clientId, protocolVersions: [PROTOCOL_VERSION] });
		const { subscription } = await client.subscribe(sessionId);
		const { clientSeq } = client.dispatch(sessionId, {
			type: ActionType.SessionIsArchivedChanged,
			isArchived,
		});
		const timeoutMs = 4000;
		const ack = (async () => {
			for await (const event of subscription) {
				if (event.type !== 'action') continue;
				const { action, channel, rejectionReason, origin } = event.params;
				if (channel !== sessionId || action.type !== ActionType.SessionIsArchivedChanged) continue;
				if (origin && origin.clientId === clientId && origin.clientSeq === clientSeq) {
					return !rejectionReason;
				}
			}
			return false;
		})();
		let timer: NodeJS.Timeout | undefined;
		const timeout = new Promise<boolean>(resolve => {
			timer = setTimeout(() => resolve(false), timeoutMs);
			timer.unref?.();
		});
		try {
			return await Promise.race([ack, timeout]);
		} finally {
			clearTimeout(timer);
		}
	} catch {
		return false;
	} finally {
		await client.shutdown().catch(() => {});
	}
}

function isSession(state: Snapshot['state']): state is SessionState {
	return 'defaultChat' in state && typeof state.defaultChat === 'string';
}

function isSessionAction(action: StateAction): action is SessionAction {
	return action.type.startsWith('session/');
}

function isChatAction(action: StateAction): action is ChatAction {
	return action.type.startsWith('chat/');
}

export type CopilotInputScope = { turnId: string; partIndex: number };

type PendingInput = {
	requestId: string;
	scope: CopilotInputScope;
	clientSeq: number;
	done: Promise<void>;
	timer: NodeJS.Timeout;
	resolve(): void;
	reject(error: Error): void;
};

export class CopilotHost {
	readonly options = new CopilotOptions();
	private client?: AhpClient;
	private protocol?: typeof import('@microsoft/agent-host-protocol', { with: { 'resolution-mode': 'import' } });
	private closed = false;
	private session?: string;
	private unused = false;
	private turnStart?: number;
	private clientId?: string;
	private initialPermissionPending = false;
	private readonly pendingInputs = new Map<string, PendingInput>();
	private changingPermission?: { value: string; clientSeq: number; timer: NodeJS.Timeout; resolve(): void; reject(error: unknown): void };
	state?: ChatState;

	constructor(private readonly update: (state: ChatState) => void, private readonly fail: (error: unknown) => void) {}

	get sessionId() {
		return this.session;
	}

	get connected() {
		return Boolean(!this.closed && this.client?.connectionState.status === 'connected' && this.state);
	}

	get permissionBusy() {
		return this.initialPermissionPending || Boolean(this.changingPermission);
	}

	async older() {
		if (this.client && this.state?.turnsNextCursor) {
			await this.client.request('fetchTurns', { channel: this.state.resource, cursor: this.state.turnsNextCursor });
		}
	}

	async start(transport: AhpTransport, cwd: string, existing?: string, initialPermission?: string) {
		const { AhpClient } = await import('@microsoft/agent-host-protocol/client');
		const protocol = this.protocol = await import('@microsoft/agent-host-protocol');
		if (this.closed) return transport.close();
		const client = this.client = new AhpClient(transport);
		client.connect();
		try {
			const root = 'ahp-root://';
			const updates = client.attachSubscription(root);
			this.clientId = randomUUID();
			const init = await client.initialize({
				clientId: this.clientId, protocolVersions: [protocol.PROTOCOL_VERSION], initialSubscriptions: [root],
			});
			for (const { state } of init.snapshots) {
				if ('agents' in state) this.options.catalog(state.agents);
			}
			const channel = existing ?? 'copilotcli:/' + randomUUID();
			if (!existing) {
				await client.request('createSession', {
					channel, provider: 'copilotcli', workingDirectories: [pathToFileURL(cwd).href], config: { isolation: 'folder' },
				});
				this.unused = true;
			}
			this.session = channel;
			const sessionUpdates = await client.subscribe(channel);
			const session = sessionUpdates.result.snapshot?.state;
			if (!session || !isSession(session) || session.provider !== 'copilotcli' || !session.defaultChat || session.workingDirectories?.length !== 1
				|| fileURLToPath(session.workingDirectories[0]) !== cwd) {
				throw new Error('Copilot did not open the requested worktree.');
			}
			const { result, subscription } = await client.subscribe(session.defaultChat);
			const state = result.snapshot?.state;
			if (!state || !isChatState(state)) throw new Error('Missing Copilot chat snapshot.');
			this.options.session = session;
			this.state = state;
			this.initialPermissionPending = !existing && Boolean(initialPermission);
			const listening = Promise.all([updates, sessionUpdates.subscription, subscription].map(async stream => {
				for await (const event of stream) {
					if (event.type === 'authRequired') throw new Error('Sign in to GitHub Copilot in VS Code.');
					if (event.type !== 'action') continue;
					const { action, channel: actionChannel, rejectionReason, origin } = event.params;
					const changing = this.changingPermission;
					const isPermissionEcho = changing && actionChannel === this.session && action.type === protocol.ActionType.SessionConfigChanged
						&& origin && origin.clientId === this.clientId && origin.clientSeq === changing.clientSeq;
					if (rejectionReason) {
						const input = action.type === protocol.ActionType.ChatInputCompleted && actionChannel === this.state?.resource
							&& origin && origin.clientId === this.clientId
							? [...this.pendingInputs].find(([, pending]) => pending.clientSeq === origin.clientSeq)
							: undefined;
						if (isPermissionEcho) this.finishPermission(new Error(rejectionReason));
						else if (input) this.finishInput(input[0], new Error(rejectionReason));
						else this.fail(new Error(rejectionReason));
						continue;
					}
					if (action.type === 'root/agentsChanged') {
						this.options.catalog(action.agents);
					} else if (isSessionAction(action) && this.options.session) {
						this.options.session = protocol.sessionReducer(this.options.session, action);
						if (isPermissionEcho) this.finishPermission(this.options.session.config?.values.autoApprove === changing.value
							? undefined : new Error('Copilot did not apply the requested permission.'));
					} else if (isChatAction(action) && this.state) {
						this.state = protocol.chatReducer(this.state, action);
						for (const [key, pending] of this.pendingInputs) {
							if (!this.openInputRequest(pending.requestId, pending.scope)) this.finishInput(key);
						}
					} else {
						continue;
					}
					if (this.state) {
						if (this.state.activeTurn || this.state.turns.length) this.unused = false;
						if (!this.initialPermissionPending) this.update(this.state);
					}
				}
			}));
			if (this.initialPermissionPending && initialPermission) {
				try {
					await Promise.race([this.setPermission(initialPermission), listening.then(() => {
						throw new Error('Copilot Agent Host disconnected before applying permissions.');
					})]);
				} catch (error) {
					// Publish the error before making the composer ready. The launch draft can be retried by the user.
					if (!this.closed) this.fail(error);
				} finally {
					this.initialPermissionPending = false;
				}
			}
			if (this.state && !this.closed) this.update(this.state);
			await listening;
			if (!this.closed) throw new Error('Copilot Agent Host disconnected.');
		} finally {
			this.initialPermissionPending = false;
			this.finishPermission(new Error('Copilot Agent Host disconnected before applying permissions.'));
			for (const key of this.pendingInputs.keys()) {
				this.finishInput(key, new Error('Copilot Agent Host disconnected before acknowledging the answer.'));
			}
			if (!this.closed) this.state = undefined;
			if (this.client === client) this.client = undefined;
			await client.shutdown().catch(() => {});
		}
	}

	setPermission(value: string) {
		if (!this.client || !this.protocol || !this.session || !this.options.approvals.some(item => item.value === value)) {
			throw new Error('This Copilot permission is unavailable.');
		}
		if (this.changingPermission) throw new Error('Copilot is still applying permissions.');
		if (this.options.session?.config?.values.autoApprove === value) return Promise.resolve();
		const { clientSeq } = this.client.dispatch(this.session, { type: this.protocol.ActionType.SessionConfigChanged, config: { autoApprove: value } });
		return new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => this.finishPermission(new Error('Copilot did not acknowledge the permission change.')), 10000);
			this.changingPermission = { value, clientSeq, timer, resolve, reject };
		});
	}

	private finishPermission(error?: Error) {
		const change = this.changingPermission;
		if (!change) return;
		this.changingPermission = undefined;
		clearTimeout(change.timer);
		if (error) change.reject(error);
		else change.resolve();
	}

	send(text: string, turnId: string, images: ChatImage[] = []) {
		if (!this.client || !this.protocol || !this.state || this.state.activeTurn) throw new Error('Copilot is not ready.');
		if (this.client.connectionState.status !== 'connected') throw new Error('Copilot Agent Host disconnected.');
		if (this.permissionBusy) throw new Error('Copilot is still applying permissions.');
		if (images.length && !this.options.canImages) throw new Error('Choose a model that supports images.');
		const { MessageAttachmentKind } = this.protocol;
		const attachments = images.map<MessageEmbeddedResourceAttachment>((image, index) => ({
			type: MessageAttachmentKind.EmbeddedResource, label: 'Image ' + (index + 1),
			contentType: image.mimeType, data: image.data, displayKind: 'image',
		}));
		this.unused = false;
		this.turnStart = performance.now();
		this.client.dispatch(this.state.resource, {
			type: this.protocol.ActionType.ChatTurnStarted, turnId, startedAt: new Date().toISOString(),
			message: { text, model: this.options.selection, attachments, origin: { kind: this.protocol.MessageKind.User } },
		});
	}

	stop() {
		const turn = this.state?.activeTurn;
		if (!turn || !this.client || !this.protocol || !this.state) return;
		this.client.dispatch(this.state.resource, {
			type: this.protocol.ActionType.ChatTurnCancelled, turnId: turn.id,
			duration: this.turnStart === undefined ? 0 : Math.round(performance.now() - this.turnStart),
		});
	}

	approve(key: string, decision: string) {
		const turn = this.state?.activeTurn;
		if (!turn || !this.client || !this.protocol || !this.state) return;
		const part = turn.responseParts.find(item => item.kind === 'toolCall' && item.toolCall.toolCallId === key);
		if (part?.kind !== 'toolCall') return;
		const call = part.toolCall;
		const base = { turnId: turn.id, toolCallId: key };
		const { ActionType, ToolCallConfirmationReason, ToolCallCancellationReason } = this.protocol;
		if (call.status === 'pending-result-confirmation') {
			this.client.dispatch(this.state.resource, { ...base, type: ActionType.ChatToolCallResultConfirmed, approved: decision === 'allow' });
		} else if (call.status === 'pending-confirmation') {
			const option = call.options?.find(item => item.id === decision);
			const approved = call.options?.length ? option?.kind === 'approve' : decision === 'allow';
			const fields = { ...base, selectedOptionId: option?.id };
			this.client.dispatch(this.state.resource, approved
				? { ...fields, type: ActionType.ChatToolCallConfirmed, approved, confirmed: ToolCallConfirmationReason.UserAction }
				: { ...fields, type: ActionType.ChatToolCallConfirmed, approved, reason: ToolCallCancellationReason.Denied });
		}
	}

	openInputRequest(requestId: string, scope?: CopilotInputScope): ChatInputRequest | undefined {
		const turn = this.state?.activeTurn;
		if (!turn || (scope && turn.id !== scope.turnId)) return undefined;
		const part = scope ? turn.responseParts[scope.partIndex] : turn.responseParts.find(item =>
			item.kind === 'inputRequest' && item.request.id === requestId && item.response === undefined);
		return part?.kind === 'inputRequest' && part.request.id === requestId && part.response === undefined ? part.request : undefined;
	}

	completeInput(requestId: string, response: ChatInputResponseKind, answers?: Record<string, ChatInputAnswer>, scope?: CopilotInputScope): Promise<void> {
		const turn = this.state?.activeTurn;
		if (!turn || !this.client || !this.protocol || !this.state) throw new Error('Copilot is not ready.');
		if (this.client.connectionState.status !== 'connected') throw new Error('Copilot Agent Host disconnected.');
		const target = scope ?? {
			turnId: turn.id,
			partIndex: turn.responseParts.findIndex(item => item.kind === 'inputRequest' && item.request.id === requestId && item.response === undefined),
		};
		if (!this.openInputRequest(requestId, target)) throw new Error('This question is no longer waiting for an answer.');
		const key = JSON.stringify([target.turnId, target.partIndex, requestId]);
		const inFlight = this.pendingInputs.get(key);
		if (inFlight) return inFlight.done;
		const { clientSeq } = this.client.dispatch(this.state.resource, {
			type: this.protocol.ActionType.ChatInputCompleted,
			requestId,
			response,
			...(answers ? { answers } : {}),
		});
		let resolve!: () => void;
		let reject!: (error: Error) => void;
		const done = new Promise<void>((ok, fail) => {
			resolve = ok;
			reject = fail;
		});
		const timer = setTimeout(() => this.finishInput(key, new Error('Copilot did not confirm receipt. The answer may already have been received.')), 15000);
		timer.unref();
		this.pendingInputs.set(key, { requestId, scope: target, clientSeq, timer, done, resolve, reject });
		return done;
	}

	private finishInput(key: string, error?: Error): void {
		const pending = this.pendingInputs.get(key);
		if (!pending) return;
		this.pendingInputs.delete(key);
		clearTimeout(pending.timer);
		if (error) pending.reject(error);
		else pending.resolve();
	}

	async dispose() {
		if (this.closed) return;
		this.closed = true;
		this.finishPermission(new Error('Copilot session closed before applying permissions.'));
		for (const key of this.pendingInputs.keys()) {
			this.finishInput(key, new Error('Copilot session closed before acknowledging the answer.'));
		}
		const client = this.client;
		if (!client) return;
		try {
			// disposeSession removes history. Only discard our own untouched placeholder.
			if (this.unused && this.session && this.state && !this.state.activeTurn && !this.state.turns.length
				&& client.connectionState.status === 'connected') {
				await client.request('disposeSession', { channel: this.session });
			}
		} finally {
			await client.shutdown();
		}
	}
}
