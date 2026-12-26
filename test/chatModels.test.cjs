const assert = require('node:assert/strict');
const Module = require('node:module');
const test = require('node:test');

const vscode = {
	Uri: { joinPath: () => ({ toString: () => 'asset' }) },
	ViewColumn: { Active: 1 },
	CancellationTokenSource: class { token = {}; },
	env: { clipboard: { writeText: async () => {} } },
	window: {
		showQuickPick: async () => undefined,
		showInformationMessage: async () => undefined,
		showErrorMessage: async () => undefined,
		createWebviewPanel: () => ({
			onDidDispose() {}, onDidChangeViewState() {},
			webview: { asWebviewUri: uri => uri, onDidReceiveMessage() {}, async postMessage() {} },
		}),
	},
};
const load = Module._load;
let CodexGui, AgyGui, ChatDrafts, newChatIdentity;
try {
	Module._load = function (name, ...args) {
		return name === 'vscode' ? vscode : load.call(this, name, ...args);
	};
	({ CodexGui } = require('../out/codexGui'));
	({ AgyGui } = require('../out/agyGui'));
	({ ChatDrafts, newChatIdentity } = require('../out/chatDrafts'));
} finally {
	Module._load = load;
}

function store() {
	const values = new Map();
	return { get: (key, fallback) => values.get(key) ?? fallback, update: async (key, value) => values.set(key, value) };
}

test('new Codex chats inherit the last model and historical chats keep their own model', async () => {
	const state = store();
	const log = { error: assert.fail };
	const drafts = new ChatDrafts(store(), log);
	const gui = () => new CodexGui({}, 'test', log, () => {}, () => undefined, state, drafts, {});
	const saved = { model: 'new-model', effort: 'high' };
	await gui().rememberModel(saved);
	assert.deepEqual(gui().create('/tree-b', 'b', 'codex').selectedModel, saved);
	const historical = newChatIdentity('/tree-a', 'old-thread');
	const original = { model: 'original-model', effort: 'low' };
	drafts.saveModel('codex', historical, original);
	assert.deepEqual(gui().create('/tree-a', 'a', 'codex', 'old-thread').selectedModel, original);
	assert.equal(gui().create('/tree-a', 'a', 'codex', 'other-thread').selectedModel, undefined);
});

test('a new Antigravity chat applies its own saved model and effort before use', async () => {
	const state = store();
	const log = { error: assert.fail };
	const drafts = new ChatDrafts(store(), log);
	const gui = () => new AgyGui({}, 'test', log, () => {}, state, drafts, {});
	await state.update('codexGui.defaultModel', { model: 'codex-only' });
	await gui().rememberModel({ model: 'gemini-b', effort: 'high' });
	const reopened = gui();
	reopened.create('/tree-b', 'b', 'agy');
	const [session] = reopened.sessions;
	const calls = [];
	const values = { model: 'gemini-a', thought_level: 'low' };
	const config = () => Object.entries(values).map(([id, currentValue]) => ({
		category: id, id, currentValue, type: 'select',
		options: (id === 'model' ? ['gemini-a', 'gemini-b'] : ['low', 'high']).map(value => ({ value, name: value })),
	}));
	session.rpc = { request: async (method, params) => {
		calls.push(method);
		if (method === 'session/new') {
			return { sessionId: 'new-session', configOptions: config() };
		}
		assert.equal(method, 'session/set_config_option');
		values[params.configId] = params.value;
		return { configOptions: config() };
	} };
	await session.attach();
	assert.deepEqual(calls, ['session/new', 'session/set_config_option', 'session/set_config_option']);
	assert.deepEqual(values, { model: 'gemini-b', thought_level: 'high' });
});

