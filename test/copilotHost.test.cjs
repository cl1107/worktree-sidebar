const assert = require('node:assert/strict');
const test = require('node:test');
const { pathToFileURL } = require('node:url');
const { setImmediate } = require('node:timers/promises');
const { CopilotHost, copilotAllHistory, copilotDeleteSession, copilotHistory, copilotSetSessionArchived } = require('../out/copilotHost');

test('Copilot binds the worktree, streams responses, confirms a tool, cancels and retains the conversation', async () => {
	const { InMemoryTransport } = await import('@microsoft/agent-host-protocol/client');
	const [transport, server] = InMemoryTransport.pair();
	const host = new CopilotHost(() => {}, assert.fail);
	const running = host.start(transport, process.cwd());
	const receive = async method => {
		const frame = JSON.parse((await server.recv()).text);
		assert.equal(frame.method, method);
		return frame;
	};
	const reply = (id, result) => server.send({ jsonrpc: '2.0', id, result });
	const init = await receive('initialize');
	assert.deepEqual(init.params.initialSubscriptions, ['ahp-root://']);
	const models = [
		{ id: 'vision', name: 'Vision', supportsVision: true, configSchema: { properties: {
			thinkingLevel: { type: 'string', title: 'Effort', default: 'low', enum: ['low', 'high'], enumLabels: ['Low', 'High'] },
		} } },
		{ id: 'text', name: 'Text' },
		{ id: 'blocked', name: 'Blocked', policyState: 'disabled' },
	];
	const agents = [{ provider: 'copilotcli', models }];
	reply(init.id, { protocolVersion: init.params.protocolVersions[0], snapshots: [
		{ resource: 'ahp-root://', state: { agents }, fromSeq: 0 },
	], serverSeq: 0 });
	const create = await receive('createSession');
	const { channel, workingDirectories } = create.params;
	assert.equal(create.params.provider, 'copilotcli');
	assert.deepEqual(workingDirectories, [pathToFileURL(process.cwd()).href]);
	assert.equal(create.params.config.isolation, 'folder');
	reply(create.id, null);
	const chat = 'ahp-chat:/test';
	for (const [resource, state] of [
		[channel, { provider: 'copilotcli', defaultChat: chat, workingDirectories, config: {
			schema: { properties: { autoApprove: { sessionMutable: true, enum: ['default', 'assisted', 'autoApprove'] } } },
			values: { autoApprove: 'default', availableApprovalModes: ['default', 'assisted'] },
		} }],
		[chat, { resource: chat, turns: [], status: 0, title: 'Chat', modifiedAt: new Date().toISOString() }],
	]) {
		const subscription = await receive('subscribe');
		assert.equal(subscription.params.channel, resource);
		reply(subscription.id, { snapshot: { resource, state, fromSeq: 0 } });
	}
	await setImmediate();
	const turnId = 'test-turn';
	let serverSeq = 0;
	const emit = action => server.send({ jsonrpc: '2.0', method: 'action',
		params: { channel: chat, action: { turnId, ...action }, serverSeq: ++serverSeq } });
	const options = host.options;
	assert.deepEqual(options.picker(false).models.map(item => item.value), ['vision', 'text']);
	assert.throws(() => options.selectModel('blocked'));
	assert.throws(() => host.setPermission('autoApprove'));
	const permissionChange = host.setPermission('assisted');
	const permission = await receive('dispatchAction');
	assert.equal(permission.params.channel, channel);
	assert.deepEqual(permission.params.action.config, { autoApprove: 'assisted' });
	assert.equal(host.permissionBusy, true);
	assert.throws(() => host.send('Wait for permissions', 'too-soon'), /applying permissions/);
	server.send({ jsonrpc: '2.0', method: 'action', params: {
		channel, action: permission.params.action, serverSeq: ++serverSeq,
		origin: { clientId: init.params.clientId, clientSeq: permission.params.clientSeq },
	} });
	await permissionChange;
	assert.equal(host.options.permissionPicker(false).selected, 'assisted');
	options.selectModel('vision');
	assert.equal(options.picker(false).effort.label, 'Low');
	options.selectEffort('high');
	const image = { mimeType: 'image/png', data: 'AAAA' };
	host.send('Check changes', turnId, [image]);
	const start = await receive('dispatchAction');
	assert.equal(start.params.channel, chat);
	assert.equal(start.params.action.message.text, 'Check changes');
	assert.deepEqual(start.params.action.message.model, { id: 'vision', config: { thinkingLevel: 'high' } });
	const [attachment] = start.params.action.message.attachments;
	assert.equal(attachment.type, 'embeddedResource');
	assert.equal(attachment.contentType, image.mimeType);
	assert.equal(attachment.data, image.data);
	emit(start.params.action);
	emit({ type: 'chat/responsePart', part: { id: 'text', kind: 'markdown', content: 'Checking' } });
	emit({ type: 'chat/delta', partId: 'text', content: ' files' });
	emit({ type: 'chat/toolCallStart', toolCallId: 'tool', toolName: 'read', displayName: 'Read' });
	emit({ type: 'chat/toolCallReady', toolCallId: 'tool', invocationMessage: 'Read file' });
	await setImmediate();
	assert.equal(host.state.activeTurn.responseParts[0].content, 'Checking files');
	host.approve('tool', 'deny');
	const decision = (await receive('dispatchAction')).params.action;
	assert.equal(decision.approved, false);
	assert.equal(decision.toolCallId, 'tool');
	host.stop();
	const stop = (await receive('dispatchAction')).params.action;
	assert.equal(stop.type, 'chat/turnCancelled');
	emit(stop);
	await setImmediate();
	assert.equal(host.state.activeTurn, undefined);
	options.selectModel('text');
	assert.equal(options.picker(false).efforts.length, 0);
	assert.equal(options.selection.config, undefined);
	assert.throws(() => host.send('Image', 'next', [image]), /supports images/);
	await Promise.all([running, host.dispose()]);
	assert.equal(await server.recv(), null);
});

