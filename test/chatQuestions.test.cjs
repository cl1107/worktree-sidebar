const assert = require('node:assert/strict');
const Module = require('node:module');
const test = require('node:test');

let nextQuickPick;
let nextInputBox;
let openedUrls = [];

const vscode = {
	Uri: {
		joinPath: () => ({ toString: () => 'asset' }),
		parse: value => ({ toString: () => value, value }),
	},
	ViewColumn: { Active: 1 },
	CancellationTokenSource: class {
		token = { isCancellationRequested: false };
		cancel() { this.token.isCancellationRequested = true; }
		dispose() {}
	},
	env: {
		openExternal: async uri => {
			openedUrls.push(uri.value ?? uri.toString());
			return true;
		},
	},
	window: {
		showQuickPick: async (items, options) => {
			if (typeof nextQuickPick === 'function') {
				return nextQuickPick(items, options);
			}
			return nextQuickPick;
		},
		showInputBox: async options => {
			if (typeof nextInputBox === 'function') {
				return nextInputBox(options);
			}
			return nextInputBox;
		},
		createWebviewPanel: () => {
			let messageHandler;
			const posted = [];
			return {
				posted,
				triggerMessage: msg => messageHandler?.(msg),
				onDidDispose() {},
				onDidChangeViewState() {},
				webview: {
					asWebviewUri: uri => uri,
					onDidReceiveMessage(fn) { messageHandler = fn; },
					async postMessage(msg) { posted.push(msg); },
				},
			};
		},
	},
};

const load = Module._load;
let codexUserInputApprovalView, resolveCodexUserInputDecision, resolveCodexUserInputSubmission;
let elicitationApprovalView, resolveElicitationDecision, resolveElicitationSubmission;
let CodexGui, AgyGui, ChatDrafts, formatCopilotTranscript, buildCopilotInputAnswers;
try {
	Module._load = function (name, ...args) {
		return name === 'vscode' ? vscode : load.call(this, name, ...args);
	};
	({
		codexUserInputApprovalView,
		resolveCodexUserInputDecision,
		resolveCodexUserInputSubmission,
		elicitationApprovalView,
		resolveElicitationDecision,
		resolveElicitationSubmission,
	} = require('../out/chatQuestions'));
	({ CodexGui } = require('../out/codexGui'));
	({ AgyGui } = require('../out/agyGui'));
	({ ChatDrafts } = require('../out/chatDrafts'));
	({ formatCopilotTranscript, buildCopilotInputAnswers } = require('../out/copilotGui'));
} finally {
	Module._load = load;
}

function store() {
	const values = new Map();
	return { get: (key, fallback) => values.get(key) ?? fallback, update: async (key, value) => values.set(key, value) };
}

test('codexUserInputApprovalView renders single-select inline buttons with isOther and resolves directly', async () => {
	const questions = [{
		id: 'env',
		header: 'Target environment',
		question: 'Which environment should we deploy to?',
		isOther: true,
		isSecret: false,
		options: [
			{ label: 'Staging', description: 'Safe pre-prod cluster' },
			{ label: 'Production', description: 'Live traffic' },
		],
	}];

	const view = codexUserInputApprovalView('req-1', questions);
	assert.equal(view.title, 'Target environment');
	assert.match(view.detail, /Which environment should we deploy to\?/);
	assert.match(view.detail, /• Staging — Safe pre-prod cluster/);
	assert.deepEqual(view.decisions, [
		{ id: 'option:0', label: 'Staging' },
		{ id: 'option:1', label: 'Production' },
		{ id: 'custom', label: 'Other…' },
		{ id: 'decline', label: 'Dismiss' },
	]);

	const token = { isCancellationRequested: false };
	assert.deepEqual(
		await resolveCodexUserInputDecision(questions, 'option:1', token),
		{ env: { answers: ['Production'] } },
	);

	nextInputBox = 'canary-eu';
	assert.deepEqual(
		await resolveCodexUserInputDecision(questions, 'custom', token),
		{ env: { answers: ['canary-eu'] } },
	);

	nextInputBox = undefined;
	assert.equal(await resolveCodexUserInputDecision(questions, 'custom', token), undefined);
	assert.deepEqual(await resolveCodexUserInputDecision(questions, 'decline', token), {});
});