test('Antigravity Home default overrides saved full access and a stale requested mode blocks startup', async () => {
	const state = store();
	await state.update('agyGui.defaultPermission', { action: 'full' });
	const log = { error: assert.fail };
	const drafts = new ChatDrafts(store(), log);
	const gui = new AgyGui({}, 'test', log, () => {}, state, drafts, {});
	const panel = () => ({
		onDidDispose() {}, onDidChangeViewState() {}, onMessage() {}, updateSession() {}, stateChanged() {},
		webview: { async postMessage() {} },
	});
	const fallback = gui.attachSurface(panel(), '/tree', 'main', 'agy', { initialPermission: 'default' });
	assert.equal(fallback.fullAccess, false);
	assert.equal(gui.defaultPermissionPreference(), 'full');
	assert.equal(gui.homePermissionPicker('/tree').selected, 'full');
	assert.throws(() => gui.attachSurface(panel(), '/tree', 'main', 'agy', { initialPermission: 'unknown' }), /Invalid Antigravity permission/);
	const session = gui.attachSurface(panel(), '/tree', 'main', 'agy', { initialPermission: 'mode:unavailable' });
	const calls = [];
	session.rpc = {
		request: async method => {
			calls.push(method);
			return { sessionId: 'new-session', modes: { currentModeId: 'ask', availableModes: [{ id: 'ask', name: 'Ask' }] } };
		},
		close() {},
	};
	await assert.rejects(session.attach(), /no longer offers the selected permission mode/);
	assert.deepEqual(calls, ['session/new']);
	assert.equal(drafts.panelPermission('agy', session.chat), undefined);
});

for (const firstEvent of ['tool', 'permission']) {
	test('Antigravity acknowledges a prompt when the first event is ' + firstEvent, async () => {
		const log = { error: assert.fail };
		const gui = new AgyGui({}, 'test', log, () => {}, store(), new ChatDrafts(store(), log), {});
		gui.create('/tree', 'main', 'agy', 'session');
		const [session] = gui.sessions;
		let finish;
		const rpc = { request: () => new Promise(resolve => { finish = resolve; }) };
		session.rpc = rpc;
		session.attached = true;
		session.verifyDirectory = async () => {};
		session.draftText = 'Review the code';
		const pending = session.prompt({ id: 'request-1', text: 'Review the code', input: { files: [], images: [] } }, true);
		await new Promise(resolve => setImmediate(resolve));
		assert.equal(session.sent, undefined);
		const update = value => session.event(rpc, { method: 'session/update', params: { sessionId: 'session', update: value } });
		if (firstEvent === 'tool') {
			update({ sessionUpdate: 'tool_call', toolCallId: 'inspect', title: 'Inspect files' });
		} else {
			session.event(rpc, { id: 1, method: 'session/request_permission', params: {
				sessionId: 'session', toolCall: { title: 'Inspect files' }, options: [{ optionId: 'allow', name: 'Allow' }],
			} });
			assert.equal(session.approvals.size, 1);
			session.approvals.clear();
		}
		assert.equal(session.sent, 'request-1');
		assert.equal(session.draftText, '');
		update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Review the code' } });
		assert.deepEqual([...session.rows.values()].filter(row => row.label === 'You').map(row => row.text), ['Review the code']);
		assert.equal([...session.rows.values()][0].label, 'You');
		const [active] = session.activity.drain(false);
		assert.equal(active.status, 'inProgress');
		assert.equal(typeof active.startedAt, 'number');
		assert.ok([...session.rows.values()].every(row => row.turnId === active.id));
		finish({ stopReason: 'end_turn' });
		await pending;
		const [completed] = session.activity.drain(false);
		assert.equal(completed.id, active.id);
		assert.equal(completed.status, 'completed');
		assert.ok(completed.durationMs >= 0);
	});
}

test('Codex keeps the native turn duration, message phases, and tool order in live updates and history', () => {
	const log = { error: assert.fail };
	const gui = new CodexGui({}, 'test', log, () => {}, () => undefined, store(), new ChatDrafts(store(), log), {});
	const session = gui.create('/tree', 'main', 'codex');
	const turn = { id: 'turn-a', status: 'inProgress', startedAt: 1760000000 };
	session.event({ method: 'turn/started', params: { turn } });
	const items = [
		{ id: 'commentary', type: 'agentMessage', phase: 'commentary', text: 'Checking the callback' },
		{ id: 'search', type: 'commandExecution', command: 'rg callback', commandActions: [{ type: 'search' }], status: 'completed' },
		{ id: 'final', type: 'agentMessage', phase: 'final_answer', text: 'Updated the callback' },
	];
	for (const item of items) {
		session.event({ method: 'item/completed', params: { turnId: turn.id, item } });
	}
	const completed = { ...turn, status: 'completed', durationMs: 76125, items };
	session.event({ method: 'turn/completed', params: { turn: completed } });
	const liveRows = session.transcript.all();
	assert.deepEqual(liveRows.map(row => [row.turnId, row.phase ?? row.activityKind]), [
		[turn.id, 'commentary'], [turn.id, 'search'], [turn.id, 'final_answer'],
	]);
	const [timing] = session.transcript.activity.drain(false);
	assert.deepEqual(timing, { id: turn.id, status: 'completed', startedAt: 1760000000000, durationMs: 76125 });
	session.transcript.clear();
	assert.deepEqual(session.transcript.prepend([completed]), liveRows);
	assert.deepEqual(session.transcript.activity.drain(true), [timing]);
});

