const assert = require('node:assert/strict');
const { stat, readFile, unlink } = require('node:fs/promises');
const test = require('node:test');
const { buildHandoffPrompt, formatHandoffDocument, writeHandoffDocument } = require('../out/handoff');

function context(overrides = {}) {
	return {
		sourceAgent: 'codex', targetAgent: 'copilot', cwd: '/project', branch: 'feature/chat',
		files: [], messages: [], draft: '', ...overrides,
	};
}

test('handoff output redacts complete credentials before clipping previews', () => {
	const fake = 'ghp_' + 'a'.repeat(36);
	const privateKey = '-----BEGIN PRIVATE KEY-----\nSYNTHETIC-PLACEHOLDER\n-----END PRIVATE KEY-----';
	const data = context({
		title: 'a'.repeat(72) + ' ' + fake,
		messages: [
			{ role: 'user', text: 'b'.repeat(232) + ' ' + fake },
			{ role: 'assistant', text: 'c'.repeat(3988) + ' ' + fake },
			{ role: 'tool', text: 'd'.repeat(231) + ' ' + fake },
			{ role: 'tool', text: privateKey },
		],
	});
	const document = formatHandoffDocument(data);
	const prompt = buildHandoffPrompt(data, '/tmp/context.md');
	for (const output of [document, prompt]) {
		assert.doesNotMatch(output, /ghp_|SYNTHETIC-PLACEHOLDER/);
		assert.match(output, /feature\/chat/);
	}
	assert.match(document, /\[REDACTED_PRIVATE_KEY\]/);
});

test('handoff file preserves context and is private on POSIX', async () => {
	const filename = await writeHandoffDocument(context({ draft: 'Review the changes.' }));
	try {
		assert.match(await readFile(filename, 'utf8'), /Review the changes\./);
		if (process.platform !== 'win32') assert.equal((await stat(filename)).mode & 0o777, 0o600);
	} finally {
		await unlink(filename);
	}
});
