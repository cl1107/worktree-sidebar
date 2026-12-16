const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const { test } = require('node:test');
const { CopilotHomeCatalog } = require('../out/homeModelCatalog');

test('Copilot home discovers models and configuration without creating or acting in a session', async () => {
	const { InMemoryTransport } = await import('@microsoft/agent-host-protocol/client');
	const [transport, server] = InMemoryTransport.pair();
	let connected = 0;
	const catalog = new CopilotHomeCatalog(async () => { connected++; return transport; });
	const controller = new AbortController();
	const cwd = process.cwd();
	const result = catalog.get(cwd, controller.signal);
	const picker = catalog.picker(cwd, controller.signal, { model: 'vision', effort: 'high' });
	const receive = async () => JSON.parse((await server.recv()).text);
	const reply = (id, result) => server.send({ jsonrpc: '2.0', id, result });
	const init = await receive();
	assert.equal(init.method, 'initialize');
	assert.deepEqual(init.params.initialSubscriptions, ['ahp-root://']);
	reply(init.id, { protocolVersion: init.params.protocolVersions[0], snapshots: [
		{ resource: 'ahp-root://', state: { agents: [
			{ provider: 'copilotcli', models: [
				{ id: 'vision', name: 'Vision', configSchema: { properties: {
					thinkingLevel: { type: 'string', enum: ['low', 'high'], enumLabels: ['Low', 'High'] },
				} } },
				{ id: 'blocked', name: 'Blocked', policyState: 'disabled' },
			] },
			{ provider: 'other', models: [{ id: 'unrelated', name: 'Unrelated' }] },
		] }, fromSeq: 0 },
	], serverSeq: 0 });
	const resolve = await receive();
	assert.equal(resolve.method, 'resolveSessionConfig');
	assert.equal(resolve.params.provider, 'copilotcli');
	assert.equal(resolve.params.workingDirectory, pathToFileURL(cwd).href);
	const config = { schema: { properties: { autoApprove: { enum: ['default', 'assisted'] } } }, values: { autoApprove: 'default' } };
	reply(resolve.id, config);
	assert.deepEqual((await result).config, config);
	assert.deepEqual((await picker).models.map(option => option.value), ['vision']);
	assert.equal((await picker).effort.value, 'high');
	assert.equal(await server.recv(), null, 'client must close without creating, changing, or prompting a session');
	controller.abort();
	assert.equal((await catalog.picker(cwd, new AbortController().signal)).models.length, 1);
	assert.equal(connected, 1);
});
