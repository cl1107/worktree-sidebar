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
	});
	const view2 = createFakeView();
	dock2.resolveWebviewView(view2);
	await new Promise(resolve => setImmediate(resolve));

	assert.equal(restoredCalls.length, 1);
	assert.equal(restoredCalls[0].chat.nativeId, 'thread-123');
	assert.equal(dock2.current?.inSidebar, true);
	assert.equal(contextKeys.get('worktreeSidebar.hasDockedAgent'), true);

	// User explicitly closes docked session -> clears persistence & shows SessionHome
	dock2.closeCurrent();
	assert.equal(dock2.current, undefined);
	assert.equal(context.workspaceState.get('worktreeSidebar.dockedSession'), undefined);
	assert.equal(contextKeys.get('worktreeSidebar.hasDockedAgent'), false);
	assert.ok(view2.webview.html.includes('data-mode="home"'));
});

test('AgentDock home keeps recent sessions collapsed until expanded, skips refresh on refocus, and ignores stale results', async () => {
	const context = createContext();
	const dock = new AgentDock(context);
	const events = [];
	const resolvers = new Map();
	dock.setLauncher({
		restore: async () => false,
		worktrees: () => [
			{ cwd: '/repo/a', label: 'feat-a', selected: true },
			{ cwd: '/repo/b', label: 'feat-b', selected: false },
		],
		agents: () => [
			{ id: 'codex', label: 'Codex' },
			{ id: 'agy', label: 'Antigravity' },
			{ id: 'copilot', label: 'Copilot' },
		],
		activeRecent: () => [],
		recentSessions: async (cwd) => {
			events.push(['recent', cwd]);
			return new Promise(resolve => {
				resolvers.set(cwd, resolve);
			});
		},
		startTask: async (cwd, agent, text) => {
			events.push(['startTask', cwd, agent, text]);
		},
		openRecent: async (item) => {
			events.push(['openRecent', item.cwd, item.agent, item.nativeId]);
			await Promise.resolve();
			dock.detachLauncher();
		},
	});
	const view = createFakeView();
	dock.resolveWebviewView(view);
	await new Promise(resolve => setImmediate(resolve));

	// Ready and window-focus refreshLauncher must NOT query recent sessions while collapsed
	view.webview.emit({ type: 'ready' });
	dock.refreshLauncher();
	assert.ok(view.webview.posted.some(msg => msg.type === 'homeState' && msg.worktrees.length === 2 && msg.recentExpanded === false));
	assert.deepEqual(events, []);

	// Expanding recent sessions triggers the first query for /repo/a
	view.webview.emit({ type: 'toggleRecent', expanded: true });
	assert.deepEqual(events, [['recent', '/repo/a']]);

	// Switch to /repo/b before /repo/a finishes -> stale /repo/a result must be ignored
	view.webview.emit({ type: 'selectWorktree', cwd: '/repo/b' });
	resolvers.get('/repo/a')?.({
		items: [{ id: 'stale', cwd: '/repo/a', worktreeLabel: 'feat-a', agent: 'codex', nativeId: 'old', title: 'Stale', state: 'history', working: false, waitingApproval: false, unread: false }],
		errors: {},
	});
	resolvers.get('/repo/b')?.({
		items: [{ id: 'fresh', cwd: '/repo/b', worktreeLabel: 'feat-b', agent: 'codex', nativeId: 'new', title: 'Fresh', state: 'history', working: false, waitingApproval: false, unread: false }],
		errors: {},
	});
	await new Promise(resolve => setImmediate(resolve));
	const lastHome = [...view.webview.posted].reverse().find(msg => msg.type === 'homeState');
	assert.equal(lastHome.recentExpanded, true);
	assert.deepEqual(lastHome.recent.map(item => item.nativeId), ['new']);

	// Subsequent refreshLauncher (e.g. switching back to VS Code) must NOT re-query recent sessions
	dock.refreshLauncher();
	assert.deepEqual(events, [
		['recent', '/repo/a'],
		['recent', '/repo/b'],
	]);

	// Explicit refreshRecent re-queries when expanded
	view.webview.emit({ type: 'refreshRecent' });
	resolvers.get('/repo/b')?.({
		items: [{ id: 'fresh', cwd: '/repo/b', worktreeLabel: 'feat-b', agent: 'codex', nativeId: 'new', title: 'Fresh', state: 'history', working: false, waitingApproval: false, unread: false }],
		errors: {},
	});
	await new Promise(resolve => setImmediate(resolve));

	view.webview.emit({ type: 'selectAgent', agent: 'copilot' });
	view.webview.emit({ type: 'startTask', cwd: '/repo/b', agent: 'copilot', text: 'Check tests' });
	// Double click on openRecent should only invoke openRecent once
	const openMsg = { type: 'openRecent', id: 'fresh', state: 'history', agent: 'codex', cwd: '/repo/b', nativeId: 'new' };
	view.webview.emit(openMsg);
	view.webview.emit(openMsg);
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(events, [
		['recent', '/repo/a'],
		['recent', '/repo/b'],
		['recent', '/repo/b'],
		['startTask', '/repo/b', 'copilot', 'Check tests'],
		['openRecent', '/repo/b', 'codex', 'new'],
	]);
});

