const assert = require('node:assert/strict');
const { mkdtemp, mkdir, rm, symlink, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const {
	acpImageInput,
	chatImageDataUrl,
	codexImageInput,
	MAX_CHAT_IMAGE_BYTES,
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
	assert.throws(() => parseChatImages(Array.from({ length: 5 }, () => png)), /up to 4/);
	const bytes = Buffer.alloc(MAX_CHAT_IMAGE_BYTES);
	Buffer.from(png.data, 'base64').copy(bytes);
	const large = { ...png, data: bytes.toString('base64') };
	assert.throws(() => parseChatImages([large, large, png]), /total 8 MiB/);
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
	await writeFile(path.join(worktree, 'large.png'), Buffer.alloc(MAX_CHAT_IMAGE_BYTES + 1));
	assert.equal(await readWorktreeChatImage(worktree, 'Screenshot%201.png'), chatImageDataUrl(png));
	assert.equal(await readWorktreeChatImage(worktree, '../outside.png'), undefined);
	assert.equal(await readWorktreeChatImage(worktree, 'https://example.com/outside.png'), undefined);
	assert.equal(await readWorktreeChatImage(worktree, 'text.png'), undefined);
	assert.equal(await readWorktreeChatImage(worktree, 'large.png'), undefined);
	if (process.platform !== 'win32') {
		await symlink(outside, path.join(worktree, 'link.png'));
		assert.equal(await readWorktreeChatImage(worktree, 'link.png'), undefined);
	}
});
