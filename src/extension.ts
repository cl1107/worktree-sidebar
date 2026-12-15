import { CopilotGui, copilotWebviewType } from './copilotGui';
import { SessionNode, SessionTree } from './sessionTree';
import { AgentDock, AgentPanel, DockedAgentId, DockedSessionState, HistoryAgentId, SidebarWorktreeOption } from './agentPanel';
import * as path from 'node:path';
import { realpath, stat } from 'node:fs/promises';
import * as vscode from 'vscode';
import { ChatDiffs } from './chatActions';
import { ChatDrafts, readChatIdentity } from './chatDrafts';
import { AgyGui } from './agyGui';
import { CodexGui, useCodexGui } from './codexGui';
import { FreehandGui, freehandWebviewType, readFreehandPanelState, useFreehandWeb } from './freehandGui';
import { available, canonical, contains, MoveEndpoint, OccupiedBranch, remotes, Repository, RepositoryQueue, syncBranch, syncTarget, Worktree } from './git';
import { WorktreeTasks } from './worktreeActions';
import { agentCommands, Preset, Terminals } from './terminals';
import { branchName, FileNode, Node, RepoNode, WorktreeNode, WorktreeTree, worktreeName } from './tree';

interface ScmRepository {
	readonly rootUri: vscode.Uri;
	readonly ui: { readonly selected: boolean };
	status(): Promise<void>;
}

interface GitApi {
	repositories: ScmRepository[];
	openRepository(root: vscode.Uri): Promise<ScmRepository | null>;
	onDidOpenRepository: vscode.Event<unknown>;
	onDidCloseRepository: vscode.Event<unknown>;
}

type Target = { ref: string; commit: string };