test('history timestamps use local calendar fields with seconds and a 24-hour clock', () => {
	const { historyTime } = require('../out/sessionHistory');
	assert.equal(historyTime(new Date(2026, 0, 2, 17, 4, 5).getTime()), '2026-01-02 17:04:05');
	assert.equal(historyTime(new Date(2026, 9, 10, 0, 0, 0).getTime()), '2026-10-10 00:00:00');
});


test('restored editor restores webview options and switching to Copilot clears the prior icon', () => {
	const editor = createFakePanel('unified', 'Restored');
	editor.iconPath = 'codex';
	const options = { enableScripts: true, localResourceRoots: ['media'] };
	const panel = new AgentPanel('/repo', 'unified', 'Codex', options, editor);
	assert.deepEqual(editor.webview.options, options);
	panel.iconPath = 'codex';
	panel.setPresentation('Copilot', undefined);
	assert.equal(editor.iconPath, undefined);
	assert.equal(panel.sessionIcon, undefined);
});

test('home refreshes are not launch acknowledgements, failed launches return a retryable error', async () => {
	const dock = new AgentDock(createContext());
	let rejectLaunch;
	dock.setLauncher({
		restore: async () => false,
		worktrees: () => [{ cwd: '/repo', label: 'master' }],
		agents: () => [{ id: 'codex', label: 'Codex' }],
		startTask: () => new Promise((_, reject) => { rejectLaunch = reject; }),
	});
	const view = createFakeView();
	dock.resolveWebviewView(view);
	await new Promise(resolve => setImmediate(resolve));
	view.webview.emit({ type: 'ready' });
	view.webview.emit({ type: 'startTask', cwd: '/repo', agent: 'codex', text: 'Review today’s changes' });
	dock.refreshLauncher();
	assert.equal(view.webview.posted.at(-1).taskResult, undefined);
	rejectLaunch(new Error('Worktree unavailable'));
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(view.webview.posted.at(-1).taskResult, 'rejected');
	assert.equal(view.webview.posted.at(-1).error, 'Worktree unavailable');
	dock.refreshLauncher();
	assert.equal(view.webview.posted.at(-1).taskResult, undefined);
});