test('elicitationApprovalView and resolveElicitationDecision support single-select, boolean, multi-field, and url modes', async () => {
	const token = { isCancellationRequested: false };

	const singleParams = {
		mode: 'form',
		message: 'Pick a migration strategy',
		requestedSchema: {
			type: 'object',
			properties: {
				strategy: {
					type: 'string',
					title: 'Migration strategy',
					oneOf: [
						{ const: 'safe', title: 'Safe rollout', description: 'Zero downtime' },
						{ const: 'fast', title: 'Fast cutover' },
					],
				},
			},
			required: ['strategy'],
		},
	};
	const singleView = elicitationApprovalView('e-1', 'Antigravity', singleParams);
	assert.equal(singleView.title, 'Migration strategy');
	assert.match(singleView.detail, /Pick a migration strategy/);
	assert.match(singleView.detail, /• Safe rollout — Zero downtime/);
	assert.deepEqual(singleView.decisions, [
		{ id: 'option:0', label: 'Safe rollout' },
		{ id: 'option:1', label: 'Fast cutover' },
		{ id: 'decline', label: 'Dismiss' },
	]);
	assert.deepEqual(
		await resolveElicitationDecision(singleParams, 'option:0', token),
		{ action: 'accept', content: { strategy: 'safe' } },
	);

	const boolParams = {
		mode: 'form',
		message: 'Run database seed?',
		requestedSchema: {
			type: 'object',
			properties: { seed: { type: 'boolean', title: 'Seed DB' } },
		},
	};
	const boolView = elicitationApprovalView('e-2', 'Antigravity', boolParams);
	assert.deepEqual(boolView.decisions.map(d => d.id), ['bool:true', 'bool:false', 'decline']);
	assert.deepEqual(
		await resolveElicitationDecision(boolParams, 'bool:false', token),
		{ action: 'accept', content: { seed: false } },
	);

	const multiParams = {
		mode: 'form',
		message: 'Provide release details',
		requestedSchema: {
			type: 'object',
			properties: {
				version: { type: 'string', title: 'Version' },
				retries: { type: 'integer', title: 'Retries' },
				targets: {
					type: 'array',
					title: 'Targets',
					items: { enum: ['web', 'cli', 'docs'] },
				},
			},
			required: ['version', 'retries', 'targets'],
		},
	};
	const inputs = ['2.2.0', '3'];
	nextInputBox = () => inputs.shift();
	nextQuickPick = items => items.filter(item => item.optionValue !== 'docs');
	assert.deepEqual(
		await resolveElicitationDecision(multiParams, 'answer', token),
		{ action: 'accept', content: { version: '2.2.0', retries: 3, targets: ['web', 'cli'] } },
	);

	openedUrls = [];
	const urlParams = { mode: 'url', message: 'Complete OAuth sign-in', url: 'https://example.com/auth' };
	const urlView = elicitationApprovalView('e-3', 'Codex', urlParams);
	assert.deepEqual(urlView.decisions.map(d => d.id), ['openUrl', 'decline']);
	assert.deepEqual(await resolveElicitationDecision(urlParams, 'openUrl', token), { action: 'accept' });
	assert.deepEqual(openedUrls, ['https://example.com/auth']);
});

