const assert = require('node:assert/strict');
const { readFile, unlink } = require('node:fs/promises');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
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

let modalChoice;
const modalCalls = [];
const createdPanels = [];

function createFakePanel(type, title) {
	const disposeEmitter = createEmitter();
	const viewStateEmitter = createEmitter();
	const receive = createEmitter();
	const posted = [];
	const panel = {
		type,
		title,
		visible: true,
		active: true,
		viewColumn: 1,
		disposed: false,
		iconPath: undefined,
		webview: {
			options: {},
			html: '',
			posted,
			asWebviewUri: uri => uri,
			onDidReceiveMessage: receive.event,
			postMessage: async msg => { posted.push(msg); return true; },
			emit: msg => receive.fire(msg),
		},
		onDidDispose: disposeEmitter.event,
		onDidChangeViewState: viewStateEmitter.event,
		reveal() { this.visible = true; this.active = true; },
		dispose() {
			if (this.disposed) return;
			this.disposed = true;
			disposeEmitter.fire();
		},
	};
	createdPanels.push(panel);
	return panel;
}

const vscode = {
	EventEmitter: class {
		constructor() { return createEmitter(); }
	},
	ThemeIcon: class {
		constructor(id) { this.id = id; }
	},
	Uri: {
		joinPath: (base, ...parts) => ({ toString: () => [base?.toString?.() ?? 'ext', ...parts].join('/') }),
	},
	ViewColumn: { Active: 1 },
	TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
	TreeItem: class {
		constructor(label, collapsibleState) {
			this.label = label;
			this.collapsibleState = collapsibleState;
		}
	},
	commands: { executeCommand: async () => undefined },
	workspace: {
		getConfiguration: () => ({ get: () => 'editor' }),
	},
	window: {
		activeTextEditor: undefined,
		registerWebviewViewProvider: () => ({ dispose() {} }),
		onDidChangeActiveTextEditor: () => ({ dispose() {} }),
		createWebviewPanel: (type, title) => createFakePanel(type, title),
		showInformationMessage: async (message, options, ...items) => {
			modalCalls.push({ message, options, items });
			return typeof modalChoice === 'function' ? modalChoice(items) : modalChoice;
		},
		showErrorMessage: async () => undefined,
		showWarningMessage: async () => undefined,
		showQuickPick: async () => undefined,
	},
};

const load = Module._load;
let sessionHistory;
let sessionManagerMod;
let sessionTreeMod;
let handoffMod;
let agentPanelMod;
let unifiedGuiMod;
let copilotGuiMod;

