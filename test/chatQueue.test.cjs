const assert = require('node:assert/strict');
const test = require('node:test');
const { ChatQueue } = require('../out/chatQueue');

test('queued messages retain their own inputs while editing, reordering, and recovering a failure', () => {
	const queue = new ChatQueue();
	const first = { id: '1', text: 'First draft', input: ['file-one'] };
	const second = { id: '2', text: 'Second draft', input: ['file-two'] };
	assert.equal(queue.add(first), true);
	assert.equal(queue.add(second), true);
	assert.equal(queue.add(first), false);
	assert.equal(queue.change({ id: '1', action: 'editStart' }), true);
	assert.equal(queue.next(), undefined);
	assert.equal(queue.change({ id: '1', action: 'edit', text: 'Edited first' }), true);
	assert.equal(queue.change({ id: '2', action: 'up' }), true);
	assert.deepEqual(queue.next(), second);
	assert.deepEqual(queue.next(), { ...first, text: 'Edited first' });
	queue.fail(first);
	assert.equal(queue.next(), undefined);
	assert.equal(queue.change({ id: '1', action: 'retry' }), true);
	assert.deepEqual(queue.next(), { ...first, failed: false });
	assert.equal(queue.next(), undefined);
});

test('a saved queue waits for explicit resume after the editor restarts', () => {
	let stored = [];
	const initial = new ChatQueue([], items => { stored = items; });
	initial.add({ id: '1', text: 'Waiting message', input: ['draft attachment'] });
	const restored = new ChatQueue(stored);
	assert.equal(restored.next(), undefined);
	assert.equal(restored.change({ id: '1', action: 'retry' }), true);
	assert.deepEqual(restored.next().input, ['draft attachment']);
});
