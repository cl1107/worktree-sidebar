const assert = require('node:assert/strict');
const Module = require('node:module');
const test = require('node:test');

function createEmitter() {
	const listeners = new Set();
	return {
		event(listener) {
			listeners.add(listener);
			return { dispose: () => listeners.delete(listener) };
		},
		fire(value) {
			for (const listener of [...listeners]) listener(value);
		},
		dispose() {
			listeners.clear();
		},
	};
}

function createFakeWebview() {
	const receive = createEmitter();
	const posted = [];
	return {
		options: {},
		html: '',
		posted,
		onDidReceiveMessage: receive.event,
		postMessage: async message => { posted.push(message); return true; },
		emit: message => receive.fire(message),
	};
}

function createFakePanel(type, title) {
	const disposeEmitter = createEmitter();
	const viewStateEmitter = createEmitter();
	const panel = {
		type,
		title,
		visible: true,
		active: true,
		viewColumn: 1,
		disposed: false,
		webview: createFakeWebview(),
		onDidDispose: disposeEmitter.event,
		onDidChangeViewState: viewStateEmitter.event,
		reveal() { this.visible = true; this.active = true; },
		dispose() {
			if (this.disposed) return;
			this.disposed = true;
			disposeEmitter.fire();
		},
	};
	return panel;
}

function createFakeView() {
	const disposeEmitter = createEmitter();
	const visibilityEmitter = createEmitter();
	return {
		title: 'Agent',
		visible: true,
		disposed: false,
		webview: createFakeWebview(),
		onDidDispose: disposeEmitter.event,
		onDidChangeVisibility: visibilityEmitter.event,
		show() { this.visible = true; },
		dispose() {
			if (this.disposed) return;
			this.disposed = true;
			disposeEmitter.fire();
		},
	};
}

const contextKeys = new Map();
const createdPanels = [];
let guiLocation = 'editor';

const vscode = {
	EventEmitter: class {
		constructor() { return createEmitter(); }
	},
	ViewColumn: { Active: 1 },
	commands: {
		executeCommand: async (command, key, value) => {
			if (command === 'setContext') {
				contextKeys.set(key, value);
			}
		},
	},
	workspace: {
		getConfiguration: () => ({
			get: key => (key === 'guiLocation' ? guiLocation : undefined),
		}),
	},
	window: {
		activeTextEditor: undefined,
		registerWebviewViewProvider: () => ({ dispose() {} }),
		onDidChangeActiveTextEditor: () => ({ dispose() {} }),
		createWebviewPanel: (type, title) => {
			const panel = createFakePanel(type, title);
			createdPanels.push(panel);
			return panel;
		},
		showErrorMessage: async () => undefined,
		showInformationMessage: async () => undefined,
		showQuickPick: async () => undefined,
	},
};

const load = Module._load;
let AgentDock;
let AgentPanel;
let readDockedSessionState;
try {
	Module._load = function (name, ...args) {
		return name === 'vscode' ? vscode : load.call(this, name, ...args);
	};
	({ AgentDock, AgentPanel, readDockedSessionState } = require('../out/agentPanel'));
} finally {
	Module._load = load;
}

function createContext() {
	const store = new Map();
	return {
		subscriptions: [],
		workspaceState: {
			get: key => store.get(key),
			update: async (key, value) => {
				if (value === undefined) store.delete(key);
				else store.set(key, value);
			},
		},
	};
}

test('readDockedSessionState validates codex, agy, freehand, and copilot payloads', () => {
	const key1 = '11111111-1111-4111-8111-111111111111';
	const key2 = '22222222-2222-4222-8222-222222222222';
	assert.deepEqual(
		readDockedSessionState({ agent: 'codex', chat: { key: key1, cwd: '/repo', nativeId: 't1' } }),
		{ agent: 'codex', chat: { key: key1, cwd: '/repo', nativeId: 't1' } },
	);
	assert.deepEqual(
		readDockedSessionState({ agent: 'copilot', chat: { key: key2, cwd: '/repo' } }),
		{ agent: 'copilot', chat: { key: key2, cwd: '/repo', nativeId: undefined } },
	);
	assert.deepEqual(
		readDockedSessionState({ agent: 'freehand', state: { cwd: '/repo', hash: '#chat-1' } }),
		{ agent: 'freehand', state: { cwd: '/repo', hash: '#chat-1' } },
	);
	assert.equal(readDockedSessionState({ agent: 'unknown', chat: { key: key1, cwd: '/repo' } }), undefined);
	assert.equal(readDockedSessionState({ agent: 'freehand', state: { cwd: '' } }), undefined);
});

