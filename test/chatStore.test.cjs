const assert = require('node:assert/strict');
const path = require('node:path');
const { before, test } = require('node:test');

// Bundle with the real browser conditions. Solid's Node/SSR entry does not batch
// signal updates or run onSettled like the VS Code webview does.
let client;
before(async () => {
	const { build, normalizePath } = await import('vite');
	const entry = path.resolve(__dirname, '../webview/store/chatStore.ts');
	const output = await build({
		configFile: false,
		logLevel: 'silent',
		plugins: [{
			name: 'test-chat-store',
			transform(code, id) {
				if (id === normalizePath(entry)) return code + "\nexport { createRoot, flush } from 'solid-js';";
			},
		}],
		build: {
			lib: { entry, formats: ['es'] },
			write: false,
			minify: false,
		},
	});
	const code = output[0].output[0].code;
	client = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
});

function mount(t, options) {
	const posted = [];
	let saved;
	const surface = new EventTarget();
	surface.acquireVsCodeApi = () => ({
		postMessage: msg => posted.push(msg),
		getState: () => saved,
		setState: state => { saved = state; },
	});
	global.window = surface;
	global.document = new EventTarget();
	const store = client.createRoot(dispose => {
		t.after(() => {
			dispose();
			delete global.window;
			delete global.document;
		});
		const chat = client.createChatStore({ key: 'a', agentId: 'codex', agent: 'Codex', files: true }, options);
		chat.mountListeners();
		return chat;
	});
	client.flush();
	assert.equal(posted[0]?.type, 'ready');
	const receive = data => {
		surface.dispatchEvent(new MessageEvent('message', { data }));
		client.flush();
	};
	const state = (busy, agentId = 'codex', key = 'a', extra = {}) => receive({
		type: 'update', chat: { cwd: '/repo', key }, state: { busy, agentId }, ...extra,
	});
	return { store, state, receive, saved: () => saved, messages: type => posted.filter(msg => msg.type === type) };
}

for (const phase of ['ready', 'starting', 'before state']) {
	test('session home sends exactly once: ' + phase, t => {
		const { receive, state, messages, store } = mount(t);
		if (phase !== 'before state') state(phase === 'starting');
		receive({ type: 'autoSend', text: '请检查当前分支' });
		assert.equal(messages('send').length, phase === 'ready' ? 1 : 0);
		if (phase !== 'ready') state(false);
		state(false);
		assert.deepEqual(messages('send').map(m => m.text), ['请检查当前分支']);
		assert.equal(store.promptText(), '');
	});
}

test('editing a pending home prompt cancels auto-send and never overwrites the user', t => {
	const { receive, state, store, messages } = mount(t);
	state(true);
	receive({ type: 'autoSend', text: 'original task' });
	store.updatePromptText('revised task');
	client.flush();
	state(false);
	assert.deepEqual(messages('send'), []);
	assert.equal(store.promptText(), 'revised task');
});

test('switched editor serializes agent, chat and draft together, including submitted state', t => {
	const { state, store, saved } = mount(t);
	state(false);
	state(false, 'agy', 'b', { reset: true, draft: 'Keep me' });
	assert.equal(saved().agent, 'agy');
	assert.equal(saved().chat.key, 'b');
	assert.equal(saved().draft, 'Keep me');
	store.submit(false);
	assert.equal(saved().agent, 'agy');
	assert.ok(saved().pending?.id);
});

test('streaming host updates do not discard the pending draft notification', async t => {
	const { state, store, messages } = mount(t);
	state(false);
	store.updatePromptText('save me');
	client.flush();
	state(false);
	await new Promise(resolve => setTimeout(resolve, 180));
	assert.deepEqual(messages('draft').map(m => m.text), ['save me']);
});

test('new input is kept while waiting for a queue acknowledgement', t => {
	const { receive, state, store, messages, saved } = mount(t);
	const queue = { state: { busy: true, canQueue: true } };
	state(true, 'codex', 'a', queue);
	store.updatePromptText('first');
	client.flush();
	store.submit(false);
	store.updatePromptText('second');
	client.flush();
	store.submit(false);
	store.chooseAgent('agy');
	assert.equal(messages('send').length, 1);
	assert.equal(messages('selectAgent').length, 0);
	receive({ type: 'update', ...queue, sent: messages('send')[0].submission });
	assert.equal(saved().draft, 'second');
	assert.equal(saved().pending, undefined);
	assert.equal(store.canSubmit(), true);
	store.submit(false);
	assert.deepEqual(messages('send').map(m => m.text), ['first', 'second']);
});

