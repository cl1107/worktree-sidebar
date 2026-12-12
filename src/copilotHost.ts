import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { on, once } from 'node:events';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import WebSocket = require('ws');
import type { ChatAction, ChatState, Snapshot, StateAction } from '@microsoft/agent-host-protocol' with { 'resolution-mode': 'import' };
import type { AhpClient, AhpTransport } from '@microsoft/agent-host-protocol/client' with { 'resolution-mode': 'import' };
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

function isChatAction(action: StateAction): action is ChatAction {
	return action.type.startsWith('chat/');
}

export class CopilotHost {
	private client?: AhpClient;
	private protocol?: typeof import('@microsoft/agent-host-protocol', { with: { 'resolution-mode': 'import' } });
	private closed = false;
	private session?: string;
	private turnStart?: number;
	state?: ChatState;

	constructor(private readonly update: (state: ChatState) => void, private readonly fail: (error: unknown) => void) {}

	async start(transport: AhpTransport, cwd: string) {
		const { AhpClient } = await import('@microsoft/agent-host-protocol/client');
		const protocol = this.protocol = await import('@microsoft/agent-host-protocol');
		if (this.closed) return transport.close();
		const client = this.client = new AhpClient(transport);
		client.connect();
		await client.initialize({ clientId: randomUUID(), protocolVersions: [protocol.PROTOCOL_VERSION] });
		const channel = 'copilotcli:/' + randomUUID();
		await client.request('createSession', {
			channel, provider: 'copilotcli', workingDirectories: [pathToFileURL(cwd).href], config: { isolation: 'folder' },
		});
		this.session = channel;
		const session = (await client.subscribe(channel)).result.snapshot?.state;
		if (!session || !('defaultChat' in session) || !session.defaultChat || session.workingDirectories?.length !== 1
			|| fileURLToPath(session.workingDirectories[0]) !== cwd) {
			throw new Error('Copilot did not open the requested worktree.');
		}
		const { result, subscription } = await client.subscribe(session.defaultChat);
		const state = result.snapshot?.state;
		if (!state || !isChatState(state)) throw new Error('Missing Copilot chat snapshot.');
		this.state = state;
		this.update(state);
		for await (const event of subscription) {
			if (event.type === 'authRequired') throw new Error('Sign in to GitHub Copilot in VS Code.');
			if (event.type !== 'action') continue;
			const { action, rejectionReason } = event.params;
			if (rejectionReason) {
				this.fail(new Error(rejectionReason));
				continue;
			}
			if (!isChatAction(action)) continue;
			this.state = protocol.chatReducer(this.state, action);
			this.update(this.state);
		}
		if (!this.closed) throw new Error('Copilot Agent Host disconnected.');
	}

	send(text: string, turnId: string) {
		if (!this.client || !this.protocol || !this.state || this.state.activeTurn) throw new Error('Copilot is not ready.');
		this.turnStart = performance.now();
		this.client.dispatch(this.state.resource, {
			type: this.protocol.ActionType.ChatTurnStarted, turnId, startedAt: new Date().toISOString(),
			message: { text, origin: { kind: this.protocol.MessageKind.User } },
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

	async dispose() {
		if (this.closed) return;
		this.closed = true;
		const client = this.client;
		if (!client) return;
		try {
			if (this.session && client.connectionState.status === 'connected') {
				await client.request('disposeSession', { channel: this.session });
			}
		} finally {
			await client.shutdown();
		}
	}
}