test('opening an Antigravity editor starts one background session that the first send can reuse', async () => {
	const log = { error: assert.fail };
	const gui = new AgyGui({}, 'test', log, () => {}, store(), new ChatDrafts(store(), log), {});
	gui.create('/tree', 'main', 'agy');
	const [session] = gui.sessions;
	let finish;
	const calls = [];
	session.rpc = { request: method => {
		calls.push(method);
		return new Promise(resolve => { finish = resolve; });
	} };
	session.receive({ type: 'ready' });
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(session.prewarming, true);
	assert.equal(session.busy, false);
	assert.deepEqual(calls, ['session/new']);
	const firstSend = session.attach();
	finish({ sessionId: 'prepared' });
	await firstSend;
	assert.equal(session.sessionId, 'prepared');
	assert.deepEqual(calls, ['session/new']);
});

test('Codex publishes modelPicker state and handles inline selectModel and selectEffort messages', async () => {
	const state = store();
	const log = { error: assert.fail };
	const drafts = new ChatDrafts(store(), log);
	const posted = [];
	const originalCreate = vscode.window.createWebviewPanel;
	vscode.window.createWebviewPanel = () => ({
		onDidDispose() {}, onDidChangeViewState() {},
		webview: {
			asWebviewUri: uri => uri,
			onDidReceiveMessage() {},
			async postMessage(message) { posted.push(message); },
		},
	});
	try {
		const gui = new CodexGui({}, 'test', log, () => {}, () => undefined, state, drafts, {});
		const session = gui.create('/tree-a', 'feat/ui', 'codex');
		session.modelCatalog = [
			{
				value: 'gpt-5.4', label: 'GPT-5.4', description: 'Frontier coding model', defaultEffort: 'medium', isDefault: true,
				efforts: [
					{ value: 'low', label: 'Low' },
					{ value: 'medium', label: 'Medium', default: true },
					{ value: 'high', label: 'High' },
				],
			},
			{
				value: 'gpt-5.4-mini', label: 'GPT-5.4 Mini', description: 'Fast coding model', defaultEffort: 'low',
				efforts: [
					{ value: 'low', label: 'Low', default: true },
					{ value: 'medium', label: 'Medium' },
				],
			},
		];
		session.ready = true;
		session.publish(true);
		const initial = posted.at(-1).state.modelPicker;
		assert.equal(initial.model.value, 'gpt-5.4');
		assert.equal(initial.effort.value, 'medium');
		assert.deepEqual(initial.efforts.map(item => item.value), ['low', 'medium', 'high']);

		session.receive({ type: 'selectEffort', effort: 'high' });
		assert.deepEqual(session.selectedModel, { model: 'gpt-5.4', effort: 'high' });
		assert.deepEqual(state.get('codexGui.defaultModel'), { model: 'gpt-5.4', effort: 'high' });

		// Switching to a model without 'high' falls back to its defaultEffort ('low').
		session.receive({ type: 'selectModel', model: 'gpt-5.4-mini' });
		assert.deepEqual(session.selectedModel, { model: 'gpt-5.4-mini', effort: 'low' });
		session.publish(false);
		const updated = posted.at(-1).state.modelPicker;
		assert.equal(updated.model.value, 'gpt-5.4-mini');
		assert.equal(updated.effort.value, 'low');
		assert.deepEqual(updated.efforts.map(item => item.value), ['low', 'medium']);
	} finally {
		vscode.window.createWebviewPanel = originalCreate;
	}
});

