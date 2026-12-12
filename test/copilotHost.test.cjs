const assert = require('node:assert/strict');
const test = require('node:test');
const { pathToFileURL } = require('node:url');
const { setImmediate } = require('node:timers/promises');
const { CopilotHost } = require('../out/copilotHost');

test('Copilot binds the worktree, streams responses, confirms a tool, cancels and releases the session', async () => {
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
	reply(init.id, { protocolVersion: init.params.protocolVersions[0], snapshots: [], serverSeq: 0 });
	const create = await receive('createSession');
	const { channel, workingDirectories } = create.params;
	assert.equal(create.params.provider, 'copilotcli');
	assert.deepEqual(workingDirectories, [pathToFileURL(process.cwd()).href]);
	assert.equal(create.params.config.isolation, 'folder');
	reply(create.id, null);
	const chat = 'ahp-chat:/test';
	for (const [resource, state] of [
		[channel, { defaultChat: chat, workingDirectories }],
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
	host.send('Check changes', turnId);
	const start = await receive('dispatchAction');
	assert.equal(start.params.channel, chat);
	assert.equal(start.params.action.message.text, 'Check changes');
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
	const disposing = host.dispose();
	const close = await receive('disposeSession');
	assert.equal(close.params.channel, channel);
	reply(close.id, null);
	await Promise.all([running, disposing]);
});