test('sidebar task launch validates image metadata and forwards image-only once', async () => {
	const dock = new AgentDock(createContext());
	const calls = [];
	let finish;
	dock.setLauncher({
		restore: async () => false,
		worktrees: () => [{ cwd: '/repo', label: 'master' }],
		agents: () => [{ id: 'codex', label: 'Codex' }],
		startTask: (...args) => {
			calls.push(args);
			return new Promise(resolve => { finish = resolve; });
		},
	});
	const view = createFakeView();
	dock.resolveWebviewView(view);
	await new Promise(resolve => setImmediate(resolve));
	view.webview.emit({ type: 'ready' });
	const image = {
		id: 'paste-1', name: 'screenshot.png', mimeType: 'image/png',
		data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jLC0AAAAASUVORK5CYII=',
	};
	const launch = { type: 'startTask', cwd: '/repo', agent: 'codex', text: '', model: 'model', effort: 'high' };
	view.webview.emit({ ...launch, images: [{ ...image, name: undefined }] });
	assert.equal(view.webview.posted.at(-1).taskResult, 'rejected');
	assert.match(view.webview.posted.at(-1).error, /metadata/);
	assert.equal(calls.length, 0);
	view.webview.emit(launch);
	assert.equal(view.webview.posted.at(-1).taskResult, 'rejected');
	assert.match(view.webview.posted.at(-1).error, /message or attach/);
	view.webview.emit({ ...launch, images: [image] });
	view.webview.emit({ ...launch, images: [image] });
	assert.deepEqual(calls, [['/repo', 'codex', '', undefined, undefined, [image], undefined]]);
	finish();
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(view.webview.posted.at(-1).taskResult, 'started');
});

test('late model selection cannot overwrite the new agent’s saved home model', async () => {
	const dock = new AgentDock(createContext());
	const picker = model => ({
		model: { label: model, value: model }, loading: false, busy: false,
		models: [{ value: 'codex-new', label: 'Codex New' }], efforts: [],
	});
	let resolveSelection;
	dock.setLauncher({
		restore: async () => false,
		worktrees: () => [{ cwd: '/repo', label: 'master' }],
		agents: () => [{ id: 'codex', label: 'Codex' }, { id: 'copilot', label: 'Copilot' }],
		modelPicker: async (agent, cwd, signal, selection) => selection
			? new Promise(resolve => { resolveSelection = resolve; })
			: picker(agent + '-saved'),
	});
	const view = createFakeView();
	dock.resolveWebviewView(view);
	await new Promise(resolve => setImmediate(resolve));
	view.webview.emit({ type: 'ready' });
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(view.webview.posted.at(-1).modelPicker.model.value, 'codex-saved');
	view.webview.emit({ type: 'selectModel', model: 'codex-new' });
	assert.equal(view.webview.posted.at(-1).modelPicker.busy, true);
	view.webview.emit({ type: 'selectAgent', agent: 'copilot' });
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(view.webview.posted.at(-1).modelPicker.model.value, 'copilot-saved');
	resolveSelection(picker('codex-new'));
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(view.webview.posted.at(-1).modelPicker.model.value, 'copilot-saved');
});


test('home stages confirmed permissions and model only for their matching new session', async () => {
	const dock = new AgentDock(createContext());
	const calls = [];
	const modelRequests = [];
	dock.setLauncher({
		restore: async () => false,
		worktrees: () => [{ cwd: '/repo', label: 'main' }, { cwd: '/other', label: 'other' }],
		agents: () => [{ id: 'codex', label: 'Codex' }, { id: 'copilot', label: 'Copilot' }],
		modelPicker: async (_agent, cwd, _signal, selected) => {
			modelRequests.push(cwd);
			return {
				loading: false, model: { value: selected?.model ?? 'base', label: 'Model' },
				models: [{ value: 'base', label: 'Base' }, { value: 'vision', label: 'Vision' }],
				effort: { value: selected?.effort ?? 'low', label: 'Effort' },
				efforts: [{ value: 'low', label: 'Low' }, { value: 'high', label: 'High' }],
			};
		},
		permissionPicker: async () => ({ selected: 'default', options: [
			{ value: 'default', label: 'Default' },
			{ value: 'full', label: 'Full', requiresConfirmation: true },
		] }),
		startTask: async (...args) => { calls.push(args); },
	});
	const view = createFakeView();
	const settle = () => new Promise(resolve => setImmediate(resolve));
	dock.resolveWebviewView(view);
	await settle();
	view.webview.emit({ type: 'ready' });
	await settle();
	view.webview.emit({ type: 'selectWorktree', cwd: '/not-an-open-worktree' });
	await settle();
	assert.deepEqual(modelRequests, ['/repo']);
	view.webview.emit({ type: 'selectPermission', permission: 'full' });
	assert.equal(view.webview.posted.at(-1).permissionPicker.selected, 'default');
	view.webview.emit({ type: 'selectPermission', permission: 'not-offered', confirmed: true });
	assert.equal(view.webview.posted.at(-1).permissionPicker.selected, 'default');
	view.webview.emit({ type: 'selectPermission', permission: 'full', confirmed: true });
	assert.equal(view.webview.posted.at(-1).permissionPicker.selected, 'full');
	view.webview.emit({ type: 'selectModel', model: 'vision' });
	await settle();
	view.webview.emit({ type: 'selectEffort', effort: 'high' });
	await settle();
	const request = { type: 'startTask', cwd: '/repo', agent: 'codex', text: 'test', permission: 'untrusted', model: 'untrusted' };
	view.webview.emit({ ...request, cwd: '/other' });
	await settle();
	assert.equal(view.webview.posted.at(-1).taskResult, 'rejected');
	view.webview.emit({ ...request, agent: 'copilot' });
	await settle();
	assert.equal(view.webview.posted.at(-1).taskResult, 'rejected');
	view.webview.emit(request);
	await settle();
	assert.equal(view.webview.posted.at(-1).taskResult, 'rejected');
	view.webview.emit({ ...request, permission: 'full', model: 'vision' });
	await settle();
	assert.deepEqual(calls, [
		['/repo', 'codex', 'test', 'vision', 'high', [], 'full'],
	]);
});

