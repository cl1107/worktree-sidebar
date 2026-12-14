const vscode = require('vscode');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { publisher, name: extensionName } = require('../package.json');
const { git } = require('../out/git');

const run = (name, node) => vscode.commands.executeCommand('worktreeSidebar.' + name, node);
const config = () => vscode.workspace.getConfiguration('worktreeSidebar');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate, message) {
	for (let i = 0; i < 120; i++) {
		if (await predicate()) { return; }
		await sleep(100);
	}
	assert.fail(message);
}

exports.run = async () => {
	const root = process.env.WORKTREE_TEST_ROOT;
	const extension = vscode.extensions.getExtension(publisher + '.' + extensionName);
	const { tree, view } = await extension.activate();
	const errors = [];
	const original = {};
	for (const name of ['showQuickPick', 'showInputBox', 'showWarningMessage', 'showInformationMessage', 'showErrorMessage', 'createQuickPick']) {
		original[name] = vscode.window[name];
	}
	// Drive modal choices in the test. Tree, document, terminal and workspace APIs remain real.
	vscode.window.showErrorMessage = async message => { errors.push(message); };
	const logs = [];
	const mark = text => logs.push(text);
	async function report() {
		await fs.writeFile(path.join(root, 'host-results.txt'), logs.join('\n') + '\n');
	}
	try {
		await run('refresh');
		assert.equal(tree.repositories.length, 1);
		const repo = tree.repositories[0].repo;
		const node = suffix => tree.repositories[0].worktrees.find(item => item.entry.path === path.join(root, suffix));
		assert.deepEqual(tree.repositories[0].worktrees.map(item => item.entry.main), [true, false, false]);
		assert.equal(vscode.workspace.workspaceFolders.length, 2);
		mark('Discovery/dedup from two linked roots and main checkout');

		const documents = [];
		for (const name of ['A 中文', 'B branch']) {
			const item = node(name);
			const files = await tree.getChildren(item);
			assert(!files.some(file => ['.git', 'node_modules'].includes(path.basename(file.uri.fsPath))));
			const same = files.find(file => path.basename(file.uri.fsPath) === 'same.md');
			const file = tree.getTreeItem(same);
			await vscode.commands.executeCommand(file.command.command, ...file.command.arguments);
			const editor = vscode.window.activeTextEditor;
			assert.equal(editor.document.uri.fsPath, path.join(root, name, 'same.md'));
			assert(await editor.edit(edit => edit.insert(new vscode.Position(0, 0), name + '\n')));
			assert(await editor.document.save());
			assert.equal(await fs.readFile(editor.document.uri.fsPath, 'utf8'), name + '\nbase\n');
			documents.push(editor.document);
		}
		assert.equal(documents[0].fileName.endsWith('/A 中文/same.md'), true);
		assert.equal(documents[1].fileName.endsWith('/B branch/same.md'), true);
		mark('Native editor opened and independently saved two same-name TreeItem URIs');

		const nestedRoot = path.join(root, 'main', 'nested directory');
		const nested = vscode.Uri.file(path.join(nestedRoot, 'deeper', 'same.md'));
		await fs.mkdir(path.dirname(nested.fsPath), { recursive: true });
		await fs.writeFile(nested.fsPath, 'nested\n');
		try {
			await vscode.window.showTextDocument(nested);
			await vscode.window.showTextDocument(documents[1]);
			await run('revealFile', nested);
			assert.equal(view.visible, true);
			assert.equal(view.selection[0]?.uri.fsPath, nested.fsPath);
			await run('revealFile', documents[0].uri);
			assert.equal(view.selection[0]?.uri.fsPath, documents[0].uri.fsPath);
			await run('revealFile', undefined);
			assert.equal(view.selection[0]?.uri.fsPath, documents[1].uri.fsPath);
			await run('revealFile', vscode.Uri.file(path.join(root, 'test.code-workspace')));
			assert.match(errors.pop(), /outside the worktrees/);
			await run('revealFile', vscode.Uri.file(path.join(root, 'A 中文', '.git')));
			assert.match(errors.pop(), /hidden or unavailable/);
		} finally {
			await fs.rm(nestedRoot, { recursive: true });
		}
		mark('Reveal selected a nested file outside the workspace folders and distinguished same-name files by URI');

		const watched = node('A 中文');
		tree.expand(watched);
		let changes = 0;
		const watchSubscription = tree.onDidChangeTreeData(() => changes++);
		try {
			const added = path.join(watched.location, 'external.txt');
			await fs.writeFile(added, 'external');
			await until(() => changes > 0, 'External creation did not refresh the tree');
			assert((await tree.getChildren(watched)).some(file => file.uri.fsPath === added));
			const before = changes;
			await fs.unlink(added);
			await until(() => changes > before, 'External deletion did not refresh the tree');
			assert(!(await tree.getChildren(watched)).some(file => file.uri.fsPath === added));
		} finally {
			watchSubscription.dispose();
			tree.collapse(watched);
		}
		mark('External creation and deletion refreshed an expanded directory');

		const script = path.join(root, 'probe.sh');
		await fs.writeFile(script, '#!/bin/sh\n{ pwd -P; git branch --show-current; printf "%s\\n" "$WORKTREE_HOST_MARK"; } > "$1"\nexec /bin/sleep 60\n', { mode: 0o755 });
		const markerA = path.join(root, 'probe-a');
		const markerB = path.join(root, 'probe-b');
		assert(config().get('agentPresets').some(preset => preset.id === 'freehand' && preset.executable === 'freehand'));
		assert(config().get('agentPresets').some(preset => preset.id === 'copilot' && preset.executable === 'copilot'));
		assert(config().get('agentPresets').some(preset => preset.id === 'grok' && preset.executable === 'grok'));
		await config().update('agentPresets', [{id:'probe',name:'Probe',executable:script,args:[markerA]}], vscode.ConfigurationTarget.Global);
		vscode.window.showQuickPick = async items => (await items)[0];
		await run('agent', node('A 中文'));
		await config().update('agentPresets', [{id:'probe',name:'Probe',executable:script,args:[markerB]}], vscode.ConfigurationTarget.Global);
		await run('agent', node('B branch'));
		await until(async () => (await Promise.all([markerA, markerB].map(file => fs.stat(file).catch(() => undefined)))).every(Boolean), 'Both Agent terminals must start');
		assert.equal(await fs.readFile(markerA, 'utf8'), path.join(root, 'A 中文') + '\nfeat/a\nisolated\n');
		assert.equal(await fs.readFile(markerB, 'utf8'), path.join(root, 'B branch') + '\nfeat/b\nisolated\n');
		assert.equal(vscode.window.terminals.length, 2);
		await until(() => vscode.window.tabGroups.all.flatMap(group => group.tabs)
			.filter(tab => tab.input instanceof vscode.TabInputTerminal).length === 2,
			'Both terminals should open as editor tabs');
		const a = vscode.window.terminals.find(terminal => terminal.name.includes('feat/a'));
		await run('agent', node('A 中文'));
		await until(() => vscode.window.activeTerminal === a, 'Expected existing Agent terminal to be focused');
		assert.equal(vscode.window.terminals.length, 2);
		await run('newAgent', node('A 中文'));
		assert.equal(vscode.window.terminals.length, 3);
		for (const terminal of vscode.window.terminals) { terminal.dispose(); }
		await until(() => !vscode.window.terminals.length, 'Terminals should close');
		await until(() => !tree.getTreeItem(node('A 中文')).description.includes('terminal'), 'Terminal badges should clear');
		mark('Parallel real editor terminals: correct cwd, branch, inherited env; focus/reopen/close');

		await config().update('agentPresets', [
			{ id: 'codex', name: 'Codex', executable: script, args: [markerA] },
			{ id: 'probe', name: 'Probe', executable: script, args: [markerB] },
		], vscode.ConfigurationTarget.Global);
		const aNode = node('A 中文');
		const bNode = node('B branch');
		const choose = label => {
			vscode.window.showQuickPick = async items => {
				const item = (await items).find(item => item.label === label);
				assert(item, `Expected session menu entry ${label}`);
				return item;
			};
		};
		const contextActions = [
			'Terminals and Tasks', 'New Terminal', 'Start New Agent Session', 'Run Task in Worktree',
			'Location', 'Open in New Window', 'Add to Current Workspace', 'Reveal in Finder', 'Copy Path',
			'Git', 'View Changes in Source Control', 'Pull Worktree', 'Push Worktree', 'Move Changes to Worktree…',
			'Worktree Management', 'Lock Worktree', 'Remove Worktree',
		];
		await config().update('codexInterface', 'tui', vscode.ConfigurationTarget.Global);
		await run('codex', aNode);
		const codex1 = vscode.window.terminals.find(terminal => terminal.name === 'Codex · feat/a #1');
		assert(codex1);
		choose('New Codex Session');
		await run('moreAgents', aNode);
		const codex2 = vscode.window.terminals.find(terminal => terminal.name === 'Codex · feat/a #2');
		assert(codex2);
		assert.equal(vscode.window.terminals.length, 2);

		vscode.window.showQuickPick = async items => {
			const choices = await items;
			assert.deepEqual(choices.map(choice => choice.label), [
				'Open Agent Terminals', codex2.name, codex1.name, 'New Session', 'New Codex Session', 'New Probe Session',
				...contextActions,
			]);
			return choices.find(choice => choice.label === codex1.name);
		};
		await run('moreAgents', aNode);
		await until(() => vscode.window.activeTerminal === codex1, 'Menu should focus Codex #1');

		vscode.window.showQuickPick = async items => {
			const choices = await items;
			assert.deepEqual(choices.map(choice => choice.label), ['New Session', 'New Codex Session', 'New Probe Session', ...contextActions]);
			assert.deepEqual(choices.filter(choice => choice.kind === vscode.QuickPickItemKind.Separator).map(choice => choice.label),
				['New Session', 'Terminals and Tasks', 'Location', 'Git', 'Worktree Management']);
			return choices.find(choice => choice.label === 'New Probe Session');
		};
		await run('moreAgents', bNode);
		assert(vscode.window.terminals.some(terminal => terminal.name === 'Probe · feat/b #1'));
		await run('codex', aNode);
		await until(() => vscode.window.activeTerminal === codex1, 'Codex shortcut should recall the last used matching session');
		assert.equal(vscode.window.terminals.length, 3);

		codex2.dispose();
		await until(() => !vscode.window.terminals.includes(codex2), 'Closed Agent should leave the VS Code terminal list');
		vscode.window.showQuickPick = async items => {
			const choices = await items;
			assert(!choices.some(choice => choice.label === codex2.name));
			return choices.find(choice => choice.label === 'New Codex Session');
		};
		await run('moreAgents', aNode);
		assert(vscode.window.terminals.some(terminal => terminal.name === 'Codex · feat/a #3'));
		for (const terminal of vscode.window.terminals) { terminal.dispose(); }
		await until(() => !vscode.window.terminals.length, 'Session menu terminals should close');
		vscode.window.showQuickPick = async items => (await items)[0];
		mark('Session menu starts concurrent instances, focuses an exact instance, tracks recency, and removes closed instances');

		await config().update('codexInterface', undefined, vscode.ConfigurationTarget.Global);
		assert.equal(config().get('codexInterface'), 'gui');
		const codexTabs = () => vscode.window.tabGroups.all.flatMap(group => group.tabs)
			.filter(tab => tab.input instanceof vscode.TabInputWebview && tab.label.startsWith('Codex · '));
		await run('codex', aNode);
		await run('codex', bNode);
		await until(() => codexTabs().length === 2, 'Each worktree should open a Codex editor');
		assert.equal(vscode.window.terminals.length, 0);
		assert(tree.getTreeItem(aNode).description.includes('1 Codex editor'));
		await run('codex', aNode);
		await until(() => vscode.window.tabGroups.activeTabGroup.activeTab?.label === 'Codex · feat/a #1', 'The shortcut should focus the current worktree’s editor');
		assert.equal(codexTabs().length, 2);
		const filesB = await tree.getChildren(bNode);
		await run('addToCodex', filesB.find(file => path.basename(file.uri.fsPath) === 'same.md'));
		await until(() => vscode.window.tabGroups.activeTabGroup.activeTab?.label === 'Codex · feat/b #1', 'A Worktrees file should focus its own worktree’s Codex editor');
		await run('addToCodex', documents[0].uri);
		await until(() => vscode.window.tabGroups.activeTabGroup.activeTab?.label === 'Codex · feat/a #1', 'An Explorer or editor URI should focus its own worktree’s Codex editor');
		assert.equal(codexTabs().length, 2);
		choose('New Codex Session');
		await run('moreAgents', aNode);
		await until(() => codexTabs().some(tab => tab.label === 'Codex · feat/a #2'), 'The session menu should start a new Codex editor');
		choose('Codex · feat/a #1');
		await run('moreAgents', aNode);
		await until(() => vscode.window.tabGroups.activeTabGroup.activeTab?.label === 'Codex · feat/a #1', 'The session menu should focus the selected Codex editor');
		assert.equal(codexTabs().length, 3);
		await vscode.window.tabGroups.close(codexTabs());
		await until(() => !tree.getTreeItem(aNode).description.includes('Codex editor'), 'The closed editors should clear the worktree badge');
		await config().update('codexInterface', undefined, vscode.ConfigurationTarget.Global);
		vscode.window.showQuickPick = async items => (await items)[0];
		mark('Codex GUI uses editor tabs, isolates worktree sessions, focuses existing editors, and tracks new and closed sessions');

		await config().update('agentPresets', [
			{ id: 'agy', name: 'Antigravity', executable: script, args: [markerA] },
		], vscode.ConfigurationTarget.Global);
		assert.equal(config().get('agyInterface'), 'gui');
		const agyTabs = () => vscode.window.tabGroups.all.flatMap(group => group.tabs)
			.filter(tab => tab.input instanceof vscode.TabInputWebview && tab.label.startsWith('Antigravity · '));
		await run('agy', aNode);
		await run('agy', bNode);
		await until(() => agyTabs().length === 2, 'Each worktree should open an Antigravity editor');
		assert(!vscode.window.terminals.length);
		assert(tree.getTreeItem(aNode).description.includes('1 Antigravity editor'));
		await run('agy', aNode);
		await until(() => vscode.window.tabGroups.activeTabGroup.activeTab?.label === 'Antigravity · feat/a #1',
			'The Antigravity shortcut should focus the existing editor for its worktree');
		choose('New Antigravity Session');
		await run('moreAgents', aNode);
		await until(() => agyTabs().some(tab => tab.label === 'Antigravity · feat/a #2'),
			'The session menu should open a new Antigravity editor');
		choose('Antigravity · feat/a #1');
		await run('moreAgents', aNode);
		await until(() => vscode.window.tabGroups.activeTabGroup.activeTab?.label === 'Antigravity · feat/a #1',
			'The session menu should focus the selected Antigravity editor');
		await vscode.window.tabGroups.close(agyTabs());
		await until(() => !tree.getTreeItem(aNode).description.includes('Antigravity editor'),
			'Closing Antigravity editors should clear the worktree badge');
		await config().update('agyInterface', 'tui', vscode.ConfigurationTarget.Global);
		await run('agy', aNode);
		assert(vscode.window.terminals.some(terminal => terminal.name === 'Antigravity · feat/a #1'));
		for (const terminal of vscode.window.terminals) { terminal.dispose(); }
		await until(() => !vscode.window.terminals.length, 'Antigravity terminal should close');
		await config().update('agyInterface', undefined, vscode.ConfigurationTarget.Global);
		vscode.window.showQuickPick = async items => (await items)[0];
		mark('Antigravity opens isolated editor tabs, tracks them in the session menu, and supports the terminal setting');

		await config().update('agentPresets', [
			{ id: 'freehand', name: 'Freehand', executable: script, args: [markerA] },
		], vscode.ConfigurationTarget.Global);
		assert.equal(config().get('freehandInterface'), 'web');
		const freehandTabs = () => vscode.window.tabGroups.all.flatMap(group => group.tabs)
			.filter(tab => tab.input instanceof vscode.TabInputWebview && tab.label.startsWith('Freehand · '));
		await run('freehand', aNode);
		await run('freehand', bNode);
		await until(() => freehandTabs().length === 2, 'Each worktree should open a Freehand editor');
		assert(!vscode.window.terminals.length);
		assert(tree.getTreeItem(aNode).description.includes('1 Freehand editor'));
		await run('freehand', aNode);
		await until(() => vscode.window.tabGroups.activeTabGroup.activeTab?.label === 'Freehand · feat/a #1',
			'The Freehand shortcut should focus the existing editor for its worktree');
		choose('New Freehand Session');
		await run('moreAgents', aNode);
		await until(() => freehandTabs().some(tab => tab.label === 'Freehand · feat/a #2'),
			'The session menu should open a new Freehand editor');
		choose('Freehand · feat/a #1');
		await run('moreAgents', aNode);
		await until(() => vscode.window.tabGroups.activeTabGroup.activeTab?.label === 'Freehand · feat/a #1',
			'The session menu should focus the selected Freehand editor');
		await vscode.window.tabGroups.close(freehandTabs());
		await until(() => !tree.getTreeItem(aNode).description.includes('Freehand editor'),
			'Closing Freehand editors should clear the worktree badge');
		await config().update('freehandInterface', 'tui', vscode.ConfigurationTarget.Global);
		await run('freehand', aNode);
		assert(vscode.window.terminals.some(terminal => terminal.name === 'Freehand · feat/a #1'));
		for (const terminal of vscode.window.terminals) { terminal.dispose(); }
		await until(() => !vscode.window.terminals.length, 'Freehand terminal should close');
		await config().update('freehandInterface', undefined, vscode.ConfigurationTarget.Global);
		vscode.window.showQuickPick = async items => (await items)[0];
		mark('Freehand opens isolated web editors, tracks them in the session menu, and supports the terminal setting');

		await run('copilot', aNode);
		const copilotTab = () => vscode.window.tabGroups.all.flatMap(group => group.tabs).find(tab => tab.label.startsWith('Copilot · '));
		await until(() => !!copilotTab(), 'Copilot should open an Agent Host editor');
		await vscode.window.showTextDocument(documents[0]);
		const inactiveCopilot = copilotTab();
		assert(inactiveCopilot && !inactiveCopilot.isActive, 'Copilot tab should be inactive before tab-context move');
		await vscode.commands.executeCommand(
			'worktreeSidebar.moveAgentToSidebar',
			vscode.Uri.from({ scheme: 'webview-panel', path: 'webview-panel/webview-worktreeSidebar.copilotGui-test' }),
			{ groupId: 0, editorIndex: inactiveCopilot.group.tabs.indexOf(inactiveCopilot) },
		);
		await until(() => !copilotTab(), 'Copilot should move to the secondary sidebar from tab context menu');
		assert(tree.getTreeItem(aNode).description.includes('1 Copilot chat'));
		const referenceEditor = await vscode.window.showTextDocument(documents[0]);
		referenceEditor.selection = new vscode.Selection(0, 0, 0, 2);
		await run('referenceSelection');
		await run('referenceFile');
		await run('moveAgentToEditor');
		await until(() => !!copilotTab(), 'Copilot should return to the editor');
		await run('moveAgentToSidebar');
		await until(() => !copilotTab(), 'Active Copilot should move to the secondary sidebar');
		await run('moveAgentToEditor');
		await until(() => !!copilotTab(), 'Copilot should return to the editor again');
		await vscode.window.tabGroups.close(copilotTab());
		await until(() => !tree.getTreeItem(aNode).description.includes('Copilot chat'), 'Closing Copilot should release the session');
		assert.deepEqual(errors, []);
		await config().update('guiLocation', 'sidebar', vscode.ConfigurationTarget.Global);
		await run('copilot', bNode);
		await until(() => tree.getTreeItem(bNode).description.includes('1 Copilot chat') && !copilotTab(), 'Copilot should open in the sidebar');
		await run('closeAgentView');
		await until(() => !tree.getTreeItem(bNode).description.includes('Copilot chat'), 'Closing the sidebar session should remove it');
		await config().update('guiLocation', undefined, vscode.ConfigurationTarget.Global);
		mark('Copilot GUI moves between editor and sidebar and accepts file and code references');

		if (process.env.WORKTREE_TEST_INSTALLED_CLI === '1') {
			await config().update('copilotInterface', 'tui', vscode.ConfigurationTarget.Global);
			await config().update('codexInterface', 'tui', vscode.ConfigurationTarget.Global);
			await config().update('agyInterface', 'tui', vscode.ConfigurationTarget.Global);
			await config().update('freehandInterface', 'tui', vscode.ConfigurationTarget.Global);
			for (const [id, interactiveShell] of [['codex', false], ['freehand', false], ['agy', true], ['copilot', false]]) {
				await config().update('agentPresets', [{ id, name: id, executable: id, args: ['--version'], interactiveShell }], vscode.ConfigurationTarget.Global);
				let exit;
				const close = vscode.window.onDidCloseTerminal(terminal => {
					if (terminal.name.startsWith(id + ' ·')) { exit = terminal.exitStatus; }
				});
				try {
					await run(id, node('A 中文'));
					assert.deepEqual(errors, []);
					await until(() => !!exit, id + ' did not exit after --version');
					assert.equal(exit.code, 0);
				} finally {
					close.dispose();
				}
			}
			await config().update('copilotInterface', undefined, vscode.ConfigurationTarget.Global);
			await config().update('codexInterface', undefined, vscode.ConfigurationTarget.Global);
			await config().update('agyInterface', undefined, vscode.ConfigurationTarget.Global);
			await config().update('freehandInterface', undefined, vscode.ConfigurationTarget.Global);
			mark('Direct Codex, Freehand, agy and Copilot CLI actions exited 0 from real VS Code editor terminals with --version');
		}

		const destination = path.join(root, 'Created 中文');
		let mode = 0;
		vscode.window.showQuickPick = async items => {
			const options = await items;
			return options.some(entry => entry.fresh === false) ? options[mode] : options.find(entry => entry === 'feat/manual');
		};
		vscode.window.showInputBox = async options => options.title === 'New Branch' ? 'feat/created' : destination;
		const realPicker = vscode.window.createQuickPick;
		const selectRef = ref => {
			vscode.window.createQuickPick = () => {
				const picker = realPicker();
				const show = picker.show.bind(picker);
				picker.show = () => {
					picker.activeItems = picker.items.filter(item => item.ref === ref);
					show();
					setTimeout(() => void vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem'), 200);
				};
				return picker;
			};
		};
		selectRef('refs/heads/main');
		vscode.window.showInformationMessage = async () => undefined;
		await run('create', tree.repositories[0]);
		assert.equal(node('Created 中文'), undefined);
		vscode.window.showInformationMessage = async () => 'Create Worktree';
		await run('create', tree.repositories[0]);
		assert.equal(node('Created 中文').entry.branch, 'refs/heads/feat/created');
		await git(path.join(root, 'main'), 'branch', 'feat/manual');
		mode = 1;
		const existing = path.join(root, 'Existing Branch');
		vscode.window.showInputBox = async () => existing;
		await run('create', tree.repositories[0]);
		assert.equal(node('Existing Branch').entry.branch, 'refs/heads/feat/manual');
		let occupied = '';
		vscode.window.showWarningMessage = async message => { occupied = message; return 'Show Worktree'; };
		await run('create', tree.repositories[0]);
		assert(occupied.includes(existing));
		mark('New branch from explicit ref, preview cancellation, existing branch, occupied branch location');

		vscode.window.showWarningMessage = async () => 'Remove Worktree';
		vscode.window.showInputBox = async () => 'hold';
		choose('Lock Worktree');
		await run('moreAgents', node('Created 中文'));
		assert.equal(node('Created 中文').entry.locked, 'hold');
		await run('remove', node('Created 中文'));
		assert.match(errors.pop(), /Unlock/);
		vscode.window.showQuickPick = async items => {
			const choices = await items;
			assert(!choices.some(choice => choice.label === 'Lock Worktree'));
			return choices.find(choice => choice.label === 'Unlock Worktree');
		};
		await run('moreAgents', node('Created 中文'));
		await run('remove', node('A 中文'));
		assert.match(errors.pop(), /workspace/);
		const document = await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(destination, 'same.md')));
		const editor = await vscode.window.showTextDocument(document);
		await editor.edit(edit => edit.insert(new vscode.Position(0, 0), 'unsaved'));
		await run('remove', node('Created 中文'));
		assert.match(errors.pop(), /Save or revert/);
		await vscode.commands.executeCommand('workbench.action.files.revert');
		await run('terminal', node('Created 中文'));
		await run('remove', node('Created 中文'));
		assert.match(errors.pop(), /Close the Worktrees terminals/);
		for (const terminal of vscode.window.terminals) { terminal.dispose(); }
		await until(() => !vscode.window.terminals.length, 'Terminals should close');
		await config().update('codexInterface', 'gui', vscode.ConfigurationTarget.Global);
		await run('codex', node('Created 中文'));
		await run('remove', node('Created 中文'));
		assert.match(errors.pop(), /Close the Codex editors/);
		await vscode.window.tabGroups.close(codexTabs());
		await config().update('codexInterface', undefined, vscode.ConfigurationTarget.Global);
		const untracked = path.join(destination, 'late.txt');
		vscode.window.showWarningMessage = async () => { await fs.writeFile(untracked, 'late'); return 'Remove Worktree'; };
		await run('remove', node('Created 中文'));
		assert.match(errors.pop(), /modified and untracked/);
		assert(await fs.stat(destination));
		await fs.unlink(untracked);
		vscode.window.showWarningMessage = async () => 'Remove Worktree';
		await run('remove', node('Created 中文'));
		assert.equal(node('Created 中文'), undefined);
		assert(await repo.resolve('refs/heads/feat/created'));
		mark('Removal blocked for locked, workspace root, unsaved external editor, managed terminal, Codex editor and late untracked file; clean remove retains branch');

		const detached = path.join(root, 'Detached');
		await repo.run('worktree', 'add', '--detach', '--', detached, 'HEAD');
		await run('refresh');
		assert(node('Detached').entry.detached);
		vscode.window.showQuickPick = async items => {
			const labels = (await items).map(choice => choice.label);
			assert(labels.includes('View Changes in Source Control'));
			assert(!labels.includes('Pull Worktree') && !labels.includes('Push Worktree'));
		};
		await run('moreAgents', node('Detached'));
		assert((await tree.getChildren(node('Detached'))).some(file => file.uri.fsPath.endsWith('/same.md')));
		vscode.window.showInputBox = async () => 'keep/host-test';
		await run('terminal', node('Detached'));
		assert.equal(vscode.window.terminals.length, 1);
		vscode.window.terminals[0].dispose();
		await until(() => !vscode.window.terminals.length, 'Detached terminal should close');
		await run('remove', node('Detached'));
		assert.equal(node('Detached'), undefined);
		assert.equal(await repo.resolve('refs/heads/keep/host-test'), await repo.resolve('refs/heads/main'));
		await fs.rename(existing, existing + '.offline');
		await run('refresh');
		assert.equal(node('Existing Branch').available, false);
		assert(tree.getTreeItem(node('Existing Branch')).tooltip.includes(existing));
		mark('Detached browse/terminal/preserve/remove; missing worktree still shown with path');

		const target = 'refs/heads/cleanup-target';
		const main = path.join(root, 'main');
		const candidate = path.join(root, 'Cleanup');
		const head = await repo.resolve('refs/heads/main');
		await repo.add('feat/cleanup', candidate, head, 'refs/heads/main');
		await fs.writeFile(path.join(candidate, 'change'), 'feature');
		await git(candidate, 'add', 'change');
		await git(candidate, 'commit', '-qm', 'feature');
		const featHead = await repo.resolve('refs/heads/feat/cleanup');
		await git(main, 'branch', 'cleanup-target', featHead);
		selectRef(target);
		let comparisons = 0;
		vscode.window.showQuickPick = async (items, options) => {
			assert.match(options.title, /refs\/heads\/cleanup-target @ [a-f0-9]{8}/);
			const choice = (await items).find(item => item.label === 'feat/cleanup');
			assert.equal(choice.description, 'Target contains commit');
			return comparisons++ === 0 ? choice : undefined;
		};
		vscode.window.showWarningMessage = async () => {
			await git(main, 'branch', '-f', 'cleanup-target', head);
			return 'Remove Worktree';
		};
		await run('cleanup', tree.repositories[0]);
		assert.match(errors.pop(), /comparison changed/);
		assert(await fs.stat(candidate));
		await git(main, 'branch', '-f', 'cleanup-target', featHead);
		comparisons = 0;
		vscode.window.showWarningMessage = async () => 'Remove Worktree';
		vscode.window.showQuickPick = async items => {
			const entries = await items;
			if (comparisons++ === 0) { return entries.find(item => item.label === 'feat/cleanup'); }
			assert(!entries.some(item => item.label === 'feat/cleanup'));
		};
		await run('cleanup', tree.repositories[0]);
		assert.equal(node('Cleanup'), undefined);
		assert.equal(await repo.resolve('refs/heads/feat/cleanup'), featHead);
		mark('Cleanup compares explicit target, rejects a target moved during confirmation, and removes one eligible worktree');

		const join = path.join(root, 'Join');
		await repo.add('feat/join', join, head, 'refs/heads/main');
		await run('refresh');
		await run('addFolder', node('Join'));
		await until(() => vscode.workspace.workspaceFolders.some(folder => folder.uri.fsPath === join), 'Worktree should join the workspace');
		await run('refresh');
		assert.equal(tree.repositories.length, 1);
		mark('Explicit Add to Current Workspace changes roots and keeps repository deduplicated');

		const remote = path.join(root, 'remote.git');
		await git(root, 'init', '--bare', '-q', remote);
		await git(main, 'remote', 'add', 'origin', remote);
		await run('pull', node('Join'));
		assert.match(errors.pop(), /no upstream/);
		vscode.window.showWarningMessage = async () => 'Push and Set Upstream';
		await run('push', node('Join'));
		const ref = 'refs/heads/feat/join';
		assert.equal((await git(remote, '--git-dir=.', 'rev-parse', ref)).trim(), head);
		assert.equal((await git(join, 'config', 'branch.feat/join.remote')).trim(), 'origin');
		await git(main, 'commit', '-qm', 'new remote commit', '--allow-empty');
		await git(main, 'push', 'origin', 'HEAD:' + ref);
		await fs.writeFile(path.join(join, 'untracked'), 'local');
		await run('pull', node('Join'));
		assert.match(errors.pop(), /modified and untracked/);
		assert.equal(await repo.resolve(ref), head);
		await fs.unlink(path.join(join, 'untracked'));
		await run('pull', node('Join'));
		assert.equal(await repo.resolve(ref), await repo.resolve('refs/heads/main'));
		await git(join, 'commit', '-qm', 'new local commit', '--allow-empty');
		await run('push', node('Join'));
		assert.equal((await git(remote, '--git-dir=.', 'rev-parse', ref)).trim(), await repo.resolve(ref));
		mark('Worktree commands publish, block dirty pull, fast-forward and push to a temporary local bare remote');

		await fs.writeFile(path.join(join, 'same.md'), 'staged\n');
		await git(join, 'add', 'same.md');
		await fs.writeFile(path.join(join, 'same.md'), 'working\n');
		await fs.writeFile(path.join(join, '新 file'), 'untracked\n');
		await run('refresh');
		await until(() => tree.getTreeItem(node('Join')).description.includes('2 changed') &&
			tree.getTreeItem(node('Join')).description.includes('↑0 ↓0'), 'Expected worktree changes and upstream status');

		mark('Worktree row shows change count and upstream counts');

		const taskTarget = node('Existing Branch');
		assert.equal(taskTarget.available, false);
		await fs.rename(existing + '.offline', existing);
		await run('refresh');
		await fs.writeFile(path.join(existing, 'package.json'), JSON.stringify({scripts: { test: 'node task-probe.cjs' }}));
		await fs.writeFile(path.join(existing, 'task-probe.cjs'),
			"require('node:fs').writeFileSync('task-result', process.cwd() + '|' + process.env.WORKTREE_PATH)");
		vscode.window.showQuickPick = async items => (await items).find(item => item.label === 'npm run test');
		await run('runTask', node('Existing Branch'));
		await until(() => fs.stat(path.join(existing, 'task-result')).then(() => true, () => false), 'Task did not run in the worktree outside the workspace');
		assert.equal(await fs.readFile(path.join(existing, 'task-result'), 'utf8'), existing + '|' + existing);
		mark('Native VS Code task executes an npm script in the selected worktree outside the workspace');

		await fs.mkdir(path.join(join, '.vscode'), { recursive: true });
		await fs.writeFile(path.join(join, '.vscode', 'tasks.json'), JSON.stringify({ version: '2.0.0', tasks: [
			{ label: 'Worktree native test', type: 'process', command: '/bin/sh', args: ['-c', 'pwd -P > native-result'] },
		]}));
		await until(async () => (await vscode.tasks.fetchTasks()).some(task => task.name === 'Worktree native test'),
			'VS Code did not discover the folder task');
		vscode.window.showQuickPick = async items => (await items).find(item => item.label.startsWith('Worktree native test ·'));
		await run('runTask', node('Join'));
		await until(() => fs.stat(path.join(join, 'native-result')).then(() => true, () => false), 'Configured task did not run');
		assert.equal((await fs.readFile(path.join(join, 'native-result'), 'utf8')).trim(), join);
		mark('Configured VS Code task from the selected workspace folder runs with its native scope');

		const workspaceRoots = vscode.workspace.workspaceFolders.map(folder => folder.uri.toString());
		const gitApi = (await vscode.extensions.getExtension('vscode.git').activate()).getAPI(1);
		await fs.writeFile(path.join(existing, 'same.md'), 'staged\n');
		await git(existing, 'add', 'same.md');
		await fs.writeFile(path.join(existing, 'same.md'), 'working\n');
		await run('changes', node('Existing Branch'));
		const nativeScm = gitApi.repositories.find(repository => repository.rootUri.fsPath === existing);
		assert(nativeScm);
		assert(nativeScm.state.indexChanges.some(change => change.uri.fsPath === path.join(existing, 'same.md')));
		assert(nativeScm.state.workingTreeChanges.some(change => change.uri.fsPath === path.join(existing, 'same.md')));
		assert.deepEqual(vscode.workspace.workspaceFolders.map(folder => folder.uri.toString()), workspaceRoots);
		await run('changes', node('Existing Branch'));
		assert.equal(gitApi.repositories.filter(repository => repository.rootUri.fsPath === existing).length, 1);
		mark('Native Source Control registers an external linked checkout and shows its index and working changes without adding a workspace root');

		const moveTarget = path.join(root, 'Move Destination');
		await repo.add('feat/move-host', moveTarget, await repo.resolve('refs/heads/main'), 'refs/heads/main');
		await run('refresh');
		vscode.window.showQuickPick = async items => (await items).find(item => item.description === moveTarget);
		const sourceStatus = await git(existing, 'status', '--porcelain=v1', '-z');
		vscode.window.showWarningMessage = async () => undefined;
		await run('moveChanges', node('Existing Branch'));
		assert.equal(await git(existing, 'status', '--porcelain=v1', '-z'), sourceStatus);
		assert.equal(await git(moveTarget, 'status', '--porcelain=v1', '-z'), '');

		const late = path.join(moveTarget, 'late-target');
		vscode.window.showWarningMessage = async () => { await fs.writeFile(late, 'external'); return 'Move Changes'; };
		await run('moveChanges', node('Existing Branch'));
		assert.match(errors.pop(), /target worktree must be clean/);
		assert.equal(await git(existing, 'status', '--porcelain=v1', '-z'), sourceStatus);
		await fs.unlink(late);

		vscode.window.showWarningMessage = async () => 'Move Changes';
		await run('moveChanges', node('Existing Branch'));
		assert.equal(await git(existing, 'status', '--porcelain=v1', '-z'), '');
		const targetScm = gitApi.repositories.find(repository => repository.rootUri.fsPath === moveTarget);
		assert(targetScm);
		assert(targetScm.state.indexChanges.some(change => change.uri.fsPath === path.join(moveTarget, 'same.md')));
		assert(targetScm.state.workingTreeChanges.some(change => change.uri.fsPath === path.join(moveTarget, 'same.md')));
		assert.doesNotMatch(await git(existing, 'stash', 'list'), /Worktrees move/);
		mark('Move command cancellation and dirty target are safe; confirmed move drops transfer stash and opens target SCM');

		await fs.writeFile(path.join(moveTarget, 'same.md'), 'destination search content\n');
		await fs.mkdir(path.join(moveTarget, 'node_modules'));
		await fs.writeFile(path.join(moveTarget, 'node_modules', 'hidden.js'), 'hidden');
		await fs.writeFile(path.join(existing, 'only-source.txt'), 'source only');
		assert(!vscode.workspace.workspaceFolders.some(folder => folder.uri.fsPath === moveTarget));
		vscode.window.showQuickPick = async (items, options) => {
			assert.equal(options.title, 'Find File · feat/move-host');
			const choices = await items;
			assert(!choices.some(item => item.label.includes('hidden.js') || item.label === 'only-source.txt'));
			const choice = choices.find(item => item.label === 'same.md');
			assert.equal(choice.resourceUri.fsPath, path.join(moveTarget, 'same.md'));
			assert.equal(choice.iconPath, vscode.ThemeIcon.File);
			return choice;
		};
		await run('findFile', node('Move Destination'));
		assert.equal(vscode.window.activeTextEditor.document.uri.fsPath, path.join(moveTarget, 'same.md'));
		assert.equal(vscode.window.activeTextEditor.document.getText(), 'destination search content\n');
		mark('Find File scopes the picker to an external worktree and opens the selected checkout URI');

		assert.deepEqual(errors, []);
		mark('PASS');
	} catch (error) {
		mark('FAIL: ' + error.stack);
		mark('Extension errors: ' + JSON.stringify(errors));
		throw error;
	} finally {
		Object.assign(vscode.window, original);
		await report();
	}
};
