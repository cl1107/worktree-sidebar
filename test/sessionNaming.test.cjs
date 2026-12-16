const assert = require('node:assert/strict');
const Module = require('node:module');
const test = require('node:test');

let mockConfig = {
	'sessionNaming.enabled': true,
	'sessionNaming.provider': 'auto',
	'sessionNaming.baseUrl': '',
	'sessionNaming.model': '',
	'sessionNaming.vscodeLmFamily': '',
	'sessionNaming.prompt': '',
};

let mockLmModels = [];
let mockLmSendCalls = [];

const vscode = {
	CancellationTokenSource: class {
		constructor() {
			this.token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) };
		}
		cancel() { this.token.isCancellationRequested = true; }
		dispose() {}
	},
	LanguageModelChatMessage: {
		User: text => ({ role: 'user', text }),
	},
	ConfigurationTarget: { Global: 1 },
	workspace: {
		getConfiguration: () => ({
			get: (key, fallback) => (key in mockConfig ? mockConfig[key] : fallback),
			update: async (key, value) => { mockConfig[key] = value; },
		}),
	},
	window: {
		showInputBox: async () => undefined,
		showQuickPick: async () => undefined,
		showInformationMessage: async () => undefined,
		showWarningMessage: async () => undefined,
		withProgress: async (_opts, task) => task({ report() {} }, { onCancellationRequested: () => ({ dispose() {} }) }),
	},
	lm: {
		selectChatModels: async selector => {
			if (!selector?.family) return mockLmModels;
			return mockLmModels.filter(m => m.family === selector.family);
		},
	},
};

const load = Module._load;
let naming;
let codexGuiMod;
try {
	Module._load = function (name, ...args) {
		return name === 'vscode' ? vscode : load.call(this, name, ...args);
	};
	naming = require('../out/sessionNaming');
	codexGuiMod = require('../out/codexGui');
} finally {
	Module._load = load;
}

function createSecrets(initial = {}) {
	const map = new Map(Object.entries(initial));
	return {
		get: async key => map.get(key),
		store: async (key, value) => { map.set(key, value); },
		delete: async key => { map.delete(key); },
	};
}

const noopLog = {
	warn() {},
	error() {},
	info() {},
	debug() {},
};

test('cancelled naming does not send conversation data to a custom or VS Code model', async () => {
	const controller = new AbortController();
	controller.abort(new Error('Test cancelled'));
	let requests = 0;
	await assert.rejects(naming.callOpenAiCompatible({
		baseUrl: 'https://example.invalid/v1', model: 'local-fixture', system: '', user: 'draft',
		signal: controller.signal,
		fetchImpl: async () => { requests++; throw new Error('Unexpected request'); },
	}), /Test cancelled/);
	assert.equal(requests, 0);

	const discovery = vscode.lm.selectChatModels;
	const duringDiscovery = new AbortController();
	vscode.lm.selectChatModels = async () => {
		duringDiscovery.abort(new Error('Discovery cancelled'));
		return [{ family: 'fixture', sendRequest() { requests++; } }];
	};
	try {
		await assert.rejects(naming.callVscodeLm({ system: '', user: 'draft', signal: duringDiscovery.signal }), /Discovery cancelled/);
		assert.equal(requests, 0);
	} finally {
		vscode.lm.selectChatModels = discovery;
	}
});