test('Antigravity handles inline selectModel and selectEffort messages and refreshes efforts', async () => {
	const state = store();
	const log = { error: assert.fail };
	const drafts = new ChatDrafts(store(), log);
	const posted = [];
	const originalCreate = vscode.window.createWebviewPanel;
	vscode.window.createWebviewPanel = () => ({
		onDidDispose() {}, onDidChangeViewState() {},
		webview: {
			asWebviewUri: uri => uri,
			onDidReceiveMessage() {},
			async postMessage(message) { posted.push(message); },
		},
	});
	try {
		const gui = new AgyGui({}, 'test', log, () => {}, state, drafts, {});
		gui.create('/tree-b', 'feat/ui', 'agy');
		const [session] = gui.sessions;
		const values = { model: 'gemini-pro', thought_level: 'medium' };
		const effortsByModel = {
			'gemini-pro': ['low', 'medium', 'high'],
			'gemini-flash': ['minimal', 'low'],
		};
		const config = () => [
			{
				category: 'model', id: 'model', currentValue: values.model, type: 'select',
				options: [
					{ value: 'gemini-pro', name: 'Gemini Pro' },
					{ value: 'gemini-flash', name: 'Gemini Flash' },
				],
			},
			{
				category: 'thought_level', id: 'thought_level', currentValue: values.thought_level, type: 'select',
				options: effortsByModel[values.model].map(value => ({ value, name: value.toUpperCase() })),
			},
		];
		session.rpc = {
			request: async (method, params) => {
				if (method === 'session/new') {
					return { sessionId: 'sess-1', configOptions: config() };
				}
				assert.equal(method, 'session/set_config_option');
				values[params.configId] = params.value;
				if (params.configId === 'model' && !effortsByModel[values.model].includes(values.thought_level)) {
					values.thought_level = effortsByModel[values.model][0];
				}
				return { configOptions: config() };
			},
		};
		await session.attach();
		session.ready = true;
		session.receive({ type: 'selectEffort', effort: 'high' });
		await new Promise(resolve => setTimeout(resolve, 60));
		assert.deepEqual(values, { model: 'gemini-pro', thought_level: 'high' });

		session.receive({ type: 'selectModel', model: 'gemini-flash' });
		await new Promise(resolve => setTimeout(resolve, 60));
		assert.deepEqual(values, { model: 'gemini-flash', thought_level: 'minimal' });
		const picker = posted.at(-1).state.modelPicker;
		assert.equal(picker.model.value, 'gemini-flash');
		assert.equal(picker.effort.value, 'minimal');
		assert.deepEqual(picker.efforts.map(item => item.value), ['minimal', 'low']);
	} finally {
		vscode.window.createWebviewPanel = originalCreate;
	}
});