test('recent refresh keeps same-worktree rows, isolates switches, and reloads an interrupted first fetch', async () => {
	const dock = new AgentDock(createContext());
	const waiters = [];
	const history = { id: 'a-history', cwd: '/a', state: 'history', agent: 'codex', nativeId: 'a-thread' };
	dock.setLauncher({
		restore: async () => false,
		worktrees: () => [{ cwd: '/a', label: 'A' }, { cwd: '/b', label: 'B' }],
		agents: () => [{ id: 'codex', label: 'Codex' }],
		activeRecent: () => [],
		recentSessions: (cwd, signal) => new Promise(resolve => waiters.push({ cwd, signal, resolve })),
	});
	const settle = () => new Promise(resolve => setImmediate(resolve));
	const view = createFakeView();
	dock.resolveWebviewView(view);
	await settle();
	view.webview.emit({ type: 'ready' });
	view.webview.emit({ type: 'toggleRecent', expanded: true });
	waiters[0].resolve({ items: [history], errors: {} });
	await settle();
	view.webview.emit({ type: 'refreshRecent' });
	assert.deepEqual(view.webview.posted.at(-1).recent, [history]);
	assert.equal(view.webview.posted.at(-1).recentLoading, true);
	view.webview.emit({ type: 'selectWorktree', cwd: '/b' });
	assert.equal(waiters[1].signal.aborted, true);
	assert.equal(view.webview.posted.at(-1).recentCwd, '/b');
	assert.deepEqual(view.webview.posted.at(-1).recent, []);
	waiters[1].resolve({ items: [history], errors: {} });
	await settle();
	assert.deepEqual(view.webview.posted.at(-1).recent, []);
	view.webview.emit({ type: 'toggleRecent', expanded: false });
	view.webview.emit({ type: 'toggleRecent', expanded: true });
	assert.equal(waiters[2].signal.aborted, true);
	assert.equal(waiters[3].cwd, '/b');
	assert.equal(view.webview.posted.at(-1).recentLoading, true);
	await settle();
});