test('sanitizeSessionTitle strips CleanShot links, file:// paths, system tags, and code fences', () => {
	assert.equal(
		naming.sanitizeSessionTitle('[CleanShot 2026-12-16 at 14.30.12.png](file:///Users/cl/Desktop/CleanShot.png)'),
		undefined,
	);
	assert.equal(
		naming.sanitizeSessionTitle('<environment_context>\ncwd: /Users/cl/app\n</environment_context>\n帮我修复登录接口 401 报错'),
		'帮我修复登录接口 401 报错',
	);
	assert.equal(
		naming.sanitizeSessionTitle('<system-reminder>truncated system block without closing tag'),
		undefined,
	);
	assert.equal(
		naming.sanitizeSessionTitle('Referenced files:\n/Users/cl/project/src/auth.ts\n![CleanShot.png](file:///tmp/a.png)\n优化首页加载速度并增加骨架屏'),
		'优化首页加载速度并增加骨架屏',
	);
	assert.equal(
		naming.sanitizeSessionTitle('```ts\nconst x = 1;\n```\nFix form validation on empty submit'),
		'Fix form validation on empty submit',
	);
});

test('normalizeGeneratedTitle strips reasoning tags, prefixes, quotes, and punctuation', () => {
	assert.equal(
		naming.normalizeGeneratedTitle('<think>Let me summarize this carefully...</think>\n标题：「登录接口异常处理」。'),
		'登录接口异常处理',
	);
	assert.equal(
		naming.normalizeGeneratedTitle('Title: "Fix OAuth token refresh race condition".\nExtra explanation line'),
		'Fix OAuth token refresh race condition',
	);
	assert.equal(naming.normalizeGeneratedTitle('<think>unclosed thinking only'), undefined);
	assert.equal(naming.normalizeGeneratedTitle('Untitled session'), undefined);
});

test('needsAutoTitle distinguishes clean titles from raw prompts and placeholders', () => {
	assert.equal(naming.needsAutoTitle(''), true);
	assert.equal(naming.needsAutoTitle('Untitled session'), true);
	assert.equal(naming.needsAutoTitle('copilotcli:/abc-123'), true);
	assert.equal(naming.needsAutoTitle('[CleanShot.png](file:///Users/cl/a.png)'), true);
	assert.equal(naming.needsAutoTitle('First line\nSecond line'), true);
	assert.equal(naming.needsAutoTitle('x'.repeat(80)), true);
	assert.equal(naming.needsAutoTitle('GWM Client Field Supplement'), false);
	assert.equal(naming.needsAutoTitle('登录接口改造'), false);
});

test('normalizeChatCompletionsUrl handles trailing slashes and full endpoints', () => {
	assert.equal(naming.normalizeChatCompletionsUrl('https://api.openai.com/v1'), 'https://api.openai.com/v1/chat/completions');
	assert.equal(naming.normalizeChatCompletionsUrl('http://localhost:11434/v1/'), 'http://localhost:11434/v1/chat/completions');
	assert.equal(
		naming.normalizeChatCompletionsUrl('https://example.com/v1/chat/completions'),
		'https://example.com/v1/chat/completions',
	);
});

test('pickPreferredVscodeLmModel prefers lightweight models and honors family override', () => {
	const models = [
		{ id: 'claude-opus', family: 'claude-opus', name: 'Claude Opus' },
		{ id: 'gpt-4o', family: 'gpt-4o', name: 'GPT-4o' },
		{ id: 'gpt-4.1-mini', family: 'gpt-4.1-mini', name: 'GPT-4.1 mini' },
	];
	assert.equal(naming.pickPreferredVscodeLmModel(models)?.id, 'gpt-4.1-mini');
	assert.equal(naming.pickPreferredVscodeLmModel(models, 'claude-opus')?.id, 'claude-opus');
});

