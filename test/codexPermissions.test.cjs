const assert = require('node:assert/strict');
const Module = require('node:module');
const test = require('node:test');

const posted = [];
const vscode = {
	Uri: { joinPath: () => ({ toString: () => 'asset' }) },
	ViewColumn: { Active: 1 },
	CancellationTokenSource: class { token = {}; },
	window: {
		showQuickPick: () => assert.fail('Permissions opened a native picker'),
		createWebviewPanel: () => ({
			onDidDispose() {}, onDidChangeViewState() {},
			webview: { asWebviewUri: uri => uri, onDidReceiveMessage() {}, async postMessage(msg) { posted.push(msg); } },
		}),
	},
};
const load = Module._load;
let CodexGui, ChatDrafts;
try {
	Module._load = function (name, ...args) { return name === 'vscode' ? vscode : load.call(this, name, ...args); };
	({ CodexGui } = require('../out/codexGui'));
	({ ChatDrafts } = require('../out/chatDrafts'));
} finally {
	Module._load = load;
}

function store() {
	const values = new Map();
	return { get: key => values.get(key), update: async (key, value) => values.set(key, value) };
}

test('Codex permission selection uses webview state and requires an explicit full-access confirmation', async () => {
	const state = store();
	const log = { error: assert.fail };
	const drafts = new ChatDrafts(store(), log);
	const gui = new CodexGui({}, 'test', log, () => {}, () => undefined, state, drafts, {});
	await gui.rememberPermission('full');
	const panel = {
		ready: true, visible: true, updateSession() {}, onDidDispose() {}, onDidChangeViewState() {}, onMessage() {},
		webview: { async postMessage(msg) { posted.push(msg); } },
	};
	const session = gui.attachSurface(panel, '/repo', 'main', 'codex', { initialPermission: 'manual' });
	session.ready = true;
	assert.equal(session.permissionMode, 'manual');
	assert.equal(gui.defaultPermissionPreference(), 'full');
	assert.throws(() => gui.attachSurface(panel, '/repo', 'main', 'codex', { initialPermission: 'unknown' }), /unavailable/);
	session.receive({ type: 'permissions' });
	const picker = posted.findLast(msg => msg.type === 'update').state.permissionPicker;
	assert.equal(picker.selected, 'manual');
	assert.equal(picker.options.find(item => item.value === 'full').requiresConfirmation, true);
	session.receive({ type: 'selectPermission', permission: 'full' });
	assert.equal(session.permissionMode, 'manual');
	session.receive({ type: 'selectPermission', permission: 'full', confirmed: true });
	await session.operation;
	assert.equal(session.permissionMode, 'full');
	assert.equal(posted.at(-1).state.permissionPicker.selected, 'full');
	assert.ok(posted.some(msg => msg.type === 'permissionsDone'));
});
