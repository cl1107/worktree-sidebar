const assert = require('node:assert/strict');
const test = require('node:test');
const { ChatDrafts, newChatIdentity, readChatIdentity } = require('../out/chatDrafts');

const image = {
	id: 'draft-image', name: 'Screenshot', mimeType: 'image/png',
	data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==',
};

test('a restored chat keeps its files, images, and permission after the native session ID arrives', () => {
	const values = new Map();
	const state = {
		get(key, fallback) { return values.get(key) ?? fallback; },
		async update(key, value) { value === undefined ? values.delete(key) : values.set(key, value); },
	};
	const log = { error: assert.fail };
	const chat = newChatIdentity('/tests/worktree');
	const initial = new ChatDrafts(state, log);
	initial.save('codex', chat, 'Review this file', ['src/Button.tsx'], true);
	initial.saveImages('codex', chat, [image]);
	initial.savePanelPermission('codex', chat, 'auto');

	chat.nativeId = 'session-id';
	assert.deepEqual(initial.getImages('codex', chat), [image]);
	initial.saveImages('codex', chat, [image]);
	initial.save('codex', chat, 'Review this file', ['src/Button.tsx'], true);
	initial.dispose();

	const restored = new ChatDrafts(state, log);
	assert.deepEqual(readChatIdentity({ chat }), chat);
	assert.deepEqual(restored.get('codex', chat).files, ['src/Button.tsx']);
	assert.deepEqual(restored.getImages('codex', chat), [image]);
	assert.equal(restored.panelPermission('codex', chat), 'auto');
	assert.equal(restored.get('agy', chat), undefined);
	assert.equal(restored.get('codex', { ...chat, cwd: '/tests/other' }), undefined);
	assert.equal(readChatIdentity({ chat: { ...chat, cwd: '../outside' } }), undefined);
});