test('AgentDock persists docked session across reload and clears on user close or undock', async () => {
	guiLocation = 'editor';
	const context = createContext();
	const dock = new AgentDock(context);
	const view1 = createFakeView();
	dock.resolveWebviewView(view1);

	const chatKey = '33333333-3333-4333-8333-333333333333';
	const chat = { key: chatKey, cwd: '/repo/a', nativeId: undefined };
	const panel = new AgentPanel('/repo/a', 'worktreeSidebar.codexGui', 'Codex · feat-a #1', { enableScripts: true }, undefined, dock);
	panel.serialize = () => ({ agent: 'codex', chat: { ...chat } });

	await dock.show(panel);
	assert.equal(panel.inSidebar, true);
	assert.equal(contextKeys.get('worktreeSidebar.hasDockedAgent'), true);
	assert.deepEqual(context.workspaceState.get('worktreeSidebar.dockedSession'), {
		agent: 'codex',
		chat: { key: chatKey, cwd: '/repo/a', nativeId: undefined },
	});

	chat.nativeId = 'thread-123';
	panel.stateChanged();
	assert.deepEqual(context.workspaceState.get('worktreeSidebar.dockedSession'), {
		agent: 'codex',
		chat: { key: chatKey, cwd: '/repo/a', nativeId: 'thread-123' },
	});

	// Simulate window reload: view disposes and panel is disposed without userInitiated
	view1.dispose();
	panel.dispose(false);
	assert.deepEqual(context.workspaceState.get('worktreeSidebar.dockedSession'), {
		agent: 'codex',
		chat: { key: chatKey, cwd: '/repo/a', nativeId: 'thread-123' },
	});

	// New AgentDock instance on reload restores directly into the new WebviewView
	const restoredCalls = [];
	const dock2 = new AgentDock(context);
	dock2.setLauncher({
		async restore(view, state) {
			restoredCalls.push(state);
			const restoredPanel = new AgentPanel(state.chat.cwd, 'worktreeSidebar.codexGui', 'Codex · feat-a #1', { enableScripts: true }, view, dock2);
			restoredPanel.serialize = () => state;
			return true;
		},
		worktrees: () => [{ cwd: '/repo/a', label: 'feat-a', selected: true }],
		agents: () => [{ id: 'codex', label: 'Codex' }],
		historyAgents: () => [{ id: 'codex', label: 'Codex' }],
		openNew: async () => {},
		listHistory: async () => ({ items: [] }),
		resumeHistory: async () => {},
	});
	const view2 = createFakeView();
	dock2.resolveWebviewView(view2);
	await new Promise(resolve => setImmediate(resolve));

	assert.equal(restoredCalls.length, 1);
	assert.equal(restoredCalls[0].chat.nativeId, 'thread-123');
	assert.equal(dock2.current?.inSidebar, true);
	assert.equal(contextKeys.get('worktreeSidebar.hasDockedAgent'), true);

	// User explicitly closes docked session -> clears persistence & shows launcher
	dock2.closeCurrent();
	assert.equal(dock2.current, undefined);
	assert.equal(context.workspaceState.get('worktreeSidebar.dockedSession'), undefined);
	assert.equal(contextKeys.get('worktreeSidebar.hasDockedAgent'), false);
	assert.ok(view2.webview.html.includes('New Session'));
});

test('AgentDock launcher only resumes a listed session once, ignoring stale results', async () => {
	const context = createContext();
	const dock = new AgentDock(context);
	const events = [];
	dock.setLauncher({
		restore: async () => false,
		worktrees: () => [{ cwd: '/repo/a', label: 'feat-a', selected: true }],
		agents: () => [{ id: 'codex', label: 'Codex' }, { id: 'copilot', label: 'Copilot CLI' }],
		historyAgents: () => [{ id: 'codex', label: 'Codex' }],
		openNew: async (agent, cwd) => { events.push(['new', agent, cwd]); },
		listHistory: async (agent, cwd, search) => {
			events.push(['list', agent, cwd, search]);
			return { items: [{ sessionId: search, label: 'Example' }] };
		},
		resumeHistory: async (agent, cwd, id) => {
			events.push(['resume', agent, cwd, id]);
			await Promise.resolve();
			dock.detachLauncher();
		},
	});
	const view = createFakeView();
	dock.resolveWebviewView(view);
	await new Promise(resolve => setImmediate(resolve));

	view.webview.emit({ type: 'ready' });
	assert.ok(view.webview.posted.some(msg => msg.type === 'launcherState' && msg.worktrees.length === 1));

	view.webview.emit({ type: 'newSession', agent: 'copilot', cwd: '/repo/a' });
	const query = { type: 'listHistory', agent: 'codex', cwd: '/repo/a', request: 1, search: 'first' };
	view.webview.emit(query);
	view.webview.emit({ ...query, request: 2, search: 'second' });
	await new Promise(resolve => setImmediate(resolve));
	const pages = view.webview.posted.filter(msg => msg.type === 'historyPage');
	assert.deepEqual(pages.map(page => page.request), [2]);
	const selection = { type: 'resumeHistory', request: 2, sessionId: 'second' };
	view.webview.emit({ ...selection, sessionId: 'first' });
	view.webview.emit(selection);
	view.webview.emit(selection);
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(events, [
		['new', 'copilot', '/repo/a'],
		['list', 'codex', '/repo/a', 'first'],
		['list', 'codex', '/repo/a', 'second'],
		['resume', 'codex', '/repo/a', 'second'],
	]);
});

test('history timestamps use local calendar fields with seconds and a 24-hour clock', () => {
	const { historyTime } = require('../out/sessionHistory');
	assert.equal(historyTime(new Date(2026, 0, 2, 17, 4, 5).getTime()), '2026-01-02 17:04:05');
	assert.equal(historyTime(new Date(2026, 9, 10, 0, 0, 0).getTime()), '2026-10-10 00:00:00');
});