test('CodexSession handles requestUserInput retry on Esc and mcpServer/elicitation/request end-to-end', async () => {
	const log = { error: assert.fail };
	const sounds = [];
	const gui = new CodexGui({}, 'test', log, () => {}, () => undefined, store(), new ChatDrafts(store(), log), {}, event => sounds.push(event));
	const session = gui.create('/tree', 'main', 'codex', 'thread-1');

	const replies = [];
	session.server = {
		rpc: {
			reply(id, result) { replies.push({ id, result }); },
			reject: assert.fail,
		},
		ready: Promise.resolve(),
		threads: new Map(),
	};
	session.ready = true;

	const posted = [];
	const origPost = session.panel.webview.postMessage.bind(session.panel.webview);
	session.panel.webview.postMessage = async msg => {
		posted.push(msg);
		return origPost(msg);
	};

	// 1. item/tool/requestUserInput: Esc keeps approval pending & posts approvalReset; second click submits
	session.event({
		id: 10,
		method: 'item/tool/requestUserInput',
		params: {
			threadId: 'thread-1',
			questions: [{
				id: 'q1',
				header: 'Confirm',
				question: 'Proceed?',
				isOther: true,
				options: [{ label: 'Yes' }, { label: 'No' }],
			}],
		},
	});
	const key10 = JSON.stringify(10);
	assert.equal(session.pending.has(key10), true);
	assert.equal(sounds.at(-1), 'question');

	nextInputBox = undefined;
	await session.answer(session.pending.get(key10), 'custom');
	assert.equal(session.pending.has(key10), true);
	assert.equal(replies.length, 0);
	assert.equal(posted.some(m => m.type === 'approvalReset' && m.key === key10), true);

	await session.answer(session.pending.get(key10), 'option:0');
	assert.equal(session.pending.has(key10), false);
	assert.deepEqual(replies[0], { id: 10, result: { answers: { q1: { answers: ['Yes'] } } } });

	// 2. mcpServer/elicitation/request
	session.event({
		id: 11,
		method: 'mcpServer/elicitation/request',
		params: {
			threadId: 'thread-1',
			serverName: 'github',
			mode: 'form',
			message: 'Choose repo visibility',
			requestedSchema: {
				type: 'object',
				properties: {
					visibility: { type: 'string', enum: ['private', 'public'] },
				},
			},
		},
	});
	const key11 = JSON.stringify(11);
	assert.equal(session.pending.get(key11)?.view.title, 'Codex (github) needs input');
	assert.equal(sounds.at(-1), 'question');

	await session.answer(session.pending.get(key11), 'option:0');
	assert.equal(session.pending.has(key11), false);
	assert.deepEqual(replies[1], {
		id: 11,
		result: { action: 'accept', content: { visibility: 'private' }, _meta: null },
	});
});

test('AgySession handles elicitation/create, Esc reset, stop cancellation, and question-kind permissions', async () => {
	const log = { error: assert.fail };
	const sounds = [];
	const gui = new AgyGui({}, 'test', log, () => {}, store(), new ChatDrafts(store(), log), {}, event => sounds.push(event));
	gui.create('/tree', 'main', 'agy', 'session-1');
	const [session] = gui.sessions;

	const replies = [];
	const rpc = {
		reply(id, result) { replies.push({ id, result }); },
		reject: assert.fail,
		notify() {},
	};
	session.rpc = rpc;
	session.attached = true;
	session.ready = true;

	const posted = [];
	session.panel.webview.postMessage = async msg => { posted.push(msg); };

	// 1. elicitation/create with text input: Esc resets approval without replying, then answering sends accept
	session.event(rpc, {
		id: 20,
		method: 'elicitation/create',
		params: {
			sessionId: 'session-1',
			mode: 'form',
			message: 'Enter branch name',
			requestedSchema: {
				type: 'object',
				properties: { branch: { type: 'string', title: 'Branch' } },
				required: ['branch'],
			},
		},
	});
	const key20 = JSON.stringify(20);
	assert.equal(session.approvals.get(key20)?.kind, 'elicitation');
	assert.equal(sounds.at(-1), 'question');

	nextInputBox = undefined;
	await session.answerElicitation(rpc, key20, session.approvals.get(key20), 'answer');
	assert.equal(session.approvals.has(key20), true);
	assert.equal(replies.length, 0);
	assert.equal(posted.some(m => m.type === 'approvalReset' && m.key === key20), true);

	nextInputBox = 'feat/ask-user';
	await session.answerElicitation(rpc, key20, session.approvals.get(key20), 'answer');
	assert.equal(session.approvals.has(key20), false);
	assert.deepEqual(replies[0], {
		id: 20,
		result: { action: 'accept', content: { branch: 'feat/ask-user' } },
	});

	// 2. elicitation/create cancelled when stop triggers cancelApprovals
	session.event(rpc, {
		id: 21,
		method: 'elicitation/create',
		params: {
			sessionId: 'session-1',
			mode: 'form',
			message: 'Confirm cleanup?',
			requestedSchema: {
				type: 'object',
				properties: { ok: { type: 'boolean' } },
			},
		},
	});
	session.cancelApprovals(rpc);
	assert.deepEqual(replies[1], { id: 21, result: { action: 'cancel' } });

	// 3. session/request_permission with kind === 'question' uses question title
	session.event(rpc, {
		id: 22,
		method: 'session/request_permission',
		params: {
			sessionId: 'session-1',
			toolCall: { title: 'Clarify output format', kind: 'question' },
			options: [{ optionId: 'json', name: 'JSON' }],
		},
	});
	assert.equal(session.approvals.get(JSON.stringify(22))?.view.title, 'Antigravity needs input');
});