test('Codex allows changing model, effort, and permissions during an active turn for the next turn', async () => {
	const state = store();
	const log = { error: assert.fail };
	const drafts = new ChatDrafts(store(), log);
	const posted = [];
	const originalCreate = vscode.window.createWebviewPanel;
	const originalQuickPick = vscode.window.showQuickPick;
	vscode.window.createWebviewPanel = () => ({
		onDidDispose() {}, onDidChangeViewState() {},
		webview: {
			asWebviewUri: uri => uri,
			onDidReceiveMessage() {},
			async postMessage(message) { posted.push(message); },
		},
	});
	vscode.window.showQuickPick = async () => assert.fail('Permissions should not open a native picker');
	try {
		const gui = new CodexGui({}, 'test', log, () => {}, () => undefined, state, drafts, {});
		const session = gui.create('/tree-a', 'feat/mid-turn', 'codex');
		const rpcCalls = [];
		session.server = {
			rpc: {
				request: async (method, params) => {
					rpcCalls.push({ method, params });
					if (method === 'turn/start') {
						return { turn: { id: 'turn-2', status: 'inProgress' } };
					}
					return {};
				},
			},
			threads: new Map(),
		};
		session.threadId = 'thread-1';
		session.turn = 'turn-1';
		session.verifyDirectory = async () => {};
		session.modelCatalog = [
			{
				value: 'gpt-5.4', label: 'GPT-5.4', defaultEffort: 'medium', isDefault: true,
				efforts: [{ value: 'low', label: 'Low' }, { value: 'medium', label: 'Medium', default: true }, { value: 'high', label: 'High' }],
			},
			{
				value: 'gpt-5.4-mini', label: 'GPT-5.4 Mini', defaultEffort: 'low',
				efforts: [{ value: 'low', label: 'Low', default: true }, { value: 'high', label: 'High' }],
			},
		];
		session.ready = true;

		// Queue next message and change model, effort, and permission while turn-1 is running.
		session.receive({ type: 'send', text: 'Next message', submission: 'sub-2', images: [] });
		session.receive({ type: 'selectModel', model: 'gpt-5.4-mini' });
		session.receive({ type: 'selectEffort', effort: 'high' });
		session.receive({ type: 'selectPermission', permission: 'full', confirmed: true });
		await new Promise(resolve => setTimeout(resolve, 60));

		assert.deepEqual(session.selectedModel, { model: 'gpt-5.4-mini', effort: 'high' });
		assert.equal(session.permissionMode, 'full');
		assert.ok(posted.some(message => message.type === 'permissionsDone'));
		assert.equal(rpcCalls.length, 0);

		// Completing turn-1 drains the queued message with the updated model, effort, and permission.
		session.event({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
		await new Promise(resolve => setTimeout(resolve, 60));

		assert.equal(rpcCalls.length, 1);
		assert.equal(rpcCalls[0].method, 'turn/start');
		assert.equal(rpcCalls[0].params.model, 'gpt-5.4-mini');
		assert.equal(rpcCalls[0].params.effort, 'high');
		assert.equal(rpcCalls[0].params.approvalPolicy, 'never');
		assert.deepEqual(rpcCalls[0].params.sandboxPolicy, { type: 'dangerFullAccess' });
	} finally {
		vscode.window.createWebviewPanel = originalCreate;
		vscode.window.showQuickPick = originalQuickPick;
	}
});

test('Antigravity stages model, effort, and permission changes during a turn and applies them before the next prompt', async () => {
	const state = store();
	const log = { error: assert.fail };
	const drafts = new ChatDrafts(store(), log);
	const posted = [];
	const originalCreate = vscode.window.createWebviewPanel;
	const originalQuickPick = vscode.window.showQuickPick;
	vscode.window.createWebviewPanel = () => ({
		onDidDispose() {}, onDidChangeViewState() {},
		webview: {
			asWebviewUri: uri => uri,
			onDidReceiveMessage() {},
			async postMessage(message) { posted.push(message); },
		},
	});
	vscode.window.showQuickPick = async () => assert.fail('Antigravity permissions must stay in the webview');
	try {
		const gui = new AgyGui({}, 'test', log, () => {}, state, drafts, {});
		gui.create('/tree-b', 'feat/mid-turn', 'agy');
		const [session] = gui.sessions;
		session.verifyDirectory = async () => {};
		const values = { mode: 'ask', model: 'gemini-pro', thought_level: 'medium' };
		const config = () => [
			{
				category: 'mode', id: 'mode', currentValue: values.mode, type: 'select',
				options: [{ value: 'ask', name: 'Ask' }, { value: 'auto', name: 'Auto' }],
			},
			{
				category: 'model', id: 'model', currentValue: values.model, type: 'select',
				options: [{ value: 'gemini-pro', name: 'Gemini Pro' }, { value: 'gemini-flash', name: 'Gemini Flash' }],
			},
			{
				category: 'thought_level', id: 'thought_level', currentValue: values.thought_level, type: 'select',
				options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }],
			},
		];
		const calls = [];
		let finishFirstPrompt;
		session.rpc = {
			request: async (method, params) => {
				calls.push({ method, params });
				if (method === 'session/new') {
					return { sessionId: 'sess-1', configOptions: config() };
				}
				if (method === 'session/set_config_option') {
					values[params.configId] = params.value;
					return { configOptions: config() };
				}
				if (method === 'session/prompt') {
					if (!finishFirstPrompt) {
						return await new Promise(resolve => { finishFirstPrompt = resolve; });
					}
					return { stopReason: 'end_turn' };
				}
				return {};
			},
		};
		await session.attach();
		session.ready = true;
		calls.length = 0;

		// Start first prompt.
		session.receive({ type: 'send', text: 'First turn', submission: 'sub-1', images: [] });
		await new Promise(resolve => setTimeout(resolve, 40));
		assert.equal(calls.length, 1);
		assert.equal(calls[0].method, 'session/prompt');

		// Queue second prompt and change model, effort, and permission while first prompt is in flight.
		session.receive({ type: 'send', text: 'Second turn', submission: 'sub-2', images: [] });
		session.receive({ type: 'selectModel', model: 'gemini-flash' });
		session.receive({ type: 'selectEffort', effort: 'high' });
		session.receive({ type: 'permissions' });
		session.receive({ type: 'selectPermission', permission: 'mode:unknown' });
		session.receive({ type: 'selectPermission', permission: 'full' });
		session.receive({ type: 'selectPermission', permission: 'mode:auto' });
		await new Promise(resolve => setTimeout(resolve, 60));

		// No config RPC sent mid-turn, but UI state reflects pending selections and permissionsDone fired.
		assert.equal(calls.length, 1);
		assert.ok(posted.some(message => message.type === 'permissionsDone'));
		const midTurnState = posted.filter(message => message.type === 'update').at(-1).state;
		assert.equal(midTurnState.modelPicker.model.value, 'gemini-flash');
		assert.equal(midTurnState.modelPicker.effort.value, 'high');
		assert.equal(midTurnState.permission, 'Auto');
		assert.equal(midTurnState.permissionPicker.selected, 'mode:auto');
		assert.equal(midTurnState.permissionPicker.options.find(item => item.value === 'full').requiresConfirmation, true);
		assert.ok(gui.homeModelPicker('/tree-b').models.some(item => item.value === 'gemini-flash'));
		assert.equal(gui.homeModelPicker('/unobserved').models.length, 0);

		// Finish first prompt; pending settings must apply before the second prompt starts.
		finishFirstPrompt({ stopReason: 'end_turn' });
		await new Promise(resolve => setTimeout(resolve, 80));

		assert.deepEqual(values, { mode: 'auto', model: 'gemini-flash', thought_level: 'high' });
		assert.deepEqual(calls.map(call => call.method), [
			'session/prompt',
			'session/set_config_option',
			'session/set_config_option',
			'session/set_config_option',
			'session/prompt',
		]);
		assert.equal(calls[1].params.configId, 'mode');
		assert.equal(calls[2].params.configId, 'model');
		assert.equal(calls[3].params.configId, 'thought_level');
		assert.equal(calls[4].params.prompt[0].text, 'Second turn');
	} finally {
		vscode.window.createWebviewPanel = originalCreate;
		vscode.window.showQuickPick = originalQuickPick;
	}
});

