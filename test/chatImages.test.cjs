const assert = require('node:assert/strict');
const { mkdtemp, mkdir, rm, symlink, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const {
	acpImageInput,
	chatImageDataUrl,
	codexImageInput,
	parseChatImages,
	readChatImageDataUrl,
	readWorktreeChatImage,
} = require('../out/chatImages');

const png = {
	mimeType: 'image/png',
	data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jLC0AAAAASUVORK5CYII=',
};

test('validates image payloads before building native model input', () => {
	const [image] = parseChatImages([{ ...png, name: 'Screenshot.png' }]);
	const url = chatImageDataUrl(png);
	assert.deepEqual(codexImageInput(image), { type: 'image', url });
	assert.deepEqual(acpImageInput(image), { type: 'image', ...png });
	assert.equal(readChatImageDataUrl(url), url);
	assert.equal(readChatImageDataUrl('https://example.com/screenshot.png'), undefined);
	assert.equal(readChatImageDataUrl('data:image/svg+xml;base64,PHN2Zz4='), undefined);
	assert.throws(() => parseChatImages([{ ...png, mimeType: 'image/jpeg' }]), /valid PNG/);
	assert.throws(() => parseChatImages([{ ...png, data: png.data + '=' }]), /valid PNG/);
	assert.equal(parseChatImages(Array.from({ length: 5 }, () => png)).length, 5);
	assert.throws(() => parseChatImages({ ...png }), /Invalid image attachment/);
});

test('previews image bytes from the current worktree only', async t => {
	const root = await mkdtemp(path.join(tmpdir(), 'worktree-chat-image-'));
	t.after(() => rm(root, { recursive: true, force: true }));
	const worktree = path.join(root, 'worktree');
	const source = path.join(worktree, 'Screenshot 1.png');
	const outside = path.join(root, 'outside.png');
	await mkdir(worktree);
	await writeFile(source, Buffer.from(png.data, 'base64'));
	await writeFile(outside, Buffer.from(png.data, 'base64'));
	await writeFile(path.join(worktree, 'text.png'), 'This file is plain text.');
	assert.equal(await readWorktreeChatImage(worktree, 'Screenshot%201.png'), chatImageDataUrl(png));
	assert.equal(await readWorktreeChatImage(worktree, '../outside.png'), undefined);
	assert.equal(await readWorktreeChatImage(worktree, 'https://example.com/outside.png'), undefined);
	assert.equal(await readWorktreeChatImage(worktree, 'text.png'), undefined);
	if (process.platform !== 'win32') {
		await symlink(outside, path.join(worktree, 'link.png'));
		assert.equal(await readWorktreeChatImage(worktree, 'link.png'), undefined);
	}
});