test('startup errors cancel auto-send but preserve the editable task', t => {
	const { receive, state, store, messages } = mount(t);
	receive({ type: 'autoSend', text: 'task' });
	state(false, 'codex', 'a', { state: { busy: false, error: 'offline' } });
	state(false);
	assert.deepEqual(messages('send'), []);
	assert.equal(store.promptText(), 'task');
});

const idleImage = { id: 'idle-image', name: 'Screenshot.png', mimeType: 'image/png', data: 'AQID' };

test('idle image-only task reuses the hydrated image and sends it exactly once', t => {
	const { receive, state, messages } = mount(t);
	state(true, 'codex', 'a', { reset: true, draft: '', draftImages: [idleImage] });
	const launch = { type: 'autoSend', text: '', images: [idleImage] };
	receive(launch);
	assert.equal(messages('send').length, 0);
	state(false, 'codex', 'a', { state: { busy: false, preparing: true, canImages: true } });
	assert.equal(messages('send').length, 0);
	state(false, 'codex', 'a', { state: { busy: false, canImages: true } });
	assert.deepEqual(messages('send').map(({ text, images }) => [text, images]), [['', [idleImage]]]);
	receive({ type: 'update', sent: messages('send')[0].submission });
	receive(launch);
	assert.equal(messages('send').length, 1);
});

test('idle prompt arriving before readiness preserves text and attachment if first send is rejected', t => {
	const { receive, state, store, messages } = mount(t);
	receive({ type: 'autoSend', text: 'Review the screenshot', images: [idleImage] });
	state(false, 'codex', 'a', { draft: '', draftImages: [idleImage], state: { busy: false, canImages: true } });
	const sent = messages('send')[0];
	assert.equal(sent.text, 'Review the screenshot');
	assert.deepEqual(sent.images, [idleImage]);
	receive({ type: 'sendRejected', submission: sent.submission });
	assert.equal(store.promptText(), sent.text);
	assert.deepEqual(store.draftImages(), [idleImage]);
});

test('unsupported launch model keeps images and requires a deliberate retry', t => {
	const { receive, state, store, messages } = mount(t);
	state(true, 'codex', 'a', { reset: true, draft: 'Review', draftImages: [idleImage] });
	receive({ type: 'autoSend', text: 'Review', images: [idleImage] });
	state(false, 'codex', 'a', { state: { busy: false, canImages: false } });
	assert.equal(store.promptText(), 'Review');
	assert.deepEqual(store.draftImages(), [idleImage]);
	assert.match(store.imageError(), /does not support images/);
	assert.equal(store.canSubmit(), false);
	assert.equal(messages('send').length, 0);
	state(false, 'codex', 'a', { state: { busy: false, canImages: true } });
	assert.equal(store.canSubmit(), true);
	assert.equal(messages('send').length, 0);
	store.submit(false);
	assert.deepEqual(messages('send')[0].images, [idleImage]);
});

test('permission control stays in the webview and guards elevated choices', t => {
	const { state, store, receive, messages } = mount(t);
	const picker = { selected: 'manual', options: [
		{ value: 'manual', label: 'Manual approval' },
		{ value: 'full', label: 'Full access', requiresConfirmation: true },
	] };
	state(false, 'codex', 'a', { state: { busy: false, permissionPicker: picker } });
	store.openPermissions(); client.flush();
	assert.equal(store.openMenu(), 'permission');
	store.choosePermission('fake', true);
	store.choosePermission('full');
	assert.deepEqual(messages('permissions'), []);
	assert.deepEqual(messages('selectPermission'), []);
	store.choosePermission('full', true); client.flush();
	assert.deepEqual(messages('selectPermission'), [{ type: 'selectPermission', permission: 'full', confirmed: true }]);
	assert.equal(store.canChooseAgent(), false);
	state(false);
	assert.equal(store.choosingPermission(), true);
	receive({ type: 'permissionsDone' });
	assert.equal(store.choosingPermission(), false);
});