test('Antigravity streams incremental deltas after the initial row is published', async () => {
	const log = { error: assert.fail };
	const posted = [];
	const originalCreate = vscode.window.createWebviewPanel;
	vscode.window.createWebviewPanel = () => ({
		visible: true,
		onDidDispose() {}, onDidChangeViewState() {},
		webview: {
			asWebviewUri: uri => uri,
			onDidReceiveMessage() {},
			async postMessage(message) { posted.push(message); },
		},
	});
	try {
		const gui = new AgyGui({}, 'test', log, () => {}, store(), new ChatDrafts(store(), log), {});
		gui.create('/tree', 'main', 'agy', 'sess-delta');
		const [session] = gui.sessions;
		const rpc = { request: async () => ({}), reply() {} };
		session.rpc = rpc;
		session.attached = true;
		session.ready = true;
		session.reset = false;

		session.event(rpc, {
			method: 'session/update',
			params: { sessionId: 'sess-delta', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello ' } } },
		});
		session.publish(false);
		const first = posted.at(-1);
		assert.equal(first.rows.length, 1);
		assert.equal(first.rows[0].text, 'Hello ');
		assert.equal(first.deltas, undefined);

		session.event(rpc, {
			method: 'session/update',
			params: { sessionId: 'sess-delta', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'world!' } } },
		});
		session.publish(false);
		const second = posted.at(-1);
		assert.equal(second.rows.length, 0);
		assert.deepEqual(second.deltas, [{ id: first.rows[0].id, text: 'world!' }]);
		assert.equal(session.rows.get(first.rows[0].id).text, 'Hello world!');
	} finally {
		vscode.window.createWebviewPanel = originalCreate;
	}
});