export async function activate(context: vscode.ExtensionContext) {
	const log = vscode.window.createOutputChannel('Worktrees', { log: true });
	const terminals = new Terminals(context.extensionUri, () => tree.changed.fire(undefined));
	const version = String(context.extension.packageJSON.version);
	const drafts = new ChatDrafts(context.workspaceState, log);
	const chatDiffs = new ChatDiffs();
	const dock = new AgentDock(context);
	const codex: CodexGui = new CodexGui(context.extensionUri, version, log, () => tree.changed.fire(undefined),
		location => tree.activeWorktree(location)?.location, context.globalState, drafts, chatDiffs, undefined, dock);
	const agy: AgyGui = new AgyGui(context.extensionUri, version, log, () => tree.changed.fire(undefined), context.globalState, drafts, chatDiffs, undefined, dock);
	const copilot = new CopilotGui(vscode.Uri.joinPath(context.extensionUri, 'media'), dock, () => tree.changed.fire(undefined), log,
		context.globalState, location => tree.activeWorktree(location)?.location);
	const freehand = new FreehandGui(context.extensionUri, log, () => tree.changed.fire(undefined), dock);
	let gitApi: GitApi | undefined;
	const tree = new WorktreeTree(log, node => terminals.count(node), () => gitApi?.repositories.map(repo => repo.rootUri) ?? [],
		node => codex.count(node), node => agy.count(node), node => freehand.count(node), node => copilot.choices(node).length);
	const view = vscode.window.createTreeView('worktreeSidebar.tree', {
		treeDataProvider: tree,
		dragAndDropController: {
			dragMimeTypes: [],
			dropMimeTypes: [],
			handleDrag() {
				// The callback enables dragging. VS Code supplies the TreeItem resource URIs.
			},
		},
	});
	const sessions = new SessionTree(tree, dock, terminals);
	const sessionView = vscode.window.createTreeView('worktreeSidebar.sessions', { treeDataProvider: sessions });
	context.subscriptions.push(sessionView, sessions.changed,
		tree.onDidChangeTreeData(node => {
			if (!node) {
				sessions.changed.fire();
				dock.refreshLauncher();
			}
		}),
		dock.sessionChanged.event(() => sessions.changed.fire()),
	);
	async function verifyWorktreeByCwd(cwd: string): Promise<{ node: WorktreeNode; entry: Worktree } | undefined> {
		await tree.refresh();
		const node = tree.activeWorktree(cwd);
		if (!node || node.location !== cwd) {
			return undefined;
		}
		const entry = await node.parent.repo.get(node.entry.path);
		const verified = await node.parent.repo.verifyCheckout(entry);
		if (verified !== cwd) {
			return undefined;
		}
		return { node, entry };
	}
	for (const [agent, gui] of [['codex', codex], ['agy', agy]] as const) {
		const viewType = agent === 'codex' ? 'worktreeSidebar.codexGui' : 'worktreeSidebar.agyGui';
		context.subscriptions.push(vscode.window.registerWebviewPanelSerializer(viewType, {
			async deserializeWebviewPanel(panel, state: unknown) {
				try {
					const chat = readChatIdentity(state);
					if (!chat) {
						panel.dispose();
						return;
					}
					const verified = await verifyWorktreeByCwd(chat.cwd);
					if (!verified) {
						throw new Error('This chat’s worktree is unavailable or has changed.');
					}
					gui.restore(panel, chat, worktreeName(verified.entry), terminals.get(agent).executable);
				} catch (error) {
					panel.dispose();
					log.error(String(error));
					void vscode.window.showWarningMessage('Could not reopen a Worktrees chat. See the Worktrees log for details.');
				}
			},
		}));
	}
	context.subscriptions.push(vscode.window.registerWebviewPanelSerializer(freehandWebviewType, {
		async deserializeWebviewPanel(panel, state: unknown) {
			try {
				const restored = readFreehandPanelState(state);
				if (!restored) {
					panel.dispose();
					return;
				}
				const verified = await verifyWorktreeByCwd(restored.cwd);
				if (!verified) {
					throw new Error('This Freehand panel’s worktree is unavailable or has changed.');
				}
				freehand.restore(panel, restored, worktreeName(verified.entry), terminals.get('freehand').executable);
			} catch (error) {
				panel.dispose();
				log.error(String(error));
				void vscode.window.showWarningMessage('Could not reopen a Freehand editor. See the Worktrees log for details.');
			}
		},
	}));
	context.subscriptions.push(vscode.window.registerWebviewPanelSerializer(copilotWebviewType, {
		async deserializeWebviewPanel(panel, state: unknown) {
			try {
				const chat = readChatIdentity(state);
				if (!chat) {
					panel.dispose();
					return;
				}
				const verified = await verifyWorktreeByCwd(chat.cwd);
				if (!verified) {
					throw new Error('This Copilot panel’s worktree is unavailable or has changed.');
				}
				copilot.restore(panel, chat, worktreeName(verified.entry));
			} catch (error) {
				panel.dispose();
				log.error(String(error));
				void vscode.window.showWarningMessage('Could not reopen a Copilot editor. See the Worktrees log for details.');
			}
		},
	}));
	const queue = new RepositoryQueue();
	const tasks = new WorktreeTasks();
	const statusPoll = setInterval(() => {
		if (view.visible && vscode.window.state.focused) {
			tree.scheduleStatus();
		}
	}, 15000);
	context.subscriptions.push(log, terminals, codex, agy, freehand, copilot, drafts, chatDiffs, tree, view, tasks, new vscode.Disposable(() => clearInterval(statusPoll)),
		view.onDidChangeVisibility(event => { if (event.visible) { tree.scheduleStatus(); } }),
		vscode.workspace.onDidSaveTextDocument(() => tree.scheduleStatus()),
		vscode.tasks.onDidEndTask(() => tree.scheduleStatus()),
		view.onDidExpandElement(event => tree.expand(event.element)),
		view.onDidCollapseElement(event => tree.collapse(event.element)),
		vscode.window.onDidChangeActiveTextEditor(() => void tree.updateActive()),
		vscode.window.onDidChangeWindowState(state => { if (state.focused) { void tree.refresh(); } }),
		vscode.workspace.onDidChangeWorkspaceFolders(() => void tree.refresh()),
		vscode.workspace.onDidChangeConfiguration(event => {
			if (event.affectsConfiguration('worktreeSidebar.hiddenNames')) {
				tree.changed.fire(undefined);
			}
		}),
	);

	function register<T = Node>(name: string, action: (argument?: T, ...rest: unknown[]) => unknown) {
		context.subscriptions.push(vscode.commands.registerCommand('worktreeSidebar.' + name, async (argument?: T, ...rest: unknown[]) => {
			try {
				return await action(argument, ...rest);
			} catch (error) {
				log.error(String(error));
				if (await vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error), 'Show Log') === 'Show Log') {
					log.show();
				}
			}
		}));
	}

	async function pickRepo(node?: Node): Promise<RepoNode | undefined> {
		if (node?.kind === 'repo') {
			return node;
		}
		await tree.refresh();
		if (!tree.repositories.length) {
			throw new Error('Open a local Git repository or one of its worktrees.');
		}
		if (tree.repositories.length === 1) {
			return tree.repositories[0];
		}
		return (await vscode.window.showQuickPick(tree.repositories.map(repo => ({
			label: path.basename(repo.worktrees[0]?.entry.path ?? repo.repo.id),
			description: repo.worktrees[0]?.entry.path ?? repo.repo.id, repo,
		})), { placeHolder: 'Select a Git repository' }))?.repo;
	}

	async function pickWorktree(node?: Node): Promise<WorktreeNode | undefined> {
		if (node?.kind === 'worktree') {
			return node;
		}
		const repo = await pickRepo(node);
		return repo && (await vscode.window.showQuickPick(repo.worktrees.map(worktree => ({
			label: worktreeName(worktree.entry), description: worktree.entry.path, worktree,
		})), { placeHolder: 'Select a worktree' }))?.worktree;
	}

	async function refPicker(repo: Repository, key: string, title: string, current?: string): Promise<string | undefined> {
		const previous = current ?? context.globalState.get<string>(key);
		const items = (await repo.refs(true)).map(ref => ({ label: branchName(ref), description: ref, ref }));
		if (!items.length) {
			throw new Error('No local branches or remote-tracking references are available.');
		}
		return new Promise(resolve => {
			const pick = vscode.window.createQuickPick<typeof items[number]>();
			pick.title = title;
			pick.items = items;
			const initial = items.find(item => item.ref === previous);
			if (initial) {
				pick.activeItems = [initial];
			}
			pick.onDidAccept(() => {
				resolve(pick.selectedItems[0]?.ref);
				pick.hide();
			});
			pick.onDidHide(() => {
				pick.dispose();
				resolve(undefined);
			});
			pick.show();
		});
	}

	async function mutate(repo: Repository, action: () => Promise<void>): Promise<void> {
		await queue.run(repo.id, async () => {
			try {
				await action();
				log.info(`Git worktree mutation succeeded in ${repo.id}`);
			} finally {
				await tree.refresh();
			}
		});
	}

	async function reveal(repo: Repository, location: string): Promise<void> {
		const item = tree.repositories.find(node => node.repo.id === repo.id)?.worktrees.find(node => node.entry.path === location);
		if (item) {
			await view.reveal(item, { select: true, focus: true, expand: item.available });
		}
	}

	register('refresh', () => tree.refresh());
	register('log', () => log.show());
	register<unknown>('revealFile', async argument => {
		const uri = argument ?? vscode.window.activeTextEditor?.document.uri;
		if (!(uri instanceof vscode.Uri) || uri.scheme !== 'file') {
			throw new Error('Select a local file to reveal in the Worktree File Tree.');
		}
		const file = await tree.resolveFileNode(uri);
		await view.reveal(file, { select: true, focus: true });
	});
	register<SessionNode>('focusSession', async node => {
		if (!node) return;
		if (node.target instanceof AgentPanel) node.target.reveal();
		else node.target.show();
		if (view.visible) {
			await view.reveal(node.parent, { select: true, focus: false, expand: false });
		}
	});
	register<SessionNode>('dockSession', node => {
		if (node?.target instanceof AgentPanel) return dock.show(node.target);
	});
	register<SessionNode>('undockSession', node => {
		if (node?.target instanceof AgentPanel && node.target.inSidebar) node.target.move();
	});
	register<SessionNode>('closeSession', node => {
		if (node?.target instanceof AgentPanel) node.target.dispose(true);
		else node?.target.dispose();
	});
	register<unknown>('moveAgentToSidebar', (resource, context) => dock.showFromContext(resource, context));
	register('moveAgentToEditor', () => dock.current?.move());
	register('closeAgentView', () => dock.closeCurrent());
	register('newSidebarAgent', async () => {
		const worktree = await pickWorktree(undefined);
		if (!worktree) return;
		const agents = availableGuiAgents();
		if (!agents.length) {
			throw new Error('No GUI agent presets are enabled.');
		}
		const picked = agents.length === 1
			? agents[0]
			: await vscode.window.showQuickPick(agents.map(item => ({ label: item.label, id: item.id })), {
				title: `New Sidebar Session · ${worktreeName(worktree.entry)}`,
			});
		if (picked) {
			await openSession(worktree, true, terminals.get(picked.id), undefined, 'sidebar');
		}
	});
	register('resumeSidebarHistory', async () => {
		const worktree = await pickWorktree(undefined);
		if (!worktree) return;
		const agents = availableHistoryAgents();
		if (!agents.length) {
			throw new Error('No GUI agents with session history are enabled.');
		}
		const picked = agents.length === 1
			? agents[0]
			: await vscode.window.showQuickPick(agents.map(item => ({ label: `${item.label} History…`, id: item.id })), {
				title: `Resume History in Side Bar · ${worktreeName(worktree.entry)}`,
			});
		if (picked) {
			await openHistory(worktree, picked.id, 'sidebar');
		}
	});
	register('referenceFile', () => dock.reference(false, file => tree.activeWorktree(file)?.location));
	register('referenceSelection', () => dock.reference(true, file => tree.activeWorktree(file)?.location));
	register<vscode.Uri | Node>('addToCodex', async argument => {
		const uri = argument === undefined ? vscode.window.activeTextEditor?.document.uri
			: argument instanceof vscode.Uri ? argument : argument.kind === 'file' ? argument.uri : undefined;
		if (uri?.scheme !== 'file') {
			throw new Error('Select a local file to add to Codex.');
		}
		const file = await realpath(uri.fsPath);
		let node = tree.activeWorktree(file);
		if (!node) {
			await tree.refresh();
			node = tree.activeWorktree(file);
		}
		if (!node || !(await stat(file)).isFile()) {
			throw new Error('Select a file in a worktree shown in the Worktrees sidebar.');
		}
		const worktree = node;
		await queue.run(worktree.parent.repo.id, async () => {
			const entry = await worktree.parent.repo.get(worktree.entry.path);
			const location = await worktree.parent.repo.verifyCheckout(entry);
			if (!contains(location, file)) {
				throw new Error('The file is outside the selected worktree.');
			}
			await dock.open(() => codex.open({ ...worktree, entry, location }, terminals.get('codex'), false, file));
		});
	});
	register('create', async node => {
		const repoNode = await pickRepo(node);
		if (!repoNode) {
			return;
		}
		const { repo } = repoNode;
		const mode = await vscode.window.showQuickPick([
			{ label: 'Create a Branch from a Reference', fresh: true },
			{ label: 'Check Out an Existing Local Branch', fresh: false },
		]);
		if (!mode) {
			return;
		}
		const key = 'start:' + repo.id;
		const branch = mode.fresh ? await vscode.window.showInputBox({ title: 'New Branch', placeHolder: 'feat/login', ignoreFocusOut: true })
			: await vscode.window.showQuickPick((await repo.refs(false)).map(branchName), { placeHolder: 'Select an existing local branch' });
		if (branch === undefined) {
			return;
		}
		await repo.validateBranch(branch);
		try {
			const occupied = (await repo.list()).find(entry => entry.branch === 'refs/heads/' + branch);
			if (occupied) {
				throw new OccupiedBranch(occupied);
			}
			const start = mode.fresh ? await refPicker(repo, key, 'Select the Starting Reference') : undefined;
			if (mode.fresh && !start) {
				return;
			}
			const main = (await repo.list())[0];
			if (!main) {
				throw new Error('Git returned no main worktree.');
			}
			const base = await canonical(main.path);
			const location = await vscode.window.showInputBox({
				title: 'Worktree Destination',
				value: path.join(path.dirname(base), path.basename(base) + '-worktrees', branch.replaceAll('/', '-')),
				ignoreFocusOut: true,
				validateInput: async value => {
					try {
						await repo.validateAdd(branch, value, start);
						return undefined;
					} catch (error) {
						return error instanceof OccupiedBranch ? undefined : String(error);
					}
				},
			});
			if (location === undefined) {
				return;
			}
			const commit = await repo.validateAdd(branch, location, start);
			const add = 'Create Worktree';
			if (await vscode.window.showInformationMessage(add, {
				modal: true,
				detail: `${branch}\n${start ?? 'refs/heads/' + branch} @ ${commit.slice(0, 8)}\n${location}`,
			}, add) !== add) {
				return;
			}
			await mutate(repo, () => repo.add(branch, location, commit, start));
			if (start) {
				await context.globalState.update(key, start);
			}
			await reveal(repo, location);
		} catch (error) {
			if (!(error instanceof OccupiedBranch)) {
				throw error;
			}
			if (await vscode.window.showWarningMessage(error.message, 'Show Worktree') === 'Show Worktree') {
				await tree.refresh();
				await reveal(repo, error.worktree.path);
			}
		}
	});

	function isGuiPreset(preset: Preset): boolean {
		const config = vscode.workspace.getConfiguration('worktreeSidebar');
		return (preset.id === 'copilot' && config.get('copilotInterface') === 'gui')
			|| useCodexGui(preset)
			|| (preset.id === 'agy' && config.get('agyInterface') === 'gui')
			|| useFreehandWeb(preset);
	}

	function tryGetPreset(id: string): Preset | undefined {
		try {
			return terminals.get(id);
		} catch {
			return undefined;
		}
	}

	function availableGuiAgents(): { id: DockedAgentId; label: string }[] {
		const result: { id: DockedAgentId; label: string }[] = [];
		for (const id of ['codex', 'agy', 'freehand', 'copilot'] as const) {
			const preset = tryGetPreset(id);
			if (preset && isGuiPreset(preset)) {
				result.push({ id, label: preset.name });
			}
		}
		return result;
	}

	function availableHistoryAgents(): { id: HistoryAgentId; label: string }[] {
		const result: { id: HistoryAgentId; label: string }[] = [];
		const codexPreset = tryGetPreset('codex');
		if (codexPreset && useCodexGui(codexPreset)) {
			result.push({ id: 'codex', label: codexPreset.name });
		}
		const agyPreset = tryGetPreset('agy');
		if (agyPreset && vscode.workspace.getConfiguration('worktreeSidebar').get('agyInterface') === 'gui') {
			result.push({ id: 'agy', label: agyPreset.name });
		}
		const copilotPreset = tryGetPreset('copilot');
		if (copilotPreset && vscode.workspace.getConfiguration('worktreeSidebar').get('copilotInterface') === 'gui') {
			result.push({ id: 'copilot', label: copilotPreset.name });
		}
		return result;
	}

	async function openHistory(node: WorktreeNode, agent: HistoryAgentId, target?: 'sidebar' | 'editor') {
		await queue.run(node.parent.repo.id, async () => {
			const entry = await node.parent.repo.get(node.entry.path);
			const location = await node.parent.repo.verifyCheckout(entry);
			const checkout = { ...node, entry, location };
			const preset = terminals.get(agent);
			if (agent === 'codex') {
				await codex.pickHistory(checkout, preset, target);
			} else if (agent === 'copilot') {
				await copilot.pickHistory(location, worktreeName(entry), target);
			} else {
				await agy.pickHistory(checkout, preset, target);
			}
		});
	}

	async function openSession(node: WorktreeNode, fresh: boolean, preset?: Preset, folder?: vscode.Uri, target?: 'sidebar' | 'editor') {
		await queue.run(node.parent.repo.id, async () => {
			const entry = await node.parent.repo.get(node.entry.path);
			const location = await node.parent.repo.verifyCheckout(entry);
			const cwd = folder ? await canonical(folder.fsPath) : location;
			if (!contains(location, cwd) || !await available(cwd)) {
				throw new Error('The terminal directory is unavailable or outside this worktree.');
			}
			const checkout = { ...node, entry, location };
			if (preset?.id === 'copilot' && vscode.workspace.getConfiguration('worktreeSidebar').get('copilotInterface') === 'gui') {
				await dock.open(() => copilot.open(checkout, fresh), target);
			} else if (preset && useCodexGui(preset)) {
				await dock.open(() => codex.open(checkout, preset, fresh), target);
			} else if (preset?.id === 'agy' && vscode.workspace.getConfiguration('worktreeSidebar').get('agyInterface') === 'gui') {
				await dock.open(() => agy.open(checkout, preset, fresh), target);
			} else if (preset && useFreehandWeb(preset)) {
				await dock.open(() => freehand.open(checkout, preset, fresh), target);
			} else {
				await terminals.open(checkout, cwd, fresh, preset);
			}
		});
	}

	dock.setLauncher({
		async restore(sidebarView: vscode.WebviewView, state: DockedSessionState): Promise<boolean> {
			const cwd = state.agent === 'freehand' ? state.state.cwd : state.chat.cwd;
			const verified = await verifyWorktreeByCwd(cwd);
			if (!verified) {
				return false;
			}
			const branch = worktreeName(verified.entry);
			if (state.agent === 'codex') {
				codex.restore(sidebarView, state.chat, branch, terminals.get('codex').executable);
			} else if (state.agent === 'agy') {
				agy.restore(sidebarView, state.chat, branch, terminals.get('agy').executable);
			} else if (state.agent === 'freehand') {
				freehand.restore(sidebarView, state.state, branch, terminals.get('freehand').executable);
			} else {
				copilot.restore(sidebarView, state.chat, branch);
			}
			return true;
		},
		worktrees(activeFile?: string): SidebarWorktreeOption[] {
			const active = activeFile ? tree.activeWorktree(activeFile) : undefined;
			const multiRepo = tree.repositories.length > 1;
			return tree.repositories.flatMap(repo => repo.worktrees)
				.filter(node => node.available)
				.map(node => ({
					cwd: node.location,
					label: worktreeName(node.entry),
					description: multiRepo ? path.basename(path.dirname(node.parent.repo.id)) : undefined,
					selected: active?.location === node.location,
				}));
		},
		agents: availableGuiAgents,
		historyAgents: availableHistoryAgents,
		async openNew(agent: DockedAgentId, cwd: string): Promise<void> {
			const node = tree.activeWorktree(cwd);
			if (!node || node.location !== cwd) {
				throw new Error('This worktree is no longer available.');
			}
			await openSession(node, true, terminals.get(agent), undefined, 'sidebar');
		},
		async listHistory(agent, cwd, search, cursor, signal) {
			const node = tree.activeWorktree(cwd);
			if (!node || node.location !== cwd || !availableHistoryAgents().some(item => item.id === agent)) {
				throw new Error('Session history is unavailable for this worktree.');
			}
			const entry = await node.parent.repo.get(node.entry.path);
			if (await node.parent.repo.verifyCheckout(entry) !== cwd) throw new Error('The worktree directory changed.');
			signal.throwIfAborted();
			if (agent === 'copilot') return copilot.listHistory(cwd, signal);
			const preset = terminals.get(agent);
			return agent === 'codex' ? codex.listHistory(cwd, preset, search, cursor) : agy.listHistory(cwd, preset, signal);
		},
		async resumeHistory(agent, cwd, sessionId) {
			const node = tree.activeWorktree(cwd);
			if (!node || node.location !== cwd) throw new Error('This worktree is no longer available.');
			await queue.run(node.parent.repo.id, async () => {
				const entry = await node.parent.repo.get(node.entry.path);
				const location = await node.parent.repo.verifyCheckout(entry);
				if (location !== cwd) throw new Error('The worktree directory changed.');
				if (agent === 'copilot') {
					await copilot.resumeHistory(cwd, worktreeName(entry), sessionId, 'sidebar');
					return;
				}
				const gui = agent === 'codex' ? codex : agy;
				await gui.resumeHistory({ ...node, entry, location }, terminals.get(agent), sessionId, 'sidebar');
			});
		},
	});

	for (const { name, fresh, agent } of [
		{ name: 'terminal', fresh: false, agent: false }, { name: 'newTerminal', fresh: true, agent: false },
		{ name: 'agent', fresh: false, agent: true }, { name: 'newAgent', fresh: true, agent: true },
	]) {
		register(name, async node => {
			const worktree = await pickWorktree(node);
			if (worktree) {
				const preset = agent ? await terminals.pick() : undefined;
				if (!agent || preset) {
					await openSession(worktree, fresh, preset);
				}
			}
		});
	}
	for (const id of agentCommands) {
		register(id, async node => {
			const worktree = await pickWorktree(node);
			if (worktree) {
				await openSession(worktree, false, terminals.get(id));
			}
		});
	}
	register('moreAgents', async node => {
		const worktree = await pickWorktree(node);
		if (!worktree) {
			return;
		}
		const dockButton: vscode.QuickInputButton = {
			iconPath: new vscode.ThemeIcon('layout-sidebar-right'),
			tooltip: 'Open in Secondary Side Bar',
		};
		const choices = terminals.sessionChoices(
			worktree,
			[...codex.choices(worktree), ...freehand.choices(worktree), ...agy.choices(worktree), ...copilot.choices(worktree)],
			preset => openSession(worktree, true, preset),
			{
				canDock: isGuiPreset,
				start: preset => openSession(worktree, true, preset, undefined, 'sidebar'),
				button: dockButton,
			},
		);
		const historyAgents = worktree.available ? availableHistoryAgents() : [];
		if (historyAgents.length) {
			choices.push({ label: 'Resume History', kind: vscode.QuickPickItemKind.Separator });
			for (const agent of historyAgents) {
				choices.push({
					label: `Resume ${agent.label} History…`,
					buttons: [dockButton],
					run: () => openHistory(worktree, agent.id),
					runInSidebar: () => openHistory(worktree, agent.id, 'sidebar'),
				});
			}
		}
		function addActions(group: string, actions: [id: string, label: string][]): void {
			choices.push({ label: group, kind: vscode.QuickPickItemKind.Separator });
			for (const [id, label] of actions) {
				choices.push({ label, run: () => vscode.commands.executeCommand('worktreeSidebar.' + id, worktree) });
			}
		}

		if (worktree.available) {
			addActions('Terminals and Tasks', [
				['newTerminal', 'New Terminal'], ['newAgent', 'Start New Agent Session'], ['runTask', 'Run Task in Worktree'],
			]);
		}
		addActions('Location', worktree.available ? [
			['newWindow', 'Open in New Window'], ['addFolder', 'Add to Current Workspace'], ['reveal', 'Reveal in Finder'], ['copy', 'Copy Path'],
		] : [['copy', 'Copy Path']]);
		if (worktree.available) {
			const gitActions: [string, string][] = [['changes', 'View Changes in Source Control']];
			if (worktree.entry.branch) {
				gitActions.push(['pull', 'Pull Worktree'], ['push', 'Push Worktree']);
			}
			gitActions.push(['moveChanges', 'Move Changes to Worktree…']);
			addActions('Git', gitActions);
		}
		if (!worktree.entry.main) {
			const management: [string, string][] = [worktree.entry.locked === undefined
				? ['lock', 'Lock Worktree'] : ['unlock', 'Unlock Worktree']];
			if (worktree.available) {
				management.push(['remove', 'Remove Worktree']);
			}
			addActions('Worktree Management', management);
		}
		const picker = vscode.window.createQuickPick<typeof choices[number]>();
		picker.title = 'Worktree Actions · ' + worktreeName(worktree.entry);
		picker.placeholder = 'Choose a session or worktree action';
		picker.items = choices;
		const picked = await new Promise<{ item: typeof choices[number]; sidebar: boolean } | undefined>(resolve => {
			let settled = false;
			const finish = (value?: { item: typeof choices[number]; sidebar: boolean }) => {
				if (settled) return;
				settled = true;
				resolve(value);
				picker.hide();
			};
			picker.onDidAccept(() => finish(picker.selectedItems[0] ? { item: picker.selectedItems[0], sidebar: false } : undefined));
			picker.onDidTriggerItemButton(event => finish({ item: event.item, sidebar: true }));
			picker.onDidHide(() => finish(undefined));
			picker.show();
		});
		picker.dispose();
		if (picked) {
			await (picked.sidebar && picked.item.runInSidebar ? picked.item.runInSidebar() : picked.item.run?.());
		}
	});
	async function showSourceControl(location: string): Promise<void> {
		if (!gitApi) {
			throw new Error('Enable the built-in Git extension to view worktree changes in Source Control.');
		}
		const registered = await gitApi.openRepository(vscode.Uri.file(location));
		if (!registered || registered.rootUri.scheme !== 'file' || await canonical(registered.rootUri.fsPath) !== location) {
			throw new Error(`VS Code Git could not open ${location}. Check the Git output, repository exclusions and workspace trust.`);
		}
		await registered.status();
		await vscode.commands.executeCommand('workbench.view.scm');
		if (!registered.ui.selected) {
			await vscode.commands.executeCommand('workbench.scm.repositories.focus');
		}
	}

	register('findFile', async node => {
		const worktree = await pickWorktree(node);
		if (!worktree) {
			return;
		}
		const repo = worktree.parent.repo;
		const entry = await repo.get(worktree.entry.path);
		const location = await repo.verifyCheckout(entry);
		const hidden = new Set(vscode.workspace.getConfiguration('worktreeSidebar', worktree.uri).get<string[]>('hiddenNames', []));
		const items = repo.listFiles(location).then(files => files
			.filter(file => !file.split('/').some(part => hidden.has(part)))
			.map(file => ({
				label: file,
				description: '',
				iconPath: vscode.ThemeIcon.File,
				resourceUri: vscode.Uri.file(path.resolve(location, file)),
			})));
		const selected = await vscode.window.showQuickPick(items, {
			title: `Find File · ${worktreeName(entry)}`,
			placeHolder: 'Type a filename or path',
		});
		if (!selected) {
			return;
		}
		const root = await repo.verifyCheckout(await repo.get(entry.path));
		const uri = selected.resourceUri;
		const file = uri.fsPath;
		if (root !== location || !contains(root, file) || !contains(root, await canonical(file))) {
			throw new Error('The selected file is outside this worktree.');
		}
		const stat = await vscode.workspace.fs.stat(uri);
		if (!(stat.type & vscode.FileType.File)) {
			throw new Error('The selected path is no longer a file.');
		}
		await vscode.commands.executeCommand('vscode.open', uri);
	});

	register('changes', async node => {
		const worktree = await pickWorktree(node);
		if (worktree) {
			const repo = worktree.parent.repo;
			await showSourceControl(await repo.verifyCheckout(await repo.get(worktree.entry.path)));
		}
	});

	register('moveChanges', async node => {
		const worktree = await pickWorktree(node);
		if (!worktree) {
			return;
		}
		const { repo } = worktree.parent;
		const entry = await repo.get(worktree.entry.path);
		const source: MoveEndpoint = { entry, location: await repo.verifyCheckout(entry) };
		const candidates = [];
		for (const target of await repo.list()) {
			if (target.path !== entry.path && !target.bare && await available(target.path)) {
				candidates.push({ label: worktreeName(target), description: target.path, entry: target });
			}
		}
		if (!candidates.length) {
			throw new Error('Open or create another worktree in this repository first.');
		}
		const selected = await vscode.window.showQuickPick(candidates, {
			title: `Move Changes from ${worktreeName(entry)}`,
			placeHolder: 'Select the destination worktree',
			matchOnDescription: true,
		});
		if (!selected) {
			return;
		}
		const target: MoveEndpoint = { entry: selected.entry, location: await repo.verifyCheckout(selected.entry) };
		const checkEditors = async () => {
			await checkUnsaved(source.location);
			await checkUnsaved(target.location);
		};
		await checkEditors();
		await repo.checkMove(source, target);
		const confirm = 'Move Changes';
		if (await vscode.window.showWarningMessage(confirm, {
			modal: true,
			detail: [
				`From ${worktreeName(source.entry)} · ${source.location}`,
				`To ${worktreeName(target.entry)} · ${target.location}`,
				'Moves staged, unstaged and untracked changes. Ignored files stay in the source.',
				'Pause Agents or other processes writing to these directories before proceeding.',
			].join('\n'),
		}, confirm) !== confirm) {
			return;
		}
		await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Moving Worktree Changes' },
			() => mutate(repo, () => repo.moveChanges(source, target, checkEditors)));
		const message = `Moved changes to ${worktreeName(target.entry)}.`;
		log.info(`Moved worktree changes from ${source.location} to ${target.location}.`);
		try {
			await showSourceControl(target.location);
			void vscode.window.showInformationMessage(message);
		} catch (error) {
			throw new Error(`${message} Could not open Source Control. ${error instanceof Error ? error.message : String(error)}`, { cause: error });
		}
	});
	register('runTask', async node => {
		const worktree = await pickWorktree(node);
		if (worktree) {
			await tasks.run(worktree, action => queue.run(worktree.parent.repo.id, action));
		}
	});
	function fileWorktree(node: FileNode): WorktreeNode {
		let parent = node.parent;
		while (parent.kind !== 'worktree') {
			parent = parent.parent;
		}
		return parent;
	}

	for (const name of ['openFile', 'openToSide']) {
		register(name, node => {
			if (node?.kind === 'file') {
				const viewColumn = name === 'openToSide' ? vscode.ViewColumn.Beside : vscode.ViewColumn.Active;
				return vscode.commands.executeCommand('vscode.open', node.uri, { viewColumn, preview: false });
			}
		});
	}
	register('copyName', node => {
		if (node?.kind === 'file' || node?.kind === 'directory') {
			return vscode.env.clipboard.writeText(path.basename(node.uri.fsPath));
		}
	});
	register('copyRelativePath', node => {
		if (node?.kind === 'file' || node?.kind === 'directory') {
			return vscode.env.clipboard.writeText(path.relative(fileWorktree(node).uri.fsPath, node.uri.fsPath));
		}
	});
	register('folderTerminal', node => {
		if (node?.kind === 'file' || node?.kind === 'directory') {
			const folder = node.kind === 'directory' ? node.uri : node.parent.uri;
			return openSession(fileWorktree(node), true, undefined, folder);
		}
	});

	for (const name of ['newWindow', 'addFolder', 'reveal', 'copy']) {
		register(name, async node => {
			if (node?.kind === 'file' || node?.kind === 'directory') {
				if (name === 'copy') {
					return vscode.env.clipboard.writeText(node.uri.fsPath);
				}
				if (name === 'reveal') {
					return vscode.commands.executeCommand('revealFileInOS', node.uri);
				}
			}
			const worktree = await pickWorktree(node);
			if (!worktree) {
				return;
			}
			if (name === 'copy') {
				await vscode.env.clipboard.writeText(worktree.entry.path);
				return;
			}
			const location = await worktree.parent.repo.verifyCheckout(await worktree.parent.repo.get(worktree.entry.path));
			switch (name) {
				case 'newWindow': await vscode.commands.executeCommand('vscode.openFolder', worktree.uri, { forceNewWindow: true }); break;
				case 'reveal': await vscode.commands.executeCommand('revealFileInOS', worktree.uri); break;
				case 'addFolder': {
					const folders = vscode.workspace.workspaceFolders ?? [];
					const locations = await Promise.all(folders.filter(folder => folder.uri.scheme === 'file').map(folder => canonical(folder.uri.fsPath)));
					if (!locations.includes(location) &&
						!vscode.workspace.updateWorkspaceFolders(folders.length, 0, { uri: worktree.uri, name: worktreeName(worktree.entry) })) {
						throw new Error('VS Code could not update the workspace folders.');
					}
					break;
				}
			}
		});
	}

	for (const action of ['lock', 'unlock']) {
		register(action, async node => {
			if (node?.kind !== 'worktree') {
				return;
			}
			const repo = node.parent.repo;
			const reason = action === 'lock' ? await vscode.window.showInputBox({ title: 'Lock Worktree', prompt: 'Optional reason' }) : '';
			if (reason === undefined) {
				return;
			}
			await mutate(repo, async () => {
				const current = await repo.get(node.entry.path);
				if (current.main || (current.locked !== undefined) === (action === 'lock') || current.locked !== node.entry.locked) {
					throw new Error('The worktree lock state changed or this is the main checkout.');
				}
				await repo.run('worktree', action, ...(reason ? ['--reason', reason] : []), '--', current.path);
			});
		});
	}

	for (const action of ['pull', 'push'] as const) {
		register(action, async node => {
			const worktree = await pickWorktree(node);
			if (!worktree) {
				return;
			}
			const repo = worktree.parent.repo;
			const entry = await repo.get(worktree.entry.path);
			const branch = entry.branch;
			if (!branch || branch !== worktree.entry.branch) {
				throw new Error('Select a worktree with an up-to-date checked-out branch.');
			}
			const location = await repo.verifyCheckout(entry);
			let target = await syncTarget(location, branch);
			const publish = !target;
			if (!target) {
				if (action === 'pull') {
					throw new Error('This branch has no upstream. Configure one or push the branch first.');
				}
				const choices = await remotes(location);
				if (!choices.length) {
					throw new Error('Add a Git remote before pushing this branch.');
				}
				const remote = choices.length === 1 ? choices[0]
					: await vscode.window.showQuickPick(choices, { placeHolder: 'Select a remote for the new upstream' });
				if (!remote) {
					return;
				}
				target = { remote, ref: branch };
				const confirm = 'Push and Set Upstream';
				if (await vscode.window.showWarningMessage(confirm, {
					modal: true, detail: `Push ${branchName(branch)} to ${remote}/${branchName(target.ref)} and track that remote branch?`,
				}, confirm) !== confirm) {
					return;
				}
			}
			const destination = target;
			await vscode.window.withProgress({
				location: vscode.ProgressLocation.Notification,
				title: `${action === 'pull' ? 'Pulling' : 'Pushing'} ${branchName(branch)} · ${destination.remote}/${branchName(destination.ref)}`,
			}, () => mutate(repo, async () => {
				const current = await repo.get(entry.path);
				if (current.branch !== branch || await repo.verifyCheckout(current) !== location) {
					throw new Error('The worktree changed. Refresh and try again.');
				}
				if (action === 'pull') {
					await checkUnsaved(location);
					if (await repo.dirty(current)) {
						throw new Error('Commit, stash or remove modified and untracked files before pulling.');
					}
				}
				await syncBranch(location, branch, destination, action, publish);
			}));
		});
	}

	async function checkUnsaved(location: string): Promise<void> {
		for (const document of vscode.workspace.textDocuments) {
			if (document.isDirty && document.uri.scheme === 'file' &&
				(contains(location, document.uri.fsPath) || contains(location, await canonical(document.uri.fsPath)))) {
				throw new Error(`Save or revert ${document.uri.fsPath} first.`);
			}
		}
	}

	async function localRemovalCheck(location: string): Promise<void> {
		for (const folder of vscode.workspace.workspaceFolders ?? []) {
			if (folder.uri.scheme === 'file' && contains(location, await canonical(folder.uri.fsPath))) {
				throw new Error('Remove this worktree or its subfolder from the current workspace first.');
			}
		}
		await checkUnsaved(location);
		if (tasks.inDirectory(location)) {
			throw new Error('Stop the Worktrees tasks for this directory first.');
		}
		if (terminals.inDirectory(location)) {
			throw new Error('Close the Worktrees terminals for this directory first.');
		}
		if (codex.inDirectory(location)) {
			throw new Error('Close the Codex editors for this directory first.');
		}
		if (agy.inDirectory(location)) {
			throw new Error('Close the Antigravity editors for this directory first.');
		}
		if (copilot.inDirectory(location)) {
			throw new Error('Close the Copilot chats for this directory first.');
		}
		if (freehand.inDirectory(location)) {
			throw new Error('Close the Freehand editors for this directory first.');
		}
	}

	async function checkRemoval(repo: Repository, entry: Worktree): Promise<string> {
		if (entry.main || entry.bare) {
			throw new Error('The main checkout cannot be removed.');
		}
		if (entry.locked !== undefined) {
			throw new Error('Unlock this worktree before removing it.');
		}
		if (!await available(entry.path) || entry.prunable !== undefined) {
			throw new Error('Restore access to this worktree and refresh before removing it.');
		}
		if (!entry.head || (!entry.branch && !entry.detached)) {
			throw new Error('Git did not report an identifiable worktree HEAD.');
		}
		const location = await repo.verifyCheckout(entry);
		await localRemovalCheck(location);
		if (await repo.dirty(entry)) {
			throw new Error('Commit, stash or remove modified and untracked files before removing this worktree.');
		}
		return location;
	}

	async function remove(node: WorktreeNode, target?: Target): Promise<void> {
		const { repo } = node.parent;
		const original = await repo.get(node.entry.path);
		if (original.head !== node.entry.head || original.branch !== node.entry.branch || original.detached !== node.entry.detached) {
			throw new Error('The worktree changed. Refresh and review it again.');
		}
		const location = await checkRemoval(repo, original);
		const retention = original.detached ? await vscode.window.showInputBox({
			title: 'Preserve Detached HEAD', value: 'keep/worktree-' + original.head?.slice(0, 12),
			prompt: 'Create a local branch at this commit before removing the directory.',
		}) : undefined;
		if (original.detached && retention === undefined) {
			return;
		}
		if (retention !== undefined) {
			await repo.validateBranch(retention);
		}
		const label = 'Remove Worktree';
		if (await vscode.window.showWarningMessage(label, {
			modal: true,
			detail: [
				worktreeName(original), original.path,
				target && `Compare with ${target.ref} @ ${target.commit.slice(0, 8)}`,
				retention && `Create retention branch ${retention}.`,
				'Local branches will be kept. Ignored files inside this directory may be deleted. Check other windows and external processes before proceeding.',
			].filter(Boolean).join('\n'),
		}, label) !== label) {
			return;
		}
		await mutate(repo, async () => {
			const verify = async () => {
				const current = await repo.get(original.path);
				if (current.head !== original.head || current.branch !== original.branch || current.detached !== original.detached ||
					await checkRemoval(repo, current) !== location) {
					throw new Error('The worktree changed after preview. Review it and try again.');
				}
				if (target && (await repo.resolve(target.ref) !== target.commit ||
					!current.head || !await repo.included(current.head, target.commit))) {
					throw new Error('The comparison changed. Review the merged worktrees again.');
				}
			};
			await verify();
			if (retention !== undefined) {
				await repo.run('branch', '--', retention, original.head ?? '');
				await verify();
			}
			await localRemovalCheck(location);
			await repo.run('worktree', 'remove', '--', original.path);
		});
	}
	register('remove', async node => {
		const worktree = await pickWorktree(node);
		if (worktree) {
			await remove(worktree);
		}
	});

	register('cleanup', async node => {
		const repoNode = await pickRepo(node);
		if (!repoNode) {
			return;
		}
		const repo = repoNode.repo;
		const key = 'cleanup:' + repo.id;
		let ref = context.globalState.get<string>(key);
		while (true) {
			if (!ref || !(await repo.refs(true)).includes(ref)) {
				ref = await refPicker(repo, key, 'Select the Merge Target');
				if (!ref) {
					return;
				}
				await context.globalState.update(key, ref);
			}
			const commit = await repo.resolve(ref);
			const title = `Compare with ${ref} @ ${commit.slice(0, 8)}`;
			const choices: (vscode.QuickPickItem & { action?: 'target' | 'refresh' | 'remove'; worktree?: WorktreeNode })[] = [
				{ label: 'Change Comparison Target', action: 'target' },
				{ label: 'Refresh Comparison', action: 'refresh' },
			];
			await tree.refresh();
			const current = tree.repositories.find(node => node.repo.id === repo.id);
			for (const worktree of current?.worktrees ?? []) {
				const { entry } = worktree;
				let included: boolean | undefined;
				try {
					included = entry.head ? await repo.included(entry.head, commit) : undefined;
				} catch (error) {
					log.warn(String(error));
				}
				let blocked = '';
				try {
					await checkRemoval(repo, entry);
				} catch (error) {
					blocked = error instanceof Error ? error.message : String(error);
				}
				choices.push({
					label: worktreeName(entry),
					description: included === undefined ? 'Unable to determine' : included ? 'Target contains commit' : 'Target does not contain commit',
					detail: `${entry.path} · ${blocked || (entry.detached ? 'Clean · preserve Detached HEAD on removal' : 'Clean')}`,
					action: included && !blocked ? 'remove' : undefined,
					worktree,
				});
			}
			const selected = await vscode.window.showQuickPick(choices, { title, placeHolder: 'Select an eligible worktree to review removal' });
			if (!selected) {
				return;
			}
			if (selected.action === 'target') {
				const next = await refPicker(repo, key, 'Select the Merge Target', ref);
				if (next) {
					ref = next;
					await context.globalState.update(key, ref);
				}
			} else if (selected.action === 'remove' && selected.worktree) {
				await remove(selected.worktree, { ref, commit });
			}
		}
	});

	const builtin = vscode.extensions.getExtension<{ getAPI(version: 1): GitApi }>('vscode.git');
	if (builtin) {
		try {
			gitApi = (await builtin.activate()).getAPI(1);
			context.subscriptions.push(gitApi.onDidOpenRepository(() => void tree.refresh()), gitApi.onDidCloseRepository(() => void tree.refresh()));
		} catch (error) {
			log.warn(String(error));
		}
	}
	await tree.refresh();
	return { tree, view, sessions, sessionView };
}