for (const changeSession of [false, true]) {
	test('image decoding respects ' + (changeSession ? 'session changes' : 'removals'), async t => {
		const { store, state, messages } = mount(t);
		const image = { id: 'prev', name: 'prev.png', mimeType: 'image/png', data: 'AQID' };
		state(false, 'codex', 'a', { draftImages: [image], reset: true });
		const decoding = Promise.withResolvers();
		global.FileReader = class extends EventTarget {
			readAsDataURL() {
				this.result = 'data:image/png;base64,AQID';
				this.dispatchEvent(new Event('load'));
			}
		};
		global.Image = class {
			decode() { return decoding.promise; }
		};
		t.after(() => {
			delete global.FileReader;
			delete global.Image;
		});
		const adding = store.addImageFiles([new File(['img'], 'next.png', { type: 'image/png' })]);
		client.flush();
		assert.equal(store.canChooseAgent(), false);
		store.removeDraftImage('prev');
		client.flush();
		if (changeSession) state(false, 'agy', 'b', { reset: true, draftImages: [] });
		decoding.resolve();
		await adding;
		client.flush();
		const expected = changeSession ? [] : ['next.png'];
		assert.deepEqual(store.draftImages().map(i => i.name), expected);
		assert.deepEqual(messages('draftImages').at(-1).images.map(i => i.name), expected);
		assert.equal(store.canChooseAgent(), true);
	});
}

test('unacknowledged send times out on the webview, restores draft, and surfaces an error', async t => {
	const { state, store } = mount(t, { sendAckTimeoutMs: 25 });
	state(false, 'copilot', 'a');
	store.updatePromptText('重试一下');
	client.flush();
	store.submit(false);
	assert.equal(store.isComposeBlocked(), true);
	assert.ok(store.effectiveActiveTurn().startsWith('optimistic:'));
	await new Promise(resolve => setTimeout(resolve, 60));
	client.flush();
	assert.equal(store.effectiveActiveTurn(), '');
	assert.equal(store.promptText(), '重试一下');
	assert.equal(store.isComposeBlocked(), false);
	assert.match(store.displayError(), /extension host did not respond/i);
	// A subsequent host update clears the client-side error.
	state(false, 'copilot', 'a');
	assert.equal(store.displayError(), '');
});

test('host activeTurn confirmation disarms send ack timeout until first agent update or error', async t => {
	const { state, store, messages } = mount(t, { sendAckTimeoutMs: 25 });
	state(false, 'agy', 'a', { reset: true, draft: '', draftImages: [idleImage], state: { busy: false, canImages: true } });
	store.updatePromptText('检查边距');
	client.flush();
	store.submit(false);
	const sent = messages('send')[0];
	state(true, 'agy', 'a', { activeTurn: 'prompt:1', state: { busy: true, canStop: true, canQueue: true, canImages: true } });
	await new Promise(resolve => setTimeout(resolve, 60));
	client.flush();
	assert.equal(store.promptText(), '');
	assert.deepEqual(store.draftImages(), []);
	assert.equal(store.displayError(), '');
	assert.equal(store.effectiveActiveTurn(), 'prompt:1');
	state(true, 'agy', 'a', { sent: sent.submission, activeTurn: 'prompt:1', state: { busy: true, canStop: true, canQueue: true, canImages: true } });
	assert.equal(store.promptText(), '');
	assert.deepEqual(store.draftImages(), []);
	store.updatePromptText('下一条排队');
	client.flush();
	assert.equal(store.canSubmit(), true);
});

test('hidden tab pauses send ack timeout until the tab becomes visible again', async t => {
	const { state, store, messages } = mount(t, { sendAckTimeoutMs: 25 });
	state(false, 'agy', 'a', { reset: true, draft: '', draftImages: [idleImage], state: { busy: false, canImages: true } });
	store.updatePromptText('切走标签页测试');
	client.flush();
	store.submit(false);
	const sent = messages('send')[0];
	global.document.hidden = true;
	global.document.dispatchEvent(new Event('visibilitychange'));
	await new Promise(resolve => setTimeout(resolve, 60));
	client.flush();
	assert.equal(store.promptText(), '');
	assert.deepEqual(store.draftImages(), []);
	assert.equal(store.displayError(), '');
	global.document.hidden = false;
	global.document.dispatchEvent(new Event('visibilitychange'));
	state(true, 'agy', 'a', { sent: sent.submission, activeTurn: 'prompt:1', state: { busy: true, canStop: true, canQueue: true, canImages: true } });
	assert.equal(store.promptText(), '');
	assert.deepEqual(store.draftImages(), []);
});