test('recent sessions render progressive partial updates while slow agents are still loading', async () => {
	const dock = new AgentDock(createContext());
	const fastItem = { id: 'c1', cwd: '/a', worktreeLabel: 'A', state: 'history', agent: 'codex', nativeId: 't1', title: 'Fast Codex', working: false, waitingApproval: false, unread: false };
	let emitUpdate;
	let finishAll;
	dock.setLauncher({
		restore: async () => false,
		worktrees: () => [{ cwd: '/a', label: 'A' }],
		agents: () => [{ id: 'codex', label: 'Codex' }, { id: 'agy', label: 'Antigravity' }],
		activeRecent: () => [],
		recentSessions: (cwd, signal, onUpdate) => {
			emitUpdate = onUpdate;
			return new Promise(resolve => { finishAll = resolve; });
		},
	});
	const settle = () => new Promise(resolve => setImmediate(resolve));
	const view = createFakeView();
	dock.resolveWebviewView(view);
	await settle();
	view.webview.emit({ type: 'ready' });
	view.webview.emit({ type: 'toggleRecent', expanded: true });
	assert.equal(view.webview.posted.at(-1).recentLoading, true);
	assert.deepEqual(view.webview.posted.at(-1).recent, []);

	emitUpdate({ items: [fastItem], errors: {} });
	assert.deepEqual(view.webview.posted.at(-1).recent, [fastItem]);
	assert.equal(view.webview.posted.at(-1).recentLoading, true);

	finishAll({ items: [fastItem], errors: { agy: 'timed out' } });
	await settle();
	assert.deepEqual(view.webview.posted.at(-1).recent, [fastItem]);
	assert.equal(view.webview.posted.at(-1).recentLoading, false);
	assert.deepEqual(view.webview.posted.at(-1).recentErrors, { agy: 'timed out' });
});

test('AgentDock browses sessions inside the WebView, rejects stale selections and reports open errors inline', async () => {
	const dock = new AgentDock(createContext());
	const requests = [];
	const opened = [];
	const item = {
		id: 'saved', cwd: '/repo/b', agent: 'copilot', nativeId: 'native', title: 'Saved',
		worktreeLabel: 'b', state: 'history', working: false, waitingApproval: false, unread: false,
	};
	dock.setLauncher({
		restore: async () => false,
		worktrees: () => [{ cwd: '/repo/a', label: 'a' }, { cwd: '/repo/b', label: 'b' }],
		agents: () => [],
		browseSessions: (options, update) => new Promise(resolve => requests.push({ options, update, resolve })),
		openRecent: async selection => {
			opened.push(selection);
			throw new Error('This session is offline.');
		},
	});
	const view = createFakeView();
	dock.resolveWebviewView(view);
	const webview = view.webview;
	webview.emit({ type: 'ready' });
	webview.emit({ type: 'queryHomeSessions', request: 1, cwd: '/repo/a', query: '' });
	webview.emit({ type: 'queryHomeSessions', request: 2, query: ' Saved ' });
	assert.equal(requests[0].options.signal.aborted, true);
	assert.equal(requests[1].options.cwd, undefined);
	assert.equal(requests[1].options.query, 'Saved');
	const batch = { items: [item], hasMore: true, errors: {} };
	requests[0].update(batch);
	requests[0].resolve(batch);
	requests[1].update(batch);
	requests[1].resolve(batch);
	await new Promise(resolve => setImmediate(resolve));
	const states = () => webview.posted.filter(msg => msg.type === 'homeSessionResults');
	assert.deepEqual(states().map(msg => [msg.request, msg.loading]), [[2, true], [2, false]]);
	webview.emit({ type: 'openHomeSession', request: 1, id: item.id });
	assert.equal(opened.length, 0);
	webview.emit({ type: 'openHomeSession', request: 2, id: item.id, cwd: '/arbitrary/path', nativeId: 'bad' });
	webview.emit({ type: 'openHomeSession', request: 2, id: item.id });
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(opened, [item]);
	assert.equal(webview.posted.at(-1).error, 'This session is offline.');
	webview.emit({ type: 'queryHomeSessions', request: 3, cwd: '/unavailable', query: '' });
	assert.equal(requests.length, 2);
	assert.match(states().at(-1).error, /no longer available/);
	webview.emit({ type: 'queryHomeSessions', request: 4, query: 'Saved', loadMore: true });
	assert.equal(requests[2].options.loadMore, true);
	webview.emit({ type: 'closeHomeSessions' });
	assert.equal(requests[2].options.signal.aborted, true);
	requests[2].resolve(batch);
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(states().at(-1).request, 3);
});

