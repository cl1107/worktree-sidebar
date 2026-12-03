const assert = require('node:assert/strict');
const Module = require('node:module');
const test = require('node:test');

const vscode = {
	Uri: { joinPath: () => ({ toString: () => 'asset' }) },
	ViewColumn: { Active: 1 },
	CancellationTokenSource: class { token = {}; },
	window: {
		createWebviewPanel: () => ({
			onDidDispose() {}, onDidChangeViewState() {},
			webview: { asWebviewUri: uri => uri, onDidReceiveMessage() {}, async postMessage() {} },
		}),
	},
};

const load = Module._load;
let NotificationSoundPlayer, notificationSoundCommand, readNotificationSoundSettings, shouldPlayNotificationSound;
let CodexGui, AgyGui, ChatDrafts;
try {
	Module._load = function (name, ...args) {
		return name === 'vscode' ? vscode : load.call(this, name, ...args);
	};
	({
		NotificationSoundPlayer,
		notificationSoundCommand,
		readNotificationSoundSettings,
		shouldPlayNotificationSound,
	} = require('../out/notificationSound'));
	({ CodexGui } = require('../out/codexGui'));
	({ AgyGui } = require('../out/agyGui'));
	({ ChatDrafts } = require('../out/chatDrafts'));
} finally {
	Module._load = load;
}

function store() {
	const values = new Map();
	return { get: (key, fallback) => values.get(key) ?? fallback, update: async (key, value) => values.set(key, value) };
}

test('notification sound settings and per-event toggles control playback', () => {
	const allOn = readNotificationSoundSettings({
		get: (_key, fallback) => fallback,
	});
	assert.deepEqual(allOn, { enabled: true, approval: true, question: true, completed: true });
	assert.equal(shouldPlayNotificationSound('approval', allOn), true);
	assert.equal(shouldPlayNotificationSound('question', allOn), true);
	assert.equal(shouldPlayNotificationSound('completed', allOn), true);

	assert.equal(shouldPlayNotificationSound('approval', { ...allOn, enabled: false }), false);
	assert.equal(shouldPlayNotificationSound('approval', { ...allOn, approval: false }), false);
	assert.equal(shouldPlayNotificationSound('question', { ...allOn, question: false }), false);
	assert.equal(shouldPlayNotificationSound('completed', { ...allOn, completed: false }), false);

	assert.deepEqual(readNotificationSoundSettings(undefined), {
		enabled: false, approval: false, question: false, completed: false,
	});
});

test('notification sound resolves platform commands and enforces cooldown', () => {
	assert.deepEqual(notificationSoundCommand('approval', 'darwin'), {
		command: 'afplay',
		args: ['/System/Library/Sounds/Ping.aiff'],
	});
	assert.deepEqual(notificationSoundCommand('question', 'darwin'), {
		command: 'afplay',
		args: ['/System/Library/Sounds/Pop.aiff'],
	});
	assert.deepEqual(notificationSoundCommand('completed', 'darwin'), {
		command: 'afplay',
		args: ['/System/Library/Sounds/Glass.aiff'],
	});
	assert.equal(notificationSoundCommand('completed', 'win32')?.command, 'powershell');
	assert.equal(notificationSoundCommand('completed', 'linux')?.command, 'paplay');

	let clock = 1000;
	const spawned = [];
	const player = new NotificationSoundPlayer({
		platform: 'darwin',
		now: () => clock,
		cooldownMs: 250,
		getSettings: () => ({ enabled: true, approval: true, question: true, completed: true }),
		spawnProcess: (command, args) => {
			spawned.push({ command, args });
			return { on() {}, unref() {} };
		},
	});

	assert.equal(player.play('approval'), true);
	assert.equal(player.play('approval'), false);
	assert.equal(player.play('question'), true);
	clock += 300;
	assert.equal(player.play('approval'), true);
	assert.equal(spawned.length, 3);
	assert.equal(spawned[0].args[0], '/System/Library/Sounds/Ping.aiff');
	assert.equal(spawned[1].args[0], '/System/Library/Sounds/Pop.aiff');
	assert.equal(spawned[2].args[0], '/System/Library/Sounds/Ping.aiff');
});

test('Codex notifies on approval, user question, and non-interrupted completion', () => {
	const log = { error: assert.fail };
	const events = [];
	const gui = new CodexGui({}, 'test', log, () => {}, () => undefined, store(), new ChatDrafts(store(), log), {}, event => events.push(event));
	const session = gui.create('/tree', 'main', 'codex', 'thread-1');

	session.event({
		id: 1,
		method: 'item/commandExecution/requestApproval',
		params: { command: 'npm test', availableDecisions: ['accept', 'decline'] },
	});
	session.event({
		id: 2,
		method: 'item/tool/requestUserInput',
		params: { questions: [{ id: 'q1', question: 'Continue?' }] },
	});
	session.event({
		method: 'turn/started',
		params: { turn: { id: 'turn-1' } },
	});
	session.event({
		method: 'turn/completed',
		params: { turn: { id: 'turn-1', status: 'completed' } },
	});
	session.event({
		method: 'turn/started',
		params: { turn: { id: 'turn-2' } },
	});
	session.event({
		method: 'turn/completed',
		params: { turn: { id: 'turn-2', status: 'interrupted' } },
	});

	assert.deepEqual(events, ['approval', 'question', 'completed']);
});

test('Antigravity notifies on permission, question, and non-cancelled prompt completion', async () => {
	const log = { error: assert.fail };
	const events = [];
	const gui = new AgyGui({}, 'test', log, () => {}, store(), new ChatDrafts(store(), log), {}, event => events.push(event));
	gui.create('/tree', 'main', 'agy', 'session-1');
	const [session] = gui.sessions;

	let stopReason = 'end_turn';
	const rpc = {
		request: async () => ({ stopReason }),
		reply() {},
	};
	session.rpc = rpc;
	session.attached = true;
	session.verifyDirectory = async () => {};

	session.event(rpc, {
		id: 1,
		method: 'session/request_permission',
		params: {
			sessionId: 'session-1',
			toolCall: { title: 'Run command', kind: 'execute' },
			options: [{ optionId: 'allow', name: 'Allow' }],
		},
	});
	session.event(rpc, {
		id: 2,
		method: 'session/request_permission',
		params: {
			sessionId: 'session-1',
			toolCall: { title: 'Clarify scope', kind: 'question' },
			options: [{ optionId: 'yes', name: 'Yes' }],
		},
	});
	await session.prompt({ id: 'p1', text: 'Do work', input: { files: [], images: [] } }, true);

	stopReason = 'cancelled';
	await session.prompt({ id: 'p2', text: 'Cancelled work', input: { files: [], images: [] } }, true);

	assert.deepEqual(events, ['approval', 'question', 'completed']);
});
