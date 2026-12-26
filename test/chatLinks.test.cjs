const assert = require('node:assert/strict');
const { mkdir, mkdtemp, realpath, rm, symlink, writeFile } = require('node:fs/promises');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');

const vscode = {
	Uri: { file: fsPath => ({ fsPath }) },
	Position: class { constructor(line, character) { Object.assign(this, { line, character }); } },
	Range: class { constructor(start, end) { Object.assign(this, { start, end }); } },
	env: { clipboard: { writeText: async () => {} } },
	workspace: {},
	window: {},
};
const load = Module._load;
let openTranscriptLink;
let codexDeepLink;
let copySessionId;
try {
	Module._load = function (name, ...args) {
		return name === 'vscode' ? vscode : load.call(this, name, ...args);
	};
	({ openTranscriptLink } = require('../out/agentEditor'));
	({ codexDeepLink, copySessionId } = require('../out/chatActions'));
} finally {
	Module._load = load;
}

test('codexDeepLink builds codex thread deep links', () => {
	assert.equal(
		codexDeepLink('01a26e02-3ca2-7900-8412-f073d3b4b66e'),
		'codex://threads/01a26e02-3ca2-7900-8412-f073d3b4b66e',
	);
});

test('copySessionId writes session id to clipboard or informs when unavailable', async () => {
	const copied = [];
	const notices = [];
	vscode.env.clipboard.writeText = async text => copied.push(text);
	vscode.window.showInformationMessage = async text => notices.push(text);

	await copySessionId(undefined);
	assert.deepEqual(copied, []);
	assert.match(notices[0], /Start a chat first/i);

	await copySessionId('sess-12345');
	assert.deepEqual(copied, ['sess-12345']);
	assert.equal(notices[1], 'Copied session ID: sess-12345');
});

test('chat links open files in another workspace root but reject undeclared siblings and symlink escapes', async t => {
	const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'worktrees-chat-links-')));
	t.after(() => rm(root, { recursive: true, force: true }));
	const frontend = path.join(root, 'feat-bc');
	const backend = path.join(root, 'ibos_service');
	const other = path.join(root, 'other');
	await Promise.all([frontend, backend, other].map(dir => mkdir(dir)));
	const workspaceAlias = path.join(root, 'backend');
	await symlink(backend, workspaceAlias, 'dir');
	const source = path.join(backend, 'Query Logic.java');
	const outside = path.join(other, 'Other.java');
	const escape = path.join(backend, 'Escape.java');
	const relative = path.join(frontend, 'Form.vue');
	await Promise.all([source, outside, relative].map(file => writeFile(file, '// Test source')));
	await symlink(outside, escape);
	vscode.workspace.workspaceFolders = [{ uri: { scheme: 'file', fsPath: workspaceAlias } }];
	vscode.workspace.openTextDocument = async uri => ({ uri, lineCount: 50, lineAt: () => ({ text: 'abcdef' }), validatePosition: value => value });
	const opened = [];
	const warnings = [];
	vscode.window.showTextDocument = async (document, options) => opened.push([document.uri.fsPath, options.selection.start]);
	vscode.window.showWarningMessage = async message => warnings.push(message);

	await openTranscriptLink(source.replaceAll(' ', '%20') + ':24:3', frontend);
	assert.equal(warnings.length, 0);
	assert.deepEqual(opened[0], [source, new vscode.Position(23, 2)]);
	await openTranscriptLink('Form.vue#L3', frontend);
	assert.deepEqual(opened[1], [relative, new vscode.Position(2, 0)]);
	await openTranscriptLink(pathToFileURL(source).href + '#L24-L27', frontend);
	assert.deepEqual(opened[2], [source, new vscode.Position(23, 0)]);
	await openTranscriptLink(outside + ':2', frontend);
	await openTranscriptLink(pathToFileURL(outside).href + '#L2', frontend);
	await openTranscriptLink(pathToFileURL(escape).href + '#L2', frontend);
	await openTranscriptLink(pathToFileURL(source).href.replace('file://', 'file://server'), frontend);
	assert.equal(opened.length, 3);
	assert.equal(warnings.length, 3);
});