test('Codex and Antigravity retain webview context when hidden and flush deferred updates on reveal', () => {
	const log = { error: assert.fail };
	const createdOptions = [];
	const posted = [];
	let viewStateHandler;
	const panel = {
		visible: true,
		active: true,
		onDidDispose() {},
		onDidChangeViewState(handler) { viewStateHandler = handler; },
		webview: {
			asWebviewUri: uri => uri,
			onDidReceiveMessage() {},
			async postMessage(message) { posted.push(message); },
		},
	};
	const originalCreate = vscode.window.createWebviewPanel;
	vscode.window.createWebviewPanel = (_type, _title, _column, options) => {
		createdOptions.push(options);
		return panel;
	};
	try {
		const codex = new CodexGui({}, 'test', log, () => {}, () => undefined, store(), new ChatDrafts(store(), log), {});
		const session = codex.create('/tree', 'main', 'codex');
		assert.equal(createdOptions.at(-1).retainContextWhenHidden, true);

		session.ready = true;
		panel.visible = false;
		viewStateHandler();
		session.receive({ type: 'selectModel', model: 'gpt-5.4' });
		assert.equal(posted.length, 0);

		panel.visible = true;
		viewStateHandler();
		assert.equal(posted.length, 1);
		assert.equal(posted[0].type, 'update');

		const agy = new AgyGui({}, 'test', log, () => {}, store(), new ChatDrafts(store(), log), {});
		agy.create('/tree', 'main', 'agy');
		assert.equal(createdOptions.at(-1).retainContextWhenHidden, true);
	} finally {
		vscode.window.createWebviewPanel = originalCreate;
	}
});

test('restored Codex and Antigravity sessions do not publish idle state before attach starts and reject send while busy', async () => {
	const log = { error: assert.fail };
	const originalCreate = vscode.window.createWebviewPanel;
	try {
		// 1. Codex restored session: ready while hidden, then revealed, and send rejected while busy
		const codexPosted = [];
		let codexViewState;
		const codexPanel = {
			visible: false,
			active: false,
			onDidDispose() {},
			onDidChangeViewState(handler) { codexViewState = handler; },
			webview: {
				asWebviewUri: uri => uri,
				onDidReceiveMessage() {},
				async postMessage(message) { codexPosted.push(message); },
			},
		};
		vscode.window.createWebviewPanel = () => codexPanel;
		const codex = new CodexGui({}, 'test', log, () => {}, () => undefined, store(), new ChatDrafts(store(), log), {});
		const codexSession = codex.create('/tree', 'main', 'codex', 'thread-restore');
		let resolveCodexAttach;
		codexSession.attach = () => new Promise(resolve => { resolveCodexAttach = resolve; });
		codexSession.loadHistory = async () => {};

		codexSession.receive({ type: 'ready' });
		// Hidden panel must not leak an un-busy reset frame while attach() is running.
		assert.equal(codexPosted.length, 0);

		codexPanel.visible = true;
		codexViewState();
		assert.equal(codexPosted.length, 1);
		assert.equal(codexPosted[0].reset, true);
		assert.equal(codexPosted[0].state.busy, true);

		// A send arriving while attach() is still in progress must be explicitly rejected rather than silently dropped.
		codexSession.receive({ type: 'send', text: 'hello while loading', submission: 'sub-codex-1', steer: false, images: [] });
		const codexRejected = codexPosted.find(msg => msg.type === 'sendRejected' && msg.submission === 'sub-codex-1');
		assert.ok(codexRejected, 'Codex should reject send when an operation is already running');

		resolveCodexAttach({});
		await codexSession.operation;

		// 2. Antigravity restored session: ready while visible must publish busy:true immediately and reject send while busy
		const agyPosted = [];
		const agyPanel = {
			visible: true,
			active: true,
			onDidDispose() {},
			onDidChangeViewState() {},
			webview: {
				asWebviewUri: uri => uri,
				onDidReceiveMessage() {},
				async postMessage(message) { agyPosted.push(message); },
			},
		};
		vscode.window.createWebviewPanel = () => agyPanel;
		const agy = new AgyGui({}, 'test', log, () => {}, store(), new ChatDrafts(store(), log), {});
		agy.create('/tree', 'main', 'agy', 'sess-restore');
		const [agySession] = agy.sessions;
		let resolveAgyAttach;
		agySession.attach = () => new Promise(resolve => { resolveAgyAttach = resolve; });

		agySession.receive({ type: 'ready' });
		assert.equal(agyPosted.length, 1);
		assert.equal(agyPosted[0].reset, true);
		assert.equal(agyPosted[0].state.busy, true);

		agySession.receive({ type: 'send', text: 'hello while loading', submission: 'sub-agy-1', steer: false, images: [] });
		const agyRejected = agyPosted.find(msg => msg.type === 'sendRejected' && msg.submission === 'sub-agy-1');
		assert.ok(agyRejected, 'Antigravity should reject send when busy');

		resolveAgyAttach({});
		await new Promise(resolve => setImmediate(resolve));
	} finally {
		vscode.window.createWebviewPanel = originalCreate;
	}
});