test('SessionNamer auto mode prefers custom OpenAI-compatible model, falls back to vscode.lm, then rule cleaning', async () => {
	// 1. Custom configured -> uses custom fetch with SecretStorage API key
	mockConfig = {
		'sessionNaming.enabled': true,
		'sessionNaming.provider': 'auto',
		'sessionNaming.baseUrl': 'https://api.example.com/v1',
		'sessionNaming.model': 'gpt-4o-mini',
		'sessionNaming.vscodeLmFamily': '',
		'sessionNaming.prompt': '',
	};
	const fetchCalls = [];
	const namer1 = new naming.SessionNamer(
		createSecrets({ [naming.SESSION_NAMING_API_KEY_SECRET]: 'sk-test-secret' }),
		noopLog,
		async (url, init) => {
			fetchCalls.push({ url, init });
			return {
				ok: true,
				status: 200,
				statusText: 'OK',
				json: async () => ({ choices: [{ message: { content: '修复登录 401 刷新逻辑' } }] }),
				text: async () => '',
			};
		},
	);
	const res1 = await namer1.generateTitle({
		userMessage: '[CleanShot.png](file:///Users/cl/CleanShot.png)',
		assistantReply: '我看了一下截图，登录接口在 token 过期时返回 401，我来修复自动刷新逻辑。',
	});
	assert.equal(res1.source, 'custom');
	assert.equal(res1.title, '修复登录 401 刷新逻辑');
	assert.equal(fetchCalls.length, 1);
	assert.equal(fetchCalls[0].url, 'https://api.example.com/v1/chat/completions');
	assert.equal(fetchCalls[0].init.headers.Authorization, 'Bearer sk-test-secret');

	// 2. Custom fails -> falls back to vscode.lm
	mockLmSendCalls = [];
	mockLmModels = [{
		id: 'gpt-4o-mini',
		family: 'gpt-4o-mini',
		name: 'GPT-4o mini',
		sendRequest: async messages => {
			mockLmSendCalls.push(messages);
			return {
				text: (async function* () {
					yield '登录拦截器';
					yield ' 401 修复';
				})(),
			};
		},
	}];
	const namer2 = new naming.SessionNamer(
		createSecrets(),
		noopLog,
		async () => ({ ok: false, status: 500, statusText: 'Error', json: async () => ({}), text: async () => 'boom' }),
	);
	const res2 = await namer2.generateTitle({
		userMessage: '[CleanShot.png](file:///Users/cl/CleanShot.png)',
		assistantReply: '修复 401 拦截器问题',
	});
	assert.equal(res2.source, 'vscodeLm');
	assert.equal(res2.title, '登录拦截器 401 修复');
	assert.equal(mockLmSendCalls.length, 1);

	// 3. Both custom and vscode.lm unavailable -> rule fallback uses assistant reply when user sent only screenshot
	mockConfig['sessionNaming.baseUrl'] = '';
	mockConfig['sessionNaming.model'] = '';
	mockLmModels = [];
	const namer3 = new naming.SessionNamer(createSecrets(), noopLog);
	const res3 = await namer3.generateTitle({
		userMessage: '[CleanShot 2026-12-16.png](file:///Users/cl/CleanShot.png)',
		assistantReply: '已定位到表格拖拽排序状态未持久化的问题，下面进行修复。',
	});
	assert.equal(res3.source, 'rule');
	assert.equal(res3.title, '已定位到表格拖拽排序状态未持久化的问题，下面进行修复。');

	// 4. Disabled auto-naming returns undefined for generateAutoTitle
	mockConfig['sessionNaming.enabled'] = false;
	const res4 = await namer3.generateAutoTitle({ userMessage: 'Hello world' });
	assert.equal(res4, undefined);
});

test('extractCodexTurnPair extracts first user message and first assistant reply skipping reasoning/tools', () => {
	const pair = codexGuiMod.extractCodexTurnPair([
		{
			id: 'turn-1',
			items: [
				{ id: 'u1', type: 'userMessage', content: [{ type: 'localImage', path: '/tmp/a.png' }] },
				{ id: 'r1', type: 'reasoning', summary: ['thinking...'] },
				{ id: 'c1', type: 'commandExecution', command: 'git status' },
				{ id: 'a1', type: 'agentMessage', text: 'I see the layout overflow in the sidebar header. Fixing the flex rule.' },
			],
		},
	]);
	assert.equal(pair.userMessage, '[Image]');
	assert.equal(pair.assistantReply, 'I see the layout overflow in the sidebar header. Fixing the flex rule.');
});