test('sidebar switches keep live panels isolated without creating or revealing an editor', async () => {
	const context = createContext();
	const dock = new AgentDock(context);
	const view = createFakeView();
	const start = createdPanels.length;
	const opened = [];
	const item = { id: 'a', cwd: '/a', title: 'Review', state: 'active', agent: 'codex' };
	dock.setLauncher({
		restore: async () => false,
		worktrees: () => ['/a', '/b'].map(cwd => ({ label: 'main', cwd })),
		agents: () => [{ id: 'codex', label: 'Codex' }],
		browseSessions: async () => ({ items: [item], errors: {}, hasMore: false }),
		openRecent: async row => { opened.push(row); await dock.show(first); },
	});
	dock.resolveWebviewView(view);
	const create = cwd => new AgentPanel(cwd, 'worktreeSidebar.agentGui', cwd, {}, undefined, dock);
	const send = (panel, type, data) => view.webview.emit({ sidebarId: panel.sidebarId, type, ...data });
	let first, second;
	await dock.open(() => { first = create('/a'); }, 'sidebar');
	const original = first.sidebarId;
	const received = [];
	first.onMessage(msg => received.push(msg));
	send(first, 'ready');
	send(first, 'draft', { text: 'draft A' });
	first.updateSession('Review', true, { agentId: 'codex' });
	send(first, 'newChat');
	assert.equal(dock.current, undefined);
	assert.equal(first.working, true);
	assert.equal(first.visible, false);
	view.webview.emit({ type: 'ready' });
	await dock.history();
	assert.equal(view.webview.posted.at(-1).type, 'showHistory');
	await dock.open(() => { second = create('/b'); }, 'sidebar');
	const other = [];
	second.onMessage(msg => other.push(msg));
	send(second, 'ready');
	view.webview.emit({ sidebarId: original, type: 'send', text: 'stale' });
	first.updateSession('Finished A', false);
	assert.equal(first.unread, true);
	assert.equal(view.title, '/b');
	assert.equal(await first.webview.postMessage({ type: 'update', draft: 'wrong' }), false);
	assert.deepEqual(other.map(msg => msg.type), ['ready']);
	send(second, 'history');
	assert.equal(view.webview.posted.at(-1).cwd, '/b');
	send(second, 'queryHomeSessions', { request: 1, query: '' });
	await new Promise(resolve => setImmediate(resolve));
	send(second, 'openHomeSession', { request: 1, id: 'a' });
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(opened, [item]);
	assert.equal(dock.current, first);
	assert.notEqual(first.sidebarId, original);
	assert.equal(received.at(-1).text, 'draft A');
	assert.equal(first.unread, false);
	assert.equal(createdPanels.length, start);
	first.move();
	assert.equal(createdPanels.length, start + 1);
	assert.equal(dock.current, undefined);
	assert.equal(dock.allSessions().length, 2);
});

test('sidebar close returns home with the current worktree and agent, leaving other sessions running', async () => {
	const context = createContext();
	const dock = new AgentDock(context);
	const view = createFakeView();
	dock.setLauncher({
		restore: async () => false,
		worktrees: () => ['/a', '/b'].map(cwd => ({ label: 'main', cwd })),
		agents: () => [{ id: 'codex', label: 'Codex' }, { id: 'copilot', label: 'Copilot' }],
	});
	dock.resolveWebviewView(view);
	const open = cwd => dock.open(() => new AgentPanel(cwd, 'worktreeSidebar.agentGui', cwd, {}, undefined, dock), 'sidebar');
	await open('/a');
	const first = dock.current;
	const staleId = first.sidebarId;
	first.updateSession('Review', true);
	await open('/b');
	const second = dock.current;
	second.updateSession('Refactor', false, { agentId: 'copilot' });
	let closed = false;
	second.onDidDispose(() => { closed = true; });
	view.webview.emit({ sidebarId: staleId, type: 'closeChat' });
	assert.equal(dock.current, second);
	view.webview.emit({ sidebarId: second.sidebarId, type: 'closeChat' });
	assert.equal(closed, true);
	assert.equal(dock.current, undefined);
	assert.deepEqual(dock.allSessions(), [first]);
	assert.equal(first.working, true);
	assert.match(view.webview.html, /data-mode="home"/);
	view.webview.emit({ type: 'ready' });
	const home = view.webview.posted.find(msg => msg.type === 'homeState');
	assert.equal(home.selectedCwd, '/b');
	assert.equal(home.selectedAgent, 'copilot');
});