try {
	Module._load = function (name, ...args) {
		return name === 'vscode' ? vscode : load.call(this, name, ...args);
	};
	sessionHistory = require('../out/sessionHistory');
	sessionManagerMod = require('../out/sessionManager');
	sessionTreeMod = require('../out/sessionTree');
	handoffMod = require('../out/handoff');
	agentPanelMod = require('../out/agentPanel');
	unifiedGuiMod = require('../out/unifiedGui');
	copilotGuiMod = require('../out/copilotGui');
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

test('deduplicateAndSortHistory merges active sessions, isolates agent/worktree, and puts missing timestamps last', () => {
	const activeKeys = new Set([sessionHistory.sessionDedupKey('codex', '/wt/main', 's1')]);
	const entries = [
		{ sessionId: 's1', label: 'Already open', updatedAt: 5000, agent: 'codex', cwd: '/wt/main' },
		{ sessionId: 's1', label: 'Same ID different agent', updatedAt: 4000, agent: 'agy', cwd: '/wt/main' },
		{ sessionId: 's1', label: 'Same ID different worktree', updatedAt: 3000, agent: 'codex', cwd: '/wt/feat' },
		{ sessionId: 's2', label: 'No timestamp agy', updatedAt: undefined, agent: 'agy', cwd: '/wt/main' },
		{ sessionId: 's3', label: 'Newest copilot', updatedAt: 6000, agent: 'copilot', cwd: '/wt/main' },
		{ sessionId: 's3', label: 'Duplicate copilot', updatedAt: 6000, agent: 'copilot', cwd: '/wt/main' },
	];
	const result = sessionManagerMod.deduplicateAndSortHistory(entries, activeKeys, cwd => path.basename(cwd));
	assert.deepEqual(
		result.map(item => `${item.agent}:${item.worktreeLabel}:${item.nativeId}`),
		['copilot:main:s3', 'agy:main:s1', 'codex:feat:s1', 'agy:main:s2'],
	);
});

test('sortActiveSummaries prioritizes waiting approval, working, unread, then recent activity', () => {
	const sorted = sessionManagerMod.sortActiveSummaries([
		{ id: 'idle-old', waitingApproval: false, working: false, unread: false, updatedAt: 100 },
		{ id: 'unread', waitingApproval: false, working: false, unread: true, updatedAt: 50 },
		{ id: 'working', waitingApproval: false, working: true, unread: false, updatedAt: 10 },
		{ id: 'approval', waitingApproval: true, working: true, unread: false, updatedAt: 5 },
		{ id: 'idle-new', waitingApproval: false, working: false, unread: false, updatedAt: 500 },
	]);
	assert.deepEqual(sorted.map(item => item.id), ['approval', 'working', 'unread', 'idle-new', 'idle-old']);
});

test('SessionHistoryCache caches with TTL, coalesces inflight requests, limits agy concurrency, and paginates codex', async () => {
	let clock = 1000;
	let copilotCalls = 0;
	let codexCalls = 0;
	let activeAgy = 0;
	let maxAgy = 0;

	const cache = new sessionManagerMod.SessionHistoryCache({
		listCodex: async (cwd, search, cursor) => {
			codexCalls++;
			if (!cursor) {
				return {
					items: [{ sessionId: 'c1', label: 'First', updatedAt: 200, agent: 'codex', cwd }],
					nextCursor: 'page-2',
				};
			}
			return {
				items: [{ sessionId: 'c2', label: 'Second', updatedAt: 100, agent: 'codex', cwd }],
			};
		},
		listAgy: async (cwd) => {
			activeAgy++;
			maxAgy = Math.max(maxAgy, activeAgy);
			await new Promise(resolve => setTimeout(resolve, 15));
			activeAgy--;
			return { items: [{ sessionId: `a-${cwd}`, label: 'Agy', updatedAt: 150, agent: 'agy', cwd }] };
		},
		listCopilotAll: async () => {
			copilotCalls++;
			await new Promise(resolve => setTimeout(resolve, 5));
			return {
				items: [
					{ sessionId: 'p1', label: 'Main copilot', updatedAt: 300, agent: 'copilot', cwd: '/wt/a' },
					{ sessionId: 'p2', label: 'Feat copilot', updatedAt: 250, agent: 'copilot', cwd: '/wt/b' },
				],
			};
		},
	}, () => clock, 60_000);

	// Copilot fetched once across two worktrees and concurrent callers coalesced
	const [pA, pB] = await Promise.all([cache.getCopilot('/wt/a'), cache.getCopilot('/wt/b')]);
	assert.equal(copilotCalls, 1);
	assert.deepEqual(pA.map(x => x.sessionId), ['p1']);
	assert.deepEqual(pB.map(x => x.sessionId), ['p2']);

	// Agy concurrency capped at 2 across 4 simultaneous worktrees
	await Promise.all(['/wt/1', '/wt/2', '/wt/3', '/wt/4'].map(cwd => cache.getAgy(cwd)));
	assert.ok(maxAgy <= 2, `Expected max agy concurrency <= 2, got ${maxAgy}`);

	// Codex caches within TTL and supports loadMore pagination
	const firstPage = await cache.getCodex('/wt/a', '');
	assert.equal(firstPage.hasMore, true);
	await cache.getCodex('/wt/a', '');
	assert.equal(codexCalls, 1);

	const secondPage = await cache.getCodex('/wt/a', '', { loadMore: true });
	assert.equal(codexCalls, 2);
	assert.equal(secondPage.hasMore, false);
	assert.deepEqual(secondPage.items.map(x => x.sessionId), ['c1', 'c2']);

	// Advancing clock beyond TTL triggers fresh fetch
	clock += 61_000;
	await cache.getCodex('/wt/a', '');
	assert.equal(codexCalls, 3);
});

test('SessionManager isolates per-agent errors and deduplicates concurrent resumeHistory calls', async () => {
	const dock = new agentPanelMod.AgentDock(createContext());
	const terminals = { openTerminals: () => [] };
	const resumed = [];
	const manager = new sessionManagerMod.SessionManager(
		{ toString: () => 'ext' },
		dock,
		terminals,
		{
			listCodex: async cwd => ({ items: [{ sessionId: 'c1', label: 'Codex task', updatedAt: 500, agent: 'codex', cwd }] }),
			listAgy: async () => { throw new Error('agy CLI not found'); },
			listCopilotAll: async () => ({ items: [{ sessionId: 'p1', label: 'Copilot task', updatedAt: 600, agent: 'copilot', cwd: '/wt/main' }] }),
		},
		{
			worktrees: () => [{ location: '/wt/main', available: true, entry: { path: '/wt/main', branch: 'refs/heads/main' } }],
			resume: async (agent, cwd, sessionId) => {
				resumed.push([agent, cwd, sessionId]);
				await new Promise(resolve => setTimeout(resolve, 15));
			},
		},
		{ warn() {}, error() {} },
	);

	const batch = await manager.listHistory('/wt/main');
	assert.deepEqual(batch.items.map(i => i.nativeId), ['p1', 'c1']);
	assert.match(batch.errors.agy, /agy CLI not found/);

	// Concurrent resume calls coalesce into a single resume action
	await Promise.all([
		manager.resumeHistory('codex', '/wt/main', 'c1'),
		manager.resumeHistory('codex', '/wt/main', 'c1'),
	]);
	assert.equal(resumed.length, 1);

	// If an active panel already owns that nativeId, resumeHistory focuses it instead of reopening
	const panel = new agentPanelMod.AgentPanel('/wt/main', 'worktreeSidebar.agentGui', 'Codex · main #1', { enableScripts: true }, undefined, dock);
	panel.updateSession('Codex task', false, { agentId: 'codex', nativeId: 'c1', isBlank: false });
	await manager.resumeHistory('codex', '/wt/main', 'c1');
	assert.equal(resumed.length, 1);
	panel.dispose();
	manager.dispose();
});

test('SessionTree folds active items at 5 per worktree and filters by state and agent', () => {
	const items = Array.from({ length: 8 }, (_, i) => ({ id: `s-${i}` }));
	const folded = sessionTreeMod.foldActiveItems(items, false);
	assert.equal(folded.visible.length, 5);
	assert.equal(folded.hiddenCount, 3);

	const expanded = sessionTreeMod.foldActiveItems(items, true);
	assert.equal(expanded.visible.length, 8);
	assert.equal(expanded.hiddenCount, 0);

	const filter = sessionTreeMod.normalizeSessionFilter({
		showActive: true,
		showHistory: false,
		agents: { codex: true, agy: false, copilot: true, freehand: false, terminal: true },
	});
	const filtered = sessionTreeMod.filterSessionSummaries([
		{ state: 'active', agent: 'codex' },
		{ state: 'active', agent: 'agy' },
		{ state: 'history', agent: 'codex' },
		{ state: 'active', agent: 'terminal' },
	], filter);
	assert.deepEqual(filtered, [
		{ state: 'active', agent: 'codex' },
		{ state: 'active', agent: 'terminal' },
	]);
});

test('handoff redacts secrets, writes to temp directory, and formats /handoff prompt', async () => {
	const ctx = {
		sourceAgent: 'codex',
		targetAgent: 'agy',
		cwd: '/wt/main',
		branch: 'feat/auth',
		title: 'Fix OAuth token refresh',
		nativeId: 'thread-42',
		files: ['src/auth.ts'],
		draft: 'Continue with unit tests',
		messages: [
			{ role: 'user', text: 'Use key sk-1234567890abcdef123456 to test' },
			{ role: 'assistant', label: 'Codex', text: 'Updated refresh handler in src/auth.ts.' },
			{ role: 'tool', label: 'Edit', text: 'Modified src/auth.ts' },
		],
	};

	const filePath = await handoffMod.writeHandoffDocument(ctx);
	try {
		assert.ok(filePath.startsWith(os.tmpdir()));
		const content = await readFile(filePath, 'utf8');
		assert.ok(content.includes('# Session Handoff (Codex → Antigravity)'));
		assert.ok(content.includes('`src/auth.ts`'));
		assert.ok(!content.includes('sk-1234567890abcdef123456'));
		assert.ok(content.includes('[REDACTED_API_KEY]'));

		const prompt = handoffMod.buildHandoffPrompt(ctx, filePath);
		assert.ok(prompt.startsWith('/handoff '));
		assert.ok(prompt.includes(filePath));
		assert.ok(prompt.includes('Continue with unit tests'));
	} finally {
		await unlink(filePath).catch(() => {});
	}
});

test('UnifiedGui switches in-place before first send, drops stale messages, and confirms /handoff mid-conversation', async () => {
	createdPanels.length = 0;
	modalCalls.length = 0;
	const dock = new agentPanelMod.AgentDock(createContext());
	const attachedDrivers = [];

	function makeFakeBackend(agent) {
		return {
			attachSurface(proxy, cwd, branch, ...rest) {
				const options = rest.at(-1) && typeof rest.at(-1) === 'object' ? rest.at(-1) : {};
				let draft = options.initialDraft ?? '';
				let files = [...(options.initialFiles ?? [])];
				let messages = [];
				let disposed = false;
				const chat = options.chat ?? { cwd, key: `key-${agent}-${attachedDrivers.length}` };
				const driver = {
					initialImages: options.initialImages,
					agent,
					proxy,
					chat,
					get draft() { return draft; },
					get files() { return files; },
					get disposed() { return disposed; },
					addTurn(userText, replyText) {
						messages.push({ role: 'user', text: userText }, { role: 'assistant', label: agent, text: replyText });
						chat.nativeId = `native-${agent}-1`;
					},
					nativeId: () => chat.nativeId,
					hasConversation: () => messages.length > 0 || Boolean(chat.nativeId),
					handoffSnapshot: () => ({ title: 'Auth refactor', nativeId: chat.nativeId, files: [...files], draft, messages: [...messages] }),
					setInitialDraft: (text, f) => { draft = text; if (f) files = [...f]; },
					addFiles: f => files.push(...f),
				};
				proxy.onDidDispose(() => { disposed = true; });
				proxy.onMessage(msg => {
					if (msg.type === 'ready') {
						void proxy.webview.postMessage({ type: 'update', reset: true, chat, draft, state: { busy: false, status: 'Ready' } });
					}
					if (msg.type === 'draft') draft = msg.text;
				});
				attachedDrivers.push(driver);
				return driver;
			},
		};
	}

	const unified = new unifiedGuiMod.UnifiedGui(
		{ toString: () => 'ext' },
		dock,
		makeFakeBackend('codex'),
		makeFakeBackend('agy'),
		makeFakeBackend('copilot'),
		agent => agent,
		async () => {},
		() => {},
		{ error: assert.fail },
	);

	// 1. Open new unified session (defaults to Codex)
	const session = await unified.open('/wt/main', 'main', { agent: 'codex', reuseBlank: true });
	assert.equal(createdPanels.length, 1);
	const panel1 = createdPanels[0];
	assert.match(panel1.iconPath.dark.toString(), /assets\/icons\/dark\/codex\.svg$/);
	panel1.webview.emit({ type: 'ready' });
	panel1.webview.emit({ type: 'draft', text: 'Draft before switch' });

	// Reuse blank session when opening again with reuseBlank: true
	const reused = await unified.open('/wt/main', 'main', { agent: 'codex', reuseBlank: true });
	assert.equal(reused, session);
	assert.equal(createdPanels.length, 1);

	// 2. Switch from Codex to Antigravity BEFORE sending -> in-place switch, preserves draft, drops stale messages
	const oldCodexDriver = attachedDrivers[0];
	const recoveredImages = [{ id: 'img', name: 'picture.png', mimeType: 'image/png', data: 'AAAA' }];
	await oldCodexDriver.proxy.webview.postMessage({ type: 'update', reset: true, draftImages: recoveredImages });
	panel1.webview.emit({ type: 'selectAgent', agent: 'agy' });
	await new Promise(resolve => setImmediate(resolve));

	assert.equal(createdPanels.length, 1);
	assert.equal(oldCodexDriver.disposed, true);
	assert.equal(session.activeAgent, 'agy');
	const agyDriver = attachedDrivers[1];
	assert.equal(agyDriver.draft, 'Draft before switch');
	assert.deepEqual(agyDriver.initialImages, recoveredImages);
	assert.equal(panel1.webview.posted.filter(msg => msg.type === 'update').at(-1).state.agentId, 'agy');
	assert.equal(session.panel.serialize().agent, 'agy');
	assert.match(panel1.title, /^Antigravity · main/);

	// Delayed message from detached Codex proxy must be ignored
	const postedCountBefore = panel1.webview.posted.length;
	await oldCodexDriver.proxy.webview.postMessage({ type: 'update', state: { status: 'Stale codex' } });
	assert.equal(panel1.webview.posted.length, postedCountBefore);

	// 3. Mid-conversation switch: simulate messages, then switch to Copilot
	agyDriver.addTurn('Refactor login', 'Updated src/login.ts');
	modalChoice = undefined; // User cancels
	panel1.webview.emit({ type: 'selectAgent', agent: 'copilot' });
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(modalCalls.length, 1);
	assert.equal(createdPanels.length, 1);
	assert.equal(session.activeAgent, 'agy');

	// User confirms Handoff to Copilot
	modalChoice = items => items[0]; // 'Handoff to Copilot'
	panel1.webview.emit({ type: 'selectAgent', agent: 'copilot' });
	await new Promise(resolve => setTimeout(resolve, 30));

	assert.equal(modalCalls.length, 2);
	assert.equal(createdPanels.length, 2);
	assert.equal(session.activeAgent, 'agy');
	const copilotDriver = attachedDrivers[2];
	assert.equal(copilotDriver.agent, 'copilot');
	assert.ok(copilotDriver.draft.startsWith('/handoff Continue from Antigravity session'));

	// Clean up temp handoff file referenced in prompt
	const match = /Read the handoff document at: (.+)/.exec(copilotDriver.draft);
	assert.ok(match && match[1]);
	await unlink(match[1].trim()).catch(() => {});

	unified.dispose();
});

test('history subscribers cancel independently and stale queries cannot refill an invalidated cache', async () => {
	const calls = [];
	const cache = new sessionManagerMod.SessionHistoryCache({
		listAgy: (cwd, signal) => new Promise(resolve => {
			calls.push({ signal, reply: label => resolve({ items: [{ sessionId: 'a', label, cwd }] }) });
		}),
	});
	const a = new AbortController();
	const b = new AbortController();
	const first = cache.getAgy('/wt', { signal: a.signal }).catch(error => error);
	const second = cache.getAgy('/wt', { signal: b.signal });
	assert.equal(calls.length, 1);
	a.abort();
	assert.equal(calls[0].signal.aborted, false, 'keep a shared request alive for the other subscriber');
	calls[0].reply('original');
	assert.equal((await first).name, 'AbortError');
	assert.equal((await second)[0].label, 'original');

	const old = cache.getAgy('/wt', { force: true }).catch(error => error);
	cache.invalidate('/wt', 'agy');
	const fresh = cache.getAgy('/wt');
	assert.equal(calls.length, 3);
	calls[2].reply('updated');
	assert.equal((await fresh)[0].label, 'updated');
	calls[1].reply('stale');
	await old;
	assert.equal((await cache.getAgy('/wt'))[0].label, 'updated');

	const c = new AbortController();
	const canceled = cache.getAgy('/other', { signal: c.signal }).catch(error => error);
	c.abort();
	const retry = cache.getAgy('/other');
	assert.equal(calls[3].signal.aborted, true);
	calls[4].reply('retry');
	calls[3].reply('stale');
	assert.equal((await canceled).name, 'AbortError');
	assert.equal((await retry)[0].label, 'retry');
});

test('unified reuse respects the requested agent, editor target and initial attachments', async () => {
	const dock = new agentPanelMod.AgentDock(createContext());
	const backend = {
		attachSurface(proxy, cwd, branch, ...rest) {
			const options = rest.at(-1);
			const chat = options.chat;
			proxy.updateSession(undefined, false, { nativeId: chat.nativeId, isBlank: !chat.nativeId });
			return { chat, nativeId: () => chat.nativeId, hasConversation: () => !!chat.nativeId };
		},
	};
	const gui = new unifiedGuiMod.UnifiedGui({ toString: () => 'ext' }, dock, backend, backend, backend,
		agent => agent, async () => {}, () => {}, { error: assert.fail });
	const codex = await gui.open('/wt', 'main', { agent: 'codex', reuseBlank: true });
	const agy = await gui.open('/wt', 'main', { agent: 'agy', reuseBlank: true });
	assert.notEqual(agy, codex);
	assert.equal(agy.activeAgent, 'agy');
	assert.equal(await gui.open('/wt', 'main', { agent: 'codex', reuseBlank: true }), codex);
	const prefilled = await gui.open('/wt', 'main', { agent: 'agy', reuseBlank: true, initialFiles: ['file.md'] });
	assert.notEqual(prefilled, agy);
	const saved = { agent: 'agy', chat: { cwd: '/wt', key: '01234567-89ab-cdef-0123-456789abcdef', nativeId: 'abc' } };
	const surface = createFakePanel(unifiedGuiMod.unifiedWebviewType, 'Agy');
	gui.restore(surface, saved.agent, saved.chat, 'main');
	const restored = gui.findByNativeId('agy', '/wt', 'abc');
	assert.deepEqual(agentPanelMod.readDockedSessionState(restored.panel.serialize()), saved);
	let moved = 0;
	Object.defineProperty(restored.panel, 'inSidebar', { get: () => true });
	restored.panel.move = () => moved++;
	assert.equal(await gui.open('/wt', 'main', { agent: 'agy', nativeId: 'abc', target: 'editor' }), restored);
	assert.equal(moved, 1);
	const manager = new sessionManagerMod.SessionManager({}, dock, {}, {}, { worktrees: () => [] }, {});
	await manager.resumeHistory('agy', '/wt', 'abc', 'editor');
	assert.equal(moved, 2);
	manager.dispose();
	gui.dispose();
});

test('a real Copilot backend can receive a handoff draft before its webview is ready', async () => {
	const dock = new agentPanelMod.AgentDock(createContext());
	const extension = { toString: () => 'ext' };
	const copilot = new copilotGuiMod.CopilotGui(extension, dock, () => {}, { error: assert.fail }, createContext().workspaceState, () => undefined);
	const gui = new unifiedGuiMod.UnifiedGui(extension, dock, {}, {}, copilot, agent => agent, async () => {}, () => {}, { error: assert.fail });
	const session = await gui.open('/wt', 'main', {
		agent: 'copilot', initialDraft: '/handoff sample', initialFiles: ['note.md'],
	});
	assert.equal(session.activeAgent, 'copilot');
	assert.equal(session.panel.agentId, 'copilot');
	assert.equal(session.hasConversation(), false);
	assert.equal(session.panel.webview.posted.length, 0, 'the new driver must wait for ready before publishing');
	copilot.dispose();
	assert.equal(session.closed, true);
	gui.dispose();
});

test('failed backend attachment keeps the original agent and draft operational', async () => {
	const dock = new agentPanelMod.AgentDock(createContext());
	const captured = [];
	const codex = {
		attachSurface(proxy, cwd, branch, executable, options) {
			proxy.onMessage(message => captured.push(message));
			proxy.onDidDispose(() => captured.push('disposed'));
			return {
				chat: options.chat, hasConversation: () => false,
				handoffSnapshot: () => ({ draft: 'unsent', files: [], messages: [] }),
			};
		},
	};
	const agy = { attachSurface() { throw new Error('unavailable'); } };
	const gui = new unifiedGuiMod.UnifiedGui({ toString: () => 'ext' }, dock, codex, agy, {},
		agent => agent, async () => {}, () => {}, { error: () => {} });
	const session = await gui.open('/wt', 'main', { agent: 'codex' });
	const previous = session.panel.serialize();
	session.panel.webview.emit({ type: 'selectAgent', agent: 'agy' });
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(session.activeAgent, 'codex');
	assert.deepEqual(session.panel.serialize(), previous);
	session.panel.webview.emit({ type: 'draft', text: 'still editable' });
	assert.deepEqual(captured, [{ type: 'draft', text: 'still editable' }]);
	gui.dispose();
	assert.equal(captured.at(-1), 'disposed');
});

test('home image-only task seeds the target draft before sending a one-shot launch intent', async () => {
	const dock = new agentPanelMod.AgentDock(createContext());
	const backend = {
		attachSurface(proxy, cwd, branch, ...rest) {
			const options = rest.at(-1);
			const chat = options.chat;
			proxy.onMessage(message => {
				if (message.type === 'ready') {
					void proxy.webview.postMessage({
						type: 'update', reset: true, chat,
						draft: options.initialDraft, draftImages: options.initialImages, state: { busy: true },
					});
				}
			});
			return { chat, nativeId: () => chat.nativeId, hasConversation: () => false };
		},
	};
	const gui = new unifiedGuiMod.UnifiedGui({ toString: () => 'ext' }, dock, backend, backend, backend,
		agent => agent, async () => {}, () => {}, { error: assert.fail });
	const image = { id: 'image', name: 'paste.png', mimeType: 'image/png', data: 'fixture' };
	for (const agent of ['codex', 'agy', 'copilot']) {
		const blank = await gui.open('/wt', 'main', { agent, reuseBlank: true });
		const launched = await gui.open('/wt', 'main', { agent, reuseBlank: true, initialImages: [image], autoSendText: '' });
		assert.notEqual(launched, blank);
		launched.panel.webview.emit({ type: 'ready' });
		launched.panel.webview.emit({ type: 'ready' });
		const messages = launched.panel.webview.posted;
		assert.equal(messages[0].draft, '');
		assert.deepEqual(messages[0].draftImages, [image]);
		assert.deepEqual(messages[1], { type: 'autoSend', text: '', images: [image] });
		assert.equal(messages.filter(m => m.type === 'autoSend').length, 1);
	}
	gui.dispose();
});


test('Copilot uses its native editor icon when switched in place and restored', async () => {
	const dock = new agentPanelMod.AgentDock(createContext());
	const backend = {
		attachSurface(proxy, cwd, branch, ...rest) {
			const { chat } = rest.at(-1);
			return {
				chat, nativeId: () => chat.nativeId, hasConversation: () => !!chat.nativeId,
				handoffSnapshot: () => ({ draft: '', files: [], messages: [] }),
			};
		},
	};
	const gui = new unifiedGuiMod.UnifiedGui({ toString: () => 'ext' }, dock, backend, backend, backend,
		agent => agent, async () => {}, () => {}, { error: assert.fail });
	const session = await gui.open('/wt', 'main', { agent: 'codex' });
	assert.match(session.panel.sessionIcon.dark.toString(), /dark\/codex\.svg$/);
	session.panel.webview.emit({ type: 'selectAgent', agent: 'copilot' });
	await new Promise(resolve => setImmediate(resolve));
	assert.match(session.panel.sessionIcon.dark.toString(), /dark\/copilot\.svg$/);
	assert.match(session.panel.sessionIcon.light.toString(), /light\/copilot\.svg$/);
	const saved = session.panel.serialize();
	const restored = createFakePanel(unifiedGuiMod.unifiedWebviewType, 'Copilot');
	gui.restore(restored, saved.agent, saved.chat, 'main');
	assert.match(restored.iconPath.dark.toString(), /dark\/copilot\.svg$/);
	gui.dispose();
});

test('launch intent waits for the final sidebar surface even if an intermediate editor is ready', async () => {
	const dock = new agentPanelMod.AgentDock(createContext());
	const backend = {
		attachSurface(proxy, cwd, branch, ...rest) {
			const { chat } = rest.at(-1);
			return { chat, nativeId: () => chat.nativeId, hasConversation: () => false };
		},
	};
	let finishDocking;
	dock.open = create => new Promise(resolve => {
		create();
		const intermediate = createdPanels.at(-1);
		intermediate.webview.emit({ type: 'ready' });
		assert.equal(intermediate.webview.posted.some(m => m.type === 'autoSend'), false);
		finishDocking = resolve;
	});
	const gui = new unifiedGuiMod.UnifiedGui({ toString: () => 'ext' }, dock, backend, backend, backend,
		agent => agent, async () => {}, () => {}, { error: assert.fail });
	const launched = gui.open('/wt', 'main', { agent: 'codex', autoSendText: 'Try this' });
	finishDocking();
	const session = await launched;
	assert.deepEqual(session.panel.webview.posted.filter(m => m.type === 'autoSend').map(m => m.text), ['Try this']);
	gui.dispose();
});

test('SessionHistoryCache uses grouped listAgyAll cache across worktrees and streams progressive recentSessions updates', async () => {
	let agyAllCalls = 0;
	let releaseAgy;
	const agyBlocker = new Promise((_, reject) => { releaseAgy = reject; });
	const dock = new agentPanelMod.AgentDock(createContext());
	const manager = new sessionManagerMod.SessionManager(
		{ toString: () => 'ext' },
		dock,
		{ openTerminals: () => [] },
		{
			listCodex: async cwd => ({
				items: [{ sessionId: 'c1', label: 'Codex task', updatedAt: 200, agent: 'codex', cwd }],
			}),
			listAgy: async () => assert.fail('listAgy should not be called when listAgyAll is provided'),
			listAgyAll: async () => {
				agyAllCalls++;
				if (agyAllCalls === 1) return agyBlocker;
				return {
					items: [
						{ sessionId: 'a1', label: 'Agy A', updatedAt: 300, agent: 'agy', cwd: '/wt/a' },
						{ sessionId: 'a2', label: 'Agy B', updatedAt: 250, agent: 'agy', cwd: '/wt/b' },
					],
				};
			},
			listCopilotAll: async () => ({
				items: [{ sessionId: 'p1', label: 'Copilot task', updatedAt: 150, agent: 'copilot', cwd: '/wt/a' }],
			}),
		},
		{
			worktrees: () => [
				{ location: '/wt/a', entry: { path: '/wt/a', branch: 'refs/heads/a', main: true, bare: false, detached: false } },
				{ location: '/wt/b', entry: { path: '/wt/b', branch: 'refs/heads/b', main: false, bare: false, detached: false } },
			],
			resume: async () => {},
		},
		{ warn: () => {}, error: () => {} },
	);

	const updates = [];
	const pending = manager.recentSessions('/wt/a', 5, undefined, partial => updates.push(partial));
	await new Promise(resolve => setTimeout(resolve, 10));
	// Fast agents (codex + copilot) must be emitted before agy resolves/times out.
	assert.ok(updates.length >= 2);
	assert.deepEqual(updates.at(-1).items.map(i => i.nativeId), ['c1', 'p1']);
	assert.deepEqual(updates.at(-1).errors, {});

	releaseAgy(new Error('Antigravity ACP did not respond to session/list within 12s.'));
	const final = await pending;
	assert.deepEqual(final.items.map(i => i.nativeId), ['c1', 'p1']);
	assert.match(final.errors.agy, /12s/);

	// Second call caches all worktrees in one listAgyAll invocation.
	const aItems = await manager.historyCache.getAgy('/wt/a');
	const bItems = await manager.historyCache.getAgy('/wt/b');
	assert.equal(agyAllCalls, 2);
	assert.deepEqual(aItems.map(i => i.sessionId), ['a1']);
	assert.deepEqual(bItems.map(i => i.sessionId), ['a2']);
	manager.dispose();
});

test('formatCopilotTranscript renders open inputRequest approvals and resolved answers', () => {
	const { formatCopilotTranscript } = require('../out/copilotGui');
	const openState = {
		resource: 'ahp-chat:/1',
		turns: [],
		activeTurn: {
			id: 'turn-1',
			startedAt: '2026-12-17T07:04:36Z',
			message: { text: 'Check service', origin: { kind: 'user' } },
			responseParts: [{
				kind: 'inputRequest',
				request: {
					id: 'req-1',
					message: 'Witness_BES 无法启动，请选择恢复方式。',
					questions: [{
						id: 'recovery',
						kind: 'single-select',
						title: '恢复方式',
						message: '请选择恢复方式',
						allowFreeformInput: true,
						options: [
							{ id: 'license', label: '提供许可证路径' },
							{ id: 'wait', label: '暂不操作' },
						],
					}],
				},
			}],
		},
	};
	const openOut = formatCopilotTranscript(openState, true);
	assert.equal(openOut.approvals.length, 1);
	assert.equal(openOut.approvals[0].key, 'input:["turn-1",0,"req-1"]');
	assert.equal(openOut.approvals[0].title, '恢复方式');
	assert.match(openOut.approvals[0].detail, /Witness_BES/);
	assert.deepEqual(openOut.approvals[0].decisions, [
		{ id: 'option:0', label: '提供许可证路径' },
		{ id: 'option:1', label: '暂不操作' },
		{ id: 'custom', label: 'Other…' },
		{ id: 'decline', label: 'Dismiss' },
	]);

	const resolvedState = {
		...openState,
		activeTurn: {
			...openState.activeTurn,
			responseParts: [{
				...openState.activeTurn.responseParts[0],
				response: 'accept',
				request: {
					...openState.activeTurn.responseParts[0].request,
					answers: {
						recovery: { state: 'submitted', value: { kind: 'selected', value: 'license' } },
					},
				},
			}],
		},
	};
	const resolvedOut = formatCopilotTranscript(resolvedState, true);
	assert.equal(resolvedOut.approvals.length, 0);
	const row = resolvedOut.rows.find(r => r.label === 'Ask User');
	assert.equal(row.status, 'completed');
	assert.match(row.text, /恢复方式: 提供许可证路径/);
});

test('session browser streams active and history across available worktrees, filters and pages Codex', async () => {
	const calls = [];
	const nodes = ['/wt/a', '/wt/b', '/wt/stale'].map((cwd, i) => ({
		location: cwd, available: i < 2,
		entry: { path: cwd, branch: `refs/heads/${cwd.split('/').at(-1)}` },
	}));
	const terminal = { name: 'Local shell' };
	let copilotCalls = 0;
	const manager = new sessionManagerMod.SessionManager(
		{ toString: () => 'ext' }, new agentPanelMod.AgentDock(createContext()),
		{ openTerminals: node => node.location === '/wt/a' ? [terminal] : [] },
		{
			listCodex: async (cwd, search, cursor) => {
				calls.push([cwd, search, cursor]);
				return {
					items: [{ sessionId: cursor ?? `first-${cwd}`, label: cursor ? 'Older build' : 'Build session', cwd, updatedAt: cursor ? 100 : 200 }],
					nextCursor: cwd === '/wt/a' && !cursor ? 'older' : undefined,
				};
			},
			listAgy: async () => ({ items: [] }),
			listCopilotAll: async () => {
				copilotCalls++;
				return { items: [{ sessionId: 'copilot', label: 'Review', cwd: '/wt/b', updatedAt: 300 }] };
			},
		},
		{ worktrees: () => nodes, resume: async () => {} },
		{ warn: () => {}, error: () => {} },
	);
	const signal = new AbortController().signal;
	const updates = [];
	const all = await manager.browseSessions({ query: '', signal }, result => updates.push(result));
	assert.equal(updates[0].items[0].terminal, terminal);
	assert.equal(all.items[0].state, 'active');
	assert.deepEqual(all.items.slice(1).map(item => item.nativeId), ['copilot', 'first-/wt/a', 'first-/wt/b']);
	assert.equal(all.hasMore, true);
	assert.equal(copilotCalls, 1);
	assert.equal(calls.length, 2);
	const older = await manager.browseSessions({ query: '', loadMore: true, cwd: '/wt/a', signal }, () => {});
	assert.deepEqual(older.items.slice(1).map(item => item.nativeId), ['first-/wt/a', 'older']);
	assert.equal(older.hasMore, false);
	assert.deepEqual(calls.at(-1), ['/wt/a', '', 'older']);
	const search = await manager.browseSessions({ query: 'build', cwd: '/wt/b', signal }, () => {});
	assert.deepEqual(search.items.map(item => item.nativeId), ['first-/wt/b']);
	assert.deepEqual(calls.at(-1), ['/wt/b', 'build', undefined]);
	manager.dispose();
});

test('Copilot question submissions report invalid answers and rejected dispatches to the same inline card', async () => {
	const context = createContext();
	const dock = new agentPanelMod.AgentDock(context);
	const extension = { toString: () => 'ext' };
	const gui = new copilotGuiMod.CopilotGui(extension, dock, () => {}, { error: assert.fail }, context.workspaceState, () => undefined);
	const panel = new agentPanelMod.AgentPanel('/wt', copilotGuiMod.copilotWebviewType, 'Copilot', {});
	const session = gui.attachSurface(panel, '/wt', 'main');
	const request = { id: 'same', questions: [
		{ id: 'retries', kind: 'integer', required: true, message: 'Retries', min: 0, max: 3 },
	] };
	let completed = 0;
	let rejectAnswer;
	session.host = {
		openInputRequest(requestId, scope) {
			return requestId === request.id && scope.turnId === 'turn' && scope.partIndex === 2 ? request : undefined;
		},
		dispose: async () => {},
		completeInput(_requestId, response, answers) {
			completed++;
			assert.equal(response, 'accept');
			assert.deepEqual(answers, {
				retries: { state: 'submitted', value: { kind: 'number', value: 0 } },
			});
			return new Promise((_, reject) => { rejectAnswer = reject; });
		},
	};
	const key = 'input:["turn",2,"same"]';
	const submit = retries => panel.webview.emit({ type: 'approve', key, decision: 'accept', submission: {
		action: 'accept', answers: { retries: { value: retries } },
	} });
	submit(0.5);
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(completed, 0);
	assert.equal(panel.webview.posted.at(-1).type, 'approvalReset');
	assert.equal(panel.webview.posted.at(-1).key, key);
	assert.match(panel.webview.posted.at(-1).error, /Retries/);
	submit(0);
	submit(0);
	assert.equal(completed, 1);
	rejectAnswer(new Error('Agent Host rejected the answer.'));
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(panel.webview.posted.at(-1), { type: 'approvalReset', key, error: 'Agent Host rejected the answer.' });
	gui.dispose();
});

test('UnifiedGui newChat supports default current worktree, switching agent in current worktree, and launching in another worktree', async () => {
	createdPanels.length = 0;
	const dock = new agentPanelMod.AgentDock(createContext());
	const errors = [];
	const openNewCalls = [];
	const backend = {
		attachSurface(proxy, cwd, branch, ...rest) {
			const { chat } = rest.at(-1);
			return {
				chat,
				nativeId: () => chat.nativeId,
				hasConversation: () => false,
				handoffSnapshot: () => ({ draft: '', files: [], messages: [] }),
			};
		},
	};
	const gui = new unifiedGuiMod.UnifiedGui(
		{ toString: () => 'ext' },
		dock,
		backend,
		backend,
		backend,
		agent => agent,
		async () => {},
		() => {},
		{ error: msg => errors.push(msg) },
		async (agent, cwd, target) => {
			openNewCalls.push({ agent, cwd, target });
			if (cwd === '/wt/missing') throw new Error('This worktree is no longer available.');
			await gui.open(cwd, path.basename(cwd), { agent, target });
		},
	);

	const initial = await gui.open('/wt/main', 'main', { agent: 'agy', target: 'editor' });
	assert.equal(createdPanels.length, 1);

	// 1. Plain newChat keeps current worktree + current agent
	initial.panel.webview.emit({ type: 'newChat' });
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(createdPanels.length, 2);
	assert.match(createdPanels[1].title, /^Antigravity · main/);
	assert.equal(openNewCalls.length, 0);

	// 2. Custom agent in current worktree opens new session with that agent
	initial.panel.webview.emit({ type: 'newChat', cwd: '/wt/main', agent: 'codex' });
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(createdPanels.length, 3);
	assert.match(createdPanels[2].title, /^Codex · main/);
	assert.equal(openNewCalls.length, 0);

	// 3. Custom worktree + agent delegates to onOpenNew for checkout verification
	initial.panel.webview.emit({ type: 'newChat', cwd: '/wt/feat', agent: 'copilot' });
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(openNewCalls, [{ agent: 'copilot', cwd: '/wt/feat', target: 'editor' }]);
	assert.equal(createdPanels.length, 4);
	assert.match(createdPanels[3].title, /^Copilot · feat/);

	// 4. Unavailable worktree reports error cleanly without creating a panel
	initial.panel.webview.emit({ type: 'newChat', cwd: '/wt/missing', agent: 'codex' });
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(createdPanels.length, 4);
	assert.match(errors.at(-1), /no longer available/);

	gui.dispose();
});

test('ArchivedSessions persists archive state and SessionManager partitions regular vs archived history across all agents', async () => {
	const storeData = new Map();
	const memento = {
		get: (key, fallback) => (storeData.has(key) ? storeData.get(key) : fallback),
		update: async (key, value) => { storeData.set(key, value); },
	};
	const archivedStore = new sessionHistory.ArchivedSessions(memento);
	await archivedStore.archive('agy', '/wt/main', 'a-arch');
	await archivedStore.archive('copilot', '/wt/main', 'p-local-arch');

	// Reload from the same memento to verify persistence
	const reloaded = new sessionHistory.ArchivedSessions(memento);
	assert.equal(reloaded.isArchived('agy', '/wt/main', 'a-arch'), true);
	assert.equal(reloaded.isArchived('agy', '/wt/other', 'a-arch'), false);
	assert.equal(reloaded.isArchived('copilot', '/wt/main', 'p-local-arch'), true);

	const dock = new agentPanelMod.AgentDock(createContext());
	const terminals = { openTerminals: () => [] };
	const unarchivedCalls = [];
	const resumedCalls = [];
	const codexArchiveFlags = [];

	const manager = new sessionManagerMod.SessionManager(
		{ toString: () => 'ext' },
		dock,
		terminals,
		{
			listCodex: async (cwd, _search, _cursor, _signal, archived) => {
				codexArchiveFlags.push(Boolean(archived));
				return {
					items: archived
						? [{ sessionId: 'c-arch', label: 'Codex archived', updatedAt: 500, agent: 'codex', cwd, archived: true }]
						: [{ sessionId: 'c-live', label: 'Codex live', updatedAt: 600, agent: 'codex', cwd }],
				};
			},
			listAgy: async cwd => ({
				items: [
					{ sessionId: 'a-live', label: 'Agy live', updatedAt: 550, agent: 'agy', cwd },
					{ sessionId: 'a-arch', label: 'Agy archived', updatedAt: 450, agent: 'agy', cwd },
				],
			}),
			listCopilotAll: async () => ({
				items: [
					{ sessionId: 'p-live', label: 'Copilot live', updatedAt: 520, agent: 'copilot', cwd: '/wt/main' },
					{ sessionId: 'p-native-arch', label: 'Copilot native archived', updatedAt: 480, agent: 'copilot', cwd: '/wt/main', archived: true },
					{ sessionId: 'p-local-arch', label: 'Copilot local archived', updatedAt: 470, agent: 'copilot', cwd: '/wt/main' },
				],
			}),
		},
		{
			worktrees: () => [{ location: '/wt/main', available: true, entry: { path: '/wt/main', branch: 'refs/heads/main' } }],
			resume: async (agent, cwd, sessionId) => { resumedCalls.push([agent, cwd, sessionId]); },
			unarchiveSession: async (summary, opts) => {
				unarchivedCalls.push([summary.agent, summary.nativeId, Boolean(opts?.silent)]);
				await reloaded.unarchive(summary.agent, summary.cwd, summary.nativeId);
				return true;
			},
		},
		{ warn() {}, error() {} },
		reloaded,
	);

	// Regular history excludes archived items from all 3 agents
	const regular = await manager.listHistory('/wt/main');
	assert.deepEqual(regular.items.map(item => item.nativeId), ['c-live', 'a-live', 'p-live']);
	assert.ok(regular.items.every(item => !item.archived));

	// Archived history returns Codex native archived, Agy local archived, and Copilot native + local archived
	const archived = await manager.listHistory('/wt/main', { archived: true });
	assert.deepEqual(archived.items.map(item => item.nativeId), ['c-arch', 'p-native-arch', 'p-local-arch', 'a-arch']);
	assert.ok(archived.items.every(item => item.archived === true));
	assert.deepEqual(codexArchiveFlags, [false, true]);

	// browseSessions({ archived: true }) omits active panels and returns only archived items
	const panel = new agentPanelMod.AgentPanel('/wt/main', 'worktreeSidebar.agentGui', 'Codex · main #1', { enableScripts: true }, undefined, dock);
	panel.updateSession('Active session', false, { agentId: 'codex', nativeId: 'c-open', isBlank: false });
	const browsedArchived = await manager.browseSessions(
		{ cwd: '/wt/main', query: '', archived: true, signal: new AbortController().signal },
		() => {},
	);
	assert.deepEqual(browsedArchived.items.map(item => item.nativeId), ['c-arch', 'p-native-arch', 'p-local-arch', 'a-arch']);

	// Focusing an archived session silently unarchives it before resuming
	await manager.focusSession(archived.items[3]);
	assert.deepEqual(unarchivedCalls, [['agy', 'a-arch', true]]);
	assert.deepEqual(resumedCalls, [['agy', '/wt/main', 'a-arch']]);
	assert.equal(reloaded.isArchived('agy', '/wt/main', 'a-arch'), false);

	panel.dispose();
	manager.dispose();
});

test('SessionTree supports showArchived filter, toggleArchived, and archivedGroup/archivedSession nodes', async () => {
	const store = new Map();
	const workspaceState = {
		get: key => store.get(key),
		update: async (key, value) => { store.set(key, value); },
	};
	const dock = new agentPanelMod.AgentDock(createContext());
	const worktreeNode = { kind: 'worktree', location: '/wt/main', available: true, entry: { path: '/wt/main', branch: 'refs/heads/main' } };
	const archivedStore = new sessionHistory.ArchivedSessions();
	await archivedStore.archive('agy', '/wt/main', 'a-arch');

	const manager = new sessionManagerMod.SessionManager(
		{ toString: () => 'ext' },
		dock,
		{ openTerminals: () => [] },
		{
			listCodex: async (cwd, _search, _cursor, _signal, archived) => ({
				items: archived ? [{ sessionId: 'c-arch', label: 'Archived Codex', updatedAt: 200, agent: 'codex', cwd, archived: true }] : [],
			}),
			listAgy: async cwd => ({ items: [{ sessionId: 'a-arch', label: 'Archived Agy', updatedAt: 100, agent: 'agy', cwd }] }),
			listCopilotAll: async () => ({ items: [] }),
		},
		{
			worktrees: () => [worktreeNode],
			resume: async () => {},
		},
		{ warn() {}, error() {} },
		archivedStore,
	);

	const sessionTree = new sessionTreeMod.SessionTree(
		{ repositories: [{ worktrees: [worktreeNode] }] },
		manager,
		workspaceState,
	);

	assert.equal(sessionTree.filter.showArchived, false);
	assert.deepEqual(await sessionTree.getChildren(), []);

	await sessionTree.toggleArchived();
	assert.equal(sessionTree.filter.showArchived, true);
	assert.equal(sessionTree.filterBadge(), 'Active + Archived');

	const roots = await sessionTree.getChildren();
	assert.equal(roots.length, 1);
	const children = await sessionTree.getChildren(roots[0]);
	assert.equal(children.length, 1);
	assert.equal(children[0].kind, 'archivedGroup');
	assert.equal(sessionTree.getTreeItem(children[0]).contextValue, 'archivedGroup');

	const archivedNodes = await sessionTree.getChildren(children[0]);
	assert.deepEqual(archivedNodes.map(n => n.summary.nativeId), ['c-arch', 'a-arch']);
	assert.equal(sessionTree.getTreeItem(archivedNodes[0]).contextValue, 'archivedSession');
	assert.equal(sessionTree.getTreeItem(archivedNodes[1]).contextValue, 'archivedSession');

	manager.dispose();
});