test('inline webview form submissions work without VS Code popups for Copilot, Codex, and Agy', async () => {
	nextQuickPick = () => { throw new Error('showQuickPick should not be called for inline form submission'); };
	nextInputBox = () => { throw new Error('showInputBox should not be called for inline form submission'); };

	// 1. Copilot multi-field form with custom answer on single-select + skipped optional text
	const copilotRequest = {
		id: 'req-cop-1',
		message: '恢复 BES 需要有效许可证，你希望怎么继续？',
		questions: [
			{
				id: 'mode',
				kind: 'single-select',
				title: '恢复方式',
				message: '恢复方式',
				required: true,
				options: [
					{ id: 'restore', label: '使用有效许可证恢复' },
					{ id: 'pause', label: '暂停操作' },
				],
			},
			{
				id: 'licensePath',
				kind: 'text',
				title: '有效许可证文件路径（如有）',
				message: '填写路径即可',
				required: false,
			},
		],
	};
	const formatted = formatCopilotTranscript({
		turns: [],
		activeTurn: {
			id: 't1',
			startedAt: '2026-12-17T08:00:00Z',
			message: { text: '继续' },
			responseParts: [{ kind: 'inputRequest', request: copilotRequest }],
		},
	}, true);
	assert.equal(formatted.approvals.length, 1);
	assert.equal(formatted.approvals[0].form?.fields.length, 2);
	assert.equal(formatted.approvals[0].form?.fields[0].allowCustom, true);

	const copilotAnswers = buildCopilotInputAnswers(copilotRequest, {
		action: 'accept',
		answers: {
			mode: { custom: '先检查 1908 端口进程再决定' },
			licensePath: { skipped: true },
		},
	});
	assert.deepEqual(copilotAnswers, {
		mode: {
			state: 'submitted',
			value: { kind: 'selected', value: '', freeformValues: ['先检查 1908 端口进程再决定'] },
		},
		licensePath: { state: 'skipped' },
	});

	// 2. Codex requestUserInput inline submission with custom answer
	const codexQuestions = [{
		id: 'q1',
		header: 'Strategy',
		question: 'How to proceed?',
		isOther: false,
		options: [{ label: 'Option A' }, { label: 'Option B' }],
	}];
	const codexView = codexUserInputApprovalView('c-1', codexQuestions);
	assert.equal(codexView.form?.fields[0].allowCustom, true);
	assert.deepEqual(
		resolveCodexUserInputSubmission(codexQuestions, {
			action: 'accept',
			answers: { q1: { custom: 'My custom strategy' } },
		}),
		{ q1: { answers: ['My custom strategy'] } },
	);

	// 3. Agy / MCP elicitation inline submission with custom answer
	const elicitParams = {
		mode: 'form',
		message: 'Pick mode',
		requestedSchema: {
			type: 'object',
			properties: {
				mode: { type: 'string', enum: ['fast', 'safe'] },
			},
		},
	};
	const elicitView = elicitationApprovalView('a-1', 'Antigravity', elicitParams);
	assert.equal(elicitView.form?.fields[0].allowCustom, true);
	assert.deepEqual(
		await resolveElicitationSubmission(elicitParams, {
			action: 'accept',
			answers: { mode: { custom: 'custom-hybrid' } },
		}),
		{ action: 'accept', content: { mode: 'custom-hybrid' } },
	);
});