test('AgentDock publishes worktree context to editor chat panels and lets custom newChat pass through in sidebar', async () => {
	guiLocation = 'editor';
	const context = createContext();
	const dock = new AgentDock(context);
	let worktreeList = [
		{ cwd: '/repo/a', label: 'main', selected: true },
		{ cwd: '/repo/b', label: 'feat/b', selected: false },
	];
	dock.setLauncher({
		restore: async () => false,
		worktrees: () => worktreeList,
		agents: () => [
			{ id: 'codex', label: 'Codex' },
			{ id: 'agy', label: 'Antigravity' },
			{ id: 'copilot', label: 'Copilot' },
		],
	});

	// Editor panel gets worktree list on ready and on refreshLauncher even before sidebar view is resolved
	const editor = new AgentPanel('/repo/a', 'worktreeSidebar.agentGui', 'Antigravity · main #1', { enableScripts: true }, undefined, dock);
	editor.webview.emit({ type: 'ready' });
	assert.deepEqual(editor.webview.posted.at(-1), { type: 'sidebarContext', worktrees: worktreeList });

	worktreeList = [...worktreeList, { cwd: '/repo/c', label: 'feat/c', selected: false }];
	dock.refreshLauncher();
	assert.deepEqual(editor.webview.posted.at(-1), { type: 'sidebarContext', worktrees: worktreeList });

	// Freehand editors should not receive chat sidebarContext broadcasts
	const freehand = new AgentPanel('/repo/a', 'worktreeSidebar.freehandGui', 'Freehand · main', { enableScripts: true }, undefined, dock);
	freehand.webview.emit({ type: 'ready' });
	assert.equal(freehand.webview.posted.some(msg => msg.type === 'sidebarContext'), false);

	// In sidebar, custom newChat (with cwd/agent) forwards to session instead of returning to SessionHome
	const view = createFakeView();
	dock.resolveWebviewView(view);
	let sidebarPanel;
	await dock.open(() => {
		sidebarPanel = new AgentPanel('/repo/a', 'worktreeSidebar.agentGui', 'Antigravity · main #1', { enableScripts: true }, undefined, dock);
	}, 'sidebar');
	const forwarded = [];
	sidebarPanel.onMessage(msg => forwarded.push(msg));
	view.webview.emit({ sidebarId: sidebarPanel.sidebarId, type: 'ready' });
	view.webview.emit({ sidebarId: sidebarPanel.sidebarId, type: 'newChat', cwd: '/repo/b', agent: 'codex' });
	assert.equal(dock.current, sidebarPanel);
	assert.deepEqual(forwarded.at(-1), { sidebarId: sidebarPanel.sidebarId, type: 'newChat', cwd: '/repo/b', agent: 'codex' });

	// Plain newChat without cwd/agent still returns to SessionHome
	view.webview.emit({ sidebarId: sidebarPanel.sidebarId, type: 'newChat' });
	assert.equal(dock.current, undefined);

	editor.dispose();
	freehand.dispose();
	sidebarPanel.dispose();
});

test('history can reuse the active chat editor without routing messages to its previous session', async () => {
	const dock = new AgentDock(createContext());
	const type = 'worktreeSidebar.agentGui';
	const editor = createFakePanel(type, 'First');
	const first = new AgentPanel('/a', type, 'First', {}, editor, dock);
	const received = [];
	first.onMessage(() => received.push('first'));
	const start = createdPanels.length;
	const second = new AgentPanel('/b', type, 'Second', {}, dock.activeEditor(type).background(), dock);
	second.onMessage(() => received.push('second'));
	editor.webview.emit({ type: 'ready' });
	assert.deepEqual(received, ['second']);
	assert.equal(createdPanels.length, start);
	assert.equal(editor.title, 'Second');
	assert.equal(first.inBackground, true);
	assert.equal(await first.webview.postMessage({ type: 'update' }), false);
	first.dispose();
	assert.equal(editor.disposed, false);
	second.dispose();
});