test('Copilot applies the chosen Home permission before advertising launch readiness', async () => {
	const { InMemoryTransport } = await import('@microsoft/agent-host-protocol/client');
	const [transport, server] = InMemoryTransport.pair();
	const updates = [];
	const host = new CopilotHost(state => updates.push(state), assert.fail);
	const running = host.start(transport, process.cwd(), undefined, 'assisted');
	const read = async method => {
		const frame = JSON.parse((await server.recv()).text);
		assert.equal(frame.method, method);
		return frame;
	};
	const reply = (frame, result) => server.send({ jsonrpc: '2.0', id: frame.id, result });
	const init = await read('initialize');
	reply(init, { protocolVersion: init.params.protocolVersions[0], snapshots: [], serverSeq: 0 });
	const create = await read('createSession');
	const { channel, workingDirectories } = create.params;
	reply(create, null);
	const chat = 'ahp-chat:/launch';
	const session = await read('subscribe');
	reply(session, { snapshot: { resource: channel, fromSeq: 0, state: {
		provider: 'copilotcli', defaultChat: chat, workingDirectories, config: {
			schema: { properties: { autoApprove: { sessionMutable: true, enum: ['default', 'assisted', 'autoApprove'], enumLabels: ['Ask', 'Assisted', 'Full'] } } },
			values: { autoApprove: 'default', availableApprovalModes: ['default', 'assisted'] },
		},
	} } });
	const subscribeChat = await read('subscribe');
	reply(subscribeChat, { snapshot: { resource: chat, fromSeq: 0, state: { resource: chat, turns: [] } } });
	const permission = await read('dispatchAction');
	assert.equal(permission.params.channel, channel);
	assert.equal(permission.params.action.config.autoApprove, 'assisted');
	assert.equal(updates.length, 0);
	assert.throws(() => host.send('No early prompt', 'early'), /applying permissions/);
	assert.deepEqual(host.options.permissionPicker(true).options.map(item => [item.label, item.requiresConfirmation]), [['Ask', false], ['Assisted', true]]);
	const ack = (seq, clientId) => server.send({ jsonrpc: '2.0', method: 'action', params: {
		channel, action: permission.params.action, serverSeq: seq,
		origin: { clientId, clientSeq: permission.params.clientSeq },
	} });
	ack(1, 'another-client');
	await setImmediate();
	assert.equal(updates.length, 0);
	ack(2, init.params.clientId);
	await setImmediate();
	assert.equal(updates.length, 1);
	assert.equal(host.permissionBusy, false);
	assert.equal(host.options.permissionPicker(false).selected, 'assisted');
	host.send('Ready', 'first');
	assert.equal((await read('dispatchAction')).params.action.type, 'chat/turnStarted');
	await Promise.all([running, host.dispose()]);
});