test('chatActions stays available while Codex and Antigravity turns are running and copies session ID', async () => {
	const log = { error: assert.fail };
	const originalQuickPick = vscode.window.showQuickPick;
	const originalInfo = vscode.window.showInformationMessage;
	const originalWriteText = vscode.env.clipboard.writeText;
	const picks = [];
	const copied = [];
	const notices = [];
	vscode.window.showQuickPick = async items => {
		picks.push(items);
		return 'Copy session ID';
	};
	vscode.window.showInformationMessage = async text => { notices.push(text); };
	vscode.env.clipboard.writeText = async text => { copied.push(text); };
	try {
		const agy = new AgyGui({}, 'test', log, () => {}, store(), new ChatDrafts(store(), log), {});
		agy.create('/tree', 'main', 'agy', 'agy-live-session');
		const [agySession] = agy.sessions;
		agySession.busy = true;
		agySession.prompting = true;
		agySession.receive({ type: 'chatActions' });
		await new Promise(resolve => setImmediate(resolve));
		assert.equal(picks.length, 1);
		assert.ok(picks[0].includes('Copy session ID'));
		assert.equal(picks[0].includes('Compact context'), false);
		assert.equal(copied[0], 'agy-live-session');
		assert.equal(notices[0], 'Copied session ID: agy-live-session');

		const codex = new CodexGui({}, 'test', log, () => {}, () => undefined, store(), new ChatDrafts(store(), log), {});
		const codexSession = codex.create('/tree', 'main', 'codex', 'codex-live-thread');
		codexSession.turn = 'turn-running-1';
		codexSession.receive({ type: 'chatActions' });
		await new Promise(resolve => setImmediate(resolve));
		assert.equal(picks.length, 2);
		assert.ok(picks[1].includes('Copy session ID'));
		assert.equal(picks[1].includes('Compact context'), false);
		assert.equal(picks[1].includes('Fork chat'), false);
		assert.equal(copied[1], 'codex-live-thread');
		assert.equal(notices[1], 'Copied session ID: codex-live-thread');
	} finally {
		vscode.window.showQuickPick = originalQuickPick;
		vscode.window.showInformationMessage = originalInfo;
		vscode.env.clipboard.writeText = originalWriteText;
	}
});

test('Antigravity reset publish omits in-flight draftPrompt text and images from composer hydration', () => {
	const log = { error: assert.fail };
	const posted = [];
	const originalCreate = vscode.window.createWebviewPanel;
	vscode.window.createWebviewPanel = () => ({
		visible: true,
		active: true,
		onDidDispose() {},
		onDidChangeViewState() {},
		webview: {
			asWebviewUri: uri => uri,
			onDidReceiveMessage() {},
			async postMessage(message) { posted.push(message); },
		},
	});
	try {
		const agy = new AgyGui({}, 'test', log, () => {}, store(), new ChatDrafts(store(), log), {});
		agy.create('/tree', 'main', 'agy', 'agy-inflight');
		const [session] = agy.sessions;
		const img = { id: 'img-1', name: 'shot.png', mimeType: 'image/png', data: 'AQID' };
		session.draftText = '已发出的消息';
		session.draftImages = [img];
		session.draftPrompt = { id: 'sub-1', text: '已发出的消息', input: { files: [], images: [img] } };
		session.ready = true;
		session.reset = true;
		session.flushNow();
		assert.equal(posted.length, 1);
		assert.equal(posted[0].draft, '');
		assert.deepEqual(posted[0].draftImages, []);
	} finally {
		vscode.window.createWebviewPanel = originalCreate;
	}
});