test('AgentDock browses archived sessions and handles archive, unarchive, and delete mutations cleanly', async () => {
	const context = createContext();
	const dock = new AgentDock(context);
	const browsedRequests = [];
	const mutations = [];
	const regularItem = {
		id: 'codex\0/repo/a\0c1',
		cwd: '/repo/a',
		worktreeLabel: 'main',
		agent: 'codex',
		nativeId: 'c1',
		title: 'Fix login bug',
		timeLabel: '10:00',
		state: 'history',
		working: false,
		waitingApproval: false,
		unread: false,
	};
	const archivedItem = {
		...regularItem,
		id: 'agy\0/repo/a\0a1',
		agent: 'agy',
		nativeId: 'a1',
		title: 'Archived refactor',
		archived: true,
	};

	dock.setLauncher({
		restore: async () => false,
		worktrees: () => [{ cwd: '/repo/a', label: 'main', selected: true }],
		agents: () => [{ id: 'codex', label: 'Codex' }, { id: 'agy', label: 'Antigravity' }],
		browseSessions: async (options) => {
			browsedRequests.push({ archived: Boolean(options.archived), query: options.query });
			return {
				items: options.archived ? [archivedItem] : [regularItem],
				errors: {},
				hasMore: false,
			};
		},
		archiveSession: async item => {
			mutations.push(['archive', item.id]);
			return true;
		},
		unarchiveSession: async item => {
			mutations.push(['unarchive', item.id]);
			return true;
		},
		deleteSession: async item => {
			mutations.push(['delete', item.id]);
			return false; // Simulate user cancelling delete confirmation
		},
	});

	const view = createFakeView();
	dock.resolveWebviewView(view);
	view.webview.emit({ type: 'ready' });
	await new Promise(resolve => setImmediate(resolve));

	// Browse regular sessions and archive one
	view.webview.emit({ type: 'queryHomeSessions', request: 1, cwd: '/repo/a', query: '' });
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(browsedRequests.at(-1), { archived: false, query: '' });

	view.webview.emit({ type: 'archiveHomeSession', request: 1, id: regularItem.id });
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(mutations.at(-1), ['archive', regularItem.id]);
	assert.deepEqual(view.webview.posted.at(-1), {
		type: 'homeSessionMutated',
		id: regularItem.id,
		action: 'archive',
		done: true,
		error: undefined,
	});

	// Stale request ID is rejected safely
	view.webview.emit({ type: 'deleteHomeSession', request: 99, id: regularItem.id });
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(view.webview.posted.at(-1).type, 'homeSessionMutated');
	assert.equal(view.webview.posted.at(-1).done, false);
	assert.match(view.webview.posted.at(-1).error, /no longer in the list/i);

	// Switch to Archived tab, cancel delete, then unarchive
	view.webview.emit({ type: 'queryHomeSessions', request: 2, cwd: '/repo/a', query: '', archived: true });
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(browsedRequests.at(-1), { archived: true, query: '' });

	view.webview.emit({ type: 'deleteHomeSession', request: 2, id: archivedItem.id });
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(mutations.at(-1), ['delete', archivedItem.id]);
	assert.deepEqual(view.webview.posted.at(-1), {
		type: 'homeSessionMutated',
		id: archivedItem.id,
		action: 'delete',
		done: false,
		error: undefined,
	});

	// Cancelled delete leaves item in browser map so unarchive still finds it
	view.webview.emit({ type: 'unarchiveHomeSession', request: 2, id: archivedItem.id });
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(mutations.at(-1), ['unarchive', archivedItem.id]);
	assert.deepEqual(view.webview.posted.at(-1), {
		type: 'homeSessionMutated',
		id: archivedItem.id,
		action: 'unarchive',
		done: true,
		error: undefined,
	});
});