test('Copilot history follows all pages and isolates worktrees and providers', async () => {
	const { InMemoryTransport } = await import('@microsoft/agent-host-protocol/client');
	const [transport, server] = InMemoryTransport.pair();
	const history = copilotHistory(transport, process.cwd());
	const reply = (id, result) => server.send({ jsonrpc: '2.0', id, result });
	const init = JSON.parse((await server.recv()).text);
	reply(init.id, { protocolVersion: init.params.protocolVersions[0], snapshots: [], serverSeq: 0 });
	const item = {
		resource: 'ahp-session:/old', provider: 'copilotcli', title: 'Earlier',
		workingDirectories: [pathToFileURL(process.cwd()).href], modifiedAt: '2026-12-10T08:00:00Z',
	};
	const first = JSON.parse((await server.recv()).text);
	assert.equal(first.method, 'listSessions');
	reply(first.id, { items: [item, { ...item, provider: 'codex' }, { ...item, workingDirectories: ['file:///elsewhere'] }], nextCursor: 'next' });
	const next = JSON.parse((await server.recv()).text);
	assert.equal(next.params.cursor, 'next');
	reply(next.id, { items: [{ ...item, resource: 'ahp-session:/new', title: 'Later', modifiedAt: '2026-12-11T08:00:00Z' }] });
	assert.deepEqual((await history).items.map(entry => entry.sessionId), ['ahp-session:/new', 'ahp-session:/old']);
});

test('Copilot reopens a historical session without creating or deleting it', async () => {
	const { InMemoryTransport } = await import('@microsoft/agent-host-protocol/client');
	const [transport, server] = InMemoryTransport.pair();
	const channel = 'ahp-session:/existing';
	const chat = 'ahp-chat:/existing';
	const host = new CopilotHost(() => {}, assert.fail);
	const running = host.start(transport, process.cwd(), channel);
	const reply = (id, result) => server.send({ jsonrpc: '2.0', id, result });
	const init = JSON.parse((await server.recv()).text);
	reply(init.id, { protocolVersion: init.params.protocolVersions[0], snapshots: [], serverSeq: 0 });
	for (const [resource, state] of [
		[channel, { provider: 'copilotcli', defaultChat: chat, workingDirectories: [pathToFileURL(process.cwd()).href] }],
		[chat, { resource: chat, turns: [{ id: 'first' }, { id: 'last' }] }],
	]) {
		const frame = JSON.parse((await server.recv()).text);
		assert.equal(frame.method, 'subscribe');
		assert.equal(frame.params.channel, resource);
		reply(frame.id, { snapshot: { resource, state, fromSeq: 0 } });
	}
	await setImmediate();
	assert.equal(host.state.turns.length, 2);
	await Promise.all([running, host.dispose()]);
	assert.equal(await server.recv(), null);
});