test('late sent acknowledgement after timeout rollback clears unedited draft and sent images', async t => {
	const { state, store, messages } = mount(t, { sendAckTimeoutMs: 25 });
	state(false, 'agy', 'a', { reset: true, draft: '', draftImages: [idleImage], state: { busy: false, canImages: true } });
	store.updatePromptText('两张图外圈间距');
	client.flush();
	store.submit(false);
	const sent = messages('send')[0];
	await new Promise(resolve => setTimeout(resolve, 60));
	client.flush();
	assert.equal(store.promptText(), '两张图外圈间距');
	assert.deepEqual(store.draftImages(), [idleImage]);
	state(true, 'agy', 'a', { sent: sent.submission, activeTurn: 'prompt:1', state: { busy: true, canStop: true, canQueue: true, canImages: true } });
	assert.equal(store.promptText(), '');
	assert.deepEqual(store.draftImages(), []);
	assert.equal(store.displayError(), '');
	assert.equal(messages('draft').at(-1)?.text, '');
	assert.deepEqual(messages('draftImages').at(-1)?.images, []);
});

test('late sent acknowledgement preserves user-edited draft text while clearing sent images', async t => {
	const { state, store, messages } = mount(t, { sendAckTimeoutMs: 25 });
	state(false, 'agy', 'a', { reset: true, draft: '', draftImages: [idleImage], state: { busy: false, canImages: true } });
	store.updatePromptText('原始消息');
	client.flush();
	store.submit(false);
	const sent = messages('send')[0];
	await new Promise(resolve => setTimeout(resolve, 60));
	client.flush();
	store.updatePromptText('新的补充内容');
	client.flush();
	state(true, 'agy', 'a', { sent: sent.submission, activeTurn: 'prompt:1', state: { busy: true, canStop: true, canQueue: true, canImages: true } });
	assert.equal(store.promptText(), '新的补充内容');
	assert.deepEqual(store.draftImages(), []);
});

test('approvalReset re-enables an approval card after cancelling an input prompt', t => {
	const { receive, state, store } = mount(t);
	state(true, 'copilot', 'a', {
		approvals: [{ key: 'input:req-1', title: 'Ask', detail: 'Pick one', decisions: [{ id: 'answer', label: 'Answer' }] }],
	});
	store.decideApproval('input:req-1', 'answer');
	client.flush();
	assert.equal(store.disabledApprovals()['input:req-1'], true);
	receive({ type: 'approvalReset', key: 'input:req-1' });
	assert.equal(store.disabledApprovals()['input:req-1'], undefined);
});

test('question submissions are single-flight and rejection only unlocks the matching card', t => {
	const { receive, state, store, messages } = mount(t);
	const a = { key: 'question-a', title: 'First question', decisions: [], form: { fields: [] } };
	const b = { key: 'question-b', title: 'Second question', decisions: [], form: { fields: [] } };
	state(true, 'copilot', 'a', { approvals: [a, b] });
	const response = { action: 'accept', answers: { value: { value: false } } };
	store.submitApprovalForm(a.key, response);
	store.submitApprovalForm(a.key, response);
	store.submitApprovalForm(b.key, response);
	client.flush();
	assert.equal(messages('approve').length, 2);
	receive({ type: 'approvalReset', key: a.key, error: 'Please retry the first answer.' });
	assert.equal(store.disabledApprovals()[a.key], undefined);
	assert.equal(store.disabledApprovals()[b.key], true);
	assert.match(store.approvalErrors()[a.key], /retry/);
	store.submitApprovalForm(a.key, response);
	client.flush();
	assert.equal(messages('approve').length, 3);
	assert.equal(store.approvalErrors()[a.key], undefined);
	state(true, 'copilot', 'a', { approvals: [] });
	assert.deepEqual(store.approvalErrors(), {});
	assert.deepEqual(store.disabledApprovals(), {});
});