test('Copilot completes input requests and clears state on unexpected disconnect', async () => {
	const { InMemoryTransport } = await import('@microsoft/agent-host-protocol/client');
	const [transport, server] = InMemoryTransport.pair();
	const channel = 'ahp-session:/ask';
	const chat = 'ahp-chat:/ask';
	const host = new CopilotHost(() => {}, assert.fail);
	const running = host.start(transport, process.cwd(), channel);
	const reply = (id, result) => server.send({ jsonrpc: '2.0', id, result });
	const init = JSON.parse((await server.recv()).text);
	reply(init.id, { protocolVersion: init.params.protocolVersions[0], snapshots: [], serverSeq: 0 });
	for (const [resource, state] of [
		[channel, { provider: 'copilotcli', defaultChat: chat, workingDirectories: [pathToFileURL(process.cwd()).href] }],
		[chat, { resource: chat, turns: [], status: 0, title: 'Ask', modifiedAt: new Date().toISOString() }],
	]) {
		const frame = JSON.parse((await server.recv()).text);
		reply(frame.id, { snapshot: { resource, state, fromSeq: 0 } });
	}
	await setImmediate();
	assert.equal(host.connected, true);
	let serverSeq = 0;
	const emit = (action, extra) => server.send({ jsonrpc: '2.0', method: 'action', params: { channel: chat, action, serverSeq: ++serverSeq, ...extra } });
	emit({
		type: 'chat/turnStarted',
		turnId: 't1',
		startedAt: new Date().toISOString(),
		message: { text: 'Fix service', origin: { kind: 'user' } },
	});
	emit({
		type: 'chat/inputRequested',
		request: {
			id: 'req-1',
			message: 'Choose recovery strategy',
			questions: [{
				id: 'recovery',
				kind: 'single-select',
				title: 'Recovery',
				message: 'Select one option',
				options: [{ id: 'opt-a', label: 'Use license file' }, { id: 'opt-b', label: 'Wait' }],
			}],
		},
	});
	await setImmediate();
	const scope = { turnId: 't1', partIndex: 0 };
	const openReq = host.openInputRequest('req-1', scope);
	assert.equal(openReq?.id, 'req-1');
	const rejected = host.completeInput('req-1', 'decline', undefined, scope);
	assert.equal(host.completeInput('req-1', 'decline', undefined, scope), rejected);
	const first = JSON.parse((await server.recv()).text);
	emit(first.params.action, {
		rejectionReason: 'Please try again',
		origin: { clientId: init.params.clientId, clientSeq: first.params.clientSeq },
	});
	await assert.rejects(rejected, /try again/);
	assert.equal(host.openInputRequest('req-1', scope)?.id, 'req-1');
	const accepted = host.completeInput('req-1', 'accept', {
		recovery: { state: 'submitted', value: { kind: 'selected', value: 'opt-a' } },
	}, scope);
	const completed = JSON.parse((await server.recv()).text);
	assert.equal(completed.method, 'dispatchAction');
	assert.equal(completed.params.action.type, 'chat/inputCompleted');
	assert.equal(completed.params.action.requestId, 'req-1');
	assert.equal(completed.params.action.response, 'accept');
	assert.deepEqual(completed.params.action.answers, {
		recovery: { state: 'submitted', value: { kind: 'selected', value: 'opt-a' } },
	});
	emit(completed.params.action);
	await accepted;
	await setImmediate();
	assert.equal(host.openInputRequest('req-1'), undefined);

	// Reusing an ID in the same turn creates a distinct response part.
	emit({ type: 'chat/inputRequested', request: openReq });
	await setImmediate();
	assert.equal(host.openInputRequest('req-1', scope), undefined);
	const newScope = { turnId: 't1', partIndex: 1 };
	assert.equal(host.openInputRequest('req-1', newScope)?.id, 'req-1');
	assert.throws(() => host.completeInput('req-1', 'decline', undefined, scope), /no longer waiting/);
	assert.equal(host.openInputRequest('req-1', { turnId: 'different', partIndex: 1 }), undefined);
	const outstanding = host.completeInput('req-1', 'cancel', undefined, newScope);
	assert.equal(JSON.parse((await server.recv()).text).params.action.response, 'cancel');

	// Unexpected server disconnect clears state and rejects sends instead of hanging silently.
	const waiting = assert.rejects(outstanding, /disconnected/);
	server.close();
	await waiting;
	await assert.rejects(running, /disconnected/i);
	assert.equal(host.connected, false);
	assert.equal(host.state, undefined);
	assert.throws(() => host.send('After disconnect', 't2'), /not ready|disconnected/i);
});

test('Copilot history reads archived bit, deletes via disposeSession, and handles native archive ack/rejection', async () => {
	const { InMemoryTransport } = await import('@microsoft/agent-host-protocol/client');
	const cwdUri = pathToFileURL(process.cwd()).href;

	// 1. copilotAllHistory exposes archived flag from SessionStatus.IsArchived (64)
	{
		const [transport, server] = InMemoryTransport.pair();
		const listing = copilotAllHistory(transport);
		const init = JSON.parse((await server.recv()).text);
		server.send({ jsonrpc: '2.0', id: init.id, result: { protocolVersion: init.params.protocolVersions[0], snapshots: [], serverSeq: 0 } });
		const listReq = JSON.parse((await server.recv()).text);
		assert.equal(listReq.method, 'listSessions');
		server.send({
			jsonrpc: '2.0',
			id: listReq.id,
			result: {
				items: [
					{ resource: 'copilotcli:/1', provider: 'copilotcli', title: 'Live chat', status: 1, workingDirectories: [cwdUri], modifiedAt: '2026-01-02T00:00:00Z' },
					{ resource: 'copilotcli:/2', provider: 'copilotcli', title: 'Archived chat', status: 65, workingDirectories: [cwdUri], modifiedAt: '2026-01-01T00:00:00Z' },
				],
			},
		});
		const result = await listing;
		assert.deepEqual(
			result.items.map(item => [item.sessionId, Boolean(item.archived)]),
			[['copilotcli:/1', false], ['copilotcli:/2', true]],
		);
	}

	// 2. copilotDeleteSession invokes disposeSession
	{
		const [transport, server] = InMemoryTransport.pair();
		const deleting = copilotDeleteSession(transport, 'copilotcli:/2');
		const init = JSON.parse((await server.recv()).text);
		server.send({ jsonrpc: '2.0', id: init.id, result: { protocolVersion: init.params.protocolVersions[0], snapshots: [], serverSeq: 0 } });
		const disposeReq = JSON.parse((await server.recv()).text);
		assert.equal(disposeReq.method, 'disposeSession');
		assert.equal(disposeReq.params.channel, 'copilotcli:/2');
		server.send({ jsonrpc: '2.0', id: disposeReq.id, result: {} });
		await deleting;
	}

	// 3. copilotSetSessionArchived returns true on ack and false on rejection
	for (const rejected of [false, true]) {
		const [transport, server] = InMemoryTransport.pair();
		const archiving = copilotSetSessionArchived(transport, 'copilotcli:/1', true);
		const init = JSON.parse((await server.recv()).text);
		server.send({ jsonrpc: '2.0', id: init.id, result: { protocolVersion: init.params.protocolVersions[0], snapshots: [], serverSeq: 0 } });
		const sub = JSON.parse((await server.recv()).text);
		assert.equal(sub.method, 'subscribe');
		assert.equal(sub.params.channel, 'copilotcli:/1');
		server.send({ jsonrpc: '2.0', id: sub.id, result: { snapshot: { resource: 'copilotcli:/1', fromSeq: 0, state: { provider: 'copilotcli' } } } });
		const dispatch = JSON.parse((await server.recv()).text);
		assert.equal(dispatch.method, 'dispatchAction');
		assert.deepEqual(dispatch.params.action, { type: 'session/isArchivedChanged', isArchived: true });
		server.send({
			jsonrpc: '2.0',
			method: 'action',
			params: {
				channel: 'copilotcli:/1',
				action: dispatch.params.action,
				serverSeq: 1,
				origin: { clientId: init.params.clientId, clientSeq: dispatch.params.clientSeq },
				...(rejected ? { rejectionReason: 'Unsupported' } : {}),
			},
		});
		assert.equal(await archiving, !rejected);
	}
});
