import { AgentManager } from './agentManager';
import { connectCopilot, CopilotGui, copilotWebviewType } from './copilotGui';
import { copilotPermissionPicker } from './copilotOptions';
import { CopilotHomeCatalog } from './homeModelCatalog';
import { codexPermissionPicker } from './chatComposer';
import { HistoryGroupNode, SessionNode, SessionTree } from './sessionTree';
import {
	AgentDock,
	AgentPanel,
	DockedSessionState,
	readDockedSessionState,
	SidebarRecentItem,
	SidebarWorktreeOption,
} from './agentPanel';
import * as path from 'node:path';
import { realpath, stat } from 'node:fs/promises';
import * as vscode from 'vscode';
import { ChatDiffs, pickChatName } from './chatActions';
import { ChatDrafts, DraftImage, readChatIdentity } from './chatDrafts';
import { AgyGui } from './agyGui';
import { CodexGui, useCodexGui } from './codexGui';
import { FreehandGui, freehandWebviewType, readFreehandPanelState, useFreehandWeb } from './freehandGui';
import { available, canonical, contains, MoveEndpoint, OccupiedBranch, remotes, Repository, RepositoryQueue, syncBranch, syncTarget, Worktree } from './git';
import { agentDisplayName, ArchivedSessions, CHAT_AGENTS, ChatAgent, relativeHistoryTime } from './sessionHistory';
import { exportSessionToMarkdown, SessionExportData } from './sessionExport';
import { ConcurrencyLimiter, SessionManager, SessionSummary } from './sessionManager';
import { SessionNamer } from './sessionNaming';
import { UnifiedGui, unifiedWebviewType } from './unifiedGui';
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
	const archivedSessions = new ArchivedSessions(context.globalState);
	const sessionNamer = new SessionNamer(context.secrets, log);
	const chatDiffs = new ChatDiffs();
	const media = vscode.Uri.joinPath(context.extensionUri, 'media');
	const dock = new AgentDock(context, media);
	const agentManager = new AgentManager(media, terminals, () => { tree.changed.fire(undefined); dock.refreshLauncher(); });
	context.subscriptions.push(agentManager);
	const codex: CodexGui = new CodexGui(context.extensionUri, version, log, () => tree.changed.fire(undefined),
		location => tree.activeWorktree(location)?.location, context.globalState, drafts, chatDiffs, undefined, dock);
	const agy: AgyGui = new AgyGui(context.extensionUri, version, log, () => tree.changed.fire(undefined), context.globalState, drafts, chatDiffs, undefined, dock);
	const copilot = new CopilotGui(media, dock, () => tree.changed.fire(undefined), log,
		context.globalState, location => tree.activeWorktree(location)?.location);
	const copilotHomeCatalog = new CopilotHomeCatalog(connectCopilot);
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
	const queue = new RepositoryQueue();
	let sessionManager!: SessionManager;
	async function openNewWorktreeChat(agent: ChatAgent, cwd: string, target?: 'sidebar' | 'editor'): Promise<void> {
		const node = tree.activeWorktree(cwd);
		if (!node || node.location !== cwd) {
			throw new Error('This worktree is no longer available.');
		}
		await queue.run(node.parent.repo.id, async () => {
			const { entry, location } = await verifyCheckoutNode(node);
			await unified.open(location, worktreeName(entry), { agent, target });
		});
	}
	const unified = new UnifiedGui(
		context.extensionUri,
		dock,
		codex,
		agy,
		copilot,
		agent => terminals.get(agent).executable,
		async (cwd, target, branch) => {
			if (target === 'sidebar') return dock.history(cwd);
			await sessionManager.pickSessionSearch({
				cwd,
				title: `Sessions · ${branch}`,
			});
		},
		() => tree.changed.fire(undefined),
		log,
		openNewWorktreeChat,
	);
	async function verifyCheckoutNode(node: WorktreeNode): Promise<{ node: WorktreeNode; entry: Worktree; location: string }> {
		const entry = await node.parent.repo.get(node.entry.path);
		const location = await node.parent.repo.verifyCheckout(entry);
		return { node: { ...node, entry, location }, entry, location };
	}
	async function verifyCwdForHistory(cwd: string): Promise<WorktreeNode> {
		const node = tree.activeWorktree(cwd);
		if (!node || node.location !== cwd) {
			throw new Error('This worktree is no longer available.');
		}
		const entry = await node.parent.repo.get(node.entry.path);
		if (await node.parent.repo.verifyCheckout(entry) !== cwd) {
			throw new Error('The worktree directory changed.');
		}
		return { ...node, entry, location: cwd };
	}
	async function generateTitleForSummary(summary: SessionSummary): Promise<string | undefined> {
		if (summary.agent === 'terminal' || summary.agent === 'freehand') {
			void vscode.window.showInformationMessage('AI title generation is available for Codex, Antigravity, and Copilot sessions.');
			return undefined;
		}
		if (summary.panel) {
			const active = unified.findByPanel(summary.panel);
			if (active) {
				return active.generateTitleNow();
			}
			if (summary.agent === 'codex' && summary.nativeId) {
				const openCodex = codex.findSessionByThread(summary.cwd, summary.nativeId);
				if (openCodex) {
					return openCodex.generateTitleNow();
				}
			}
		}
		if (!summary.nativeId) {
			void vscode.window.showInformationMessage('Send a message first to generate a session title.');
			return undefined;
		}
		const sessionId = summary.nativeId;
		return vscode.window.withProgress(
			{ location: vscode.ProgressLocation.Notification, title: 'Generating session title…', cancellable: true },
			async (_progress, token) => {
				const controller = new AbortController();
				const sub = token.onCancellationRequested(() => controller.abort());
				try {
					if (summary.agent === 'codex') {
						await verifyCwdForHistory(summary.cwd);
						const preset = terminals.get('codex');
						const sample = await codex.readThreadSample(summary.cwd, preset, sessionId);
						const result = await sessionNamer.generateTitle({
							userMessage: sample.userMessage,
							assistantReply: sample.assistantReply,
							branch: summary.worktreeLabel,
							fallbackPreview: sample.preview ?? summary.rawPreview ?? summary.title,
						}, { signal: controller.signal });
						if (result.title) {
							await codex.renameThread(summary.cwd, preset, sessionId, result.title);
							return result.title;
						}
						return undefined;
					}
					const result = await sessionNamer.generateTitle({
						userMessage: summary.rawPreview ?? summary.title,
						branch: summary.worktreeLabel,
						fallbackPreview: summary.title,
					}, { signal: controller.signal });
					if (result.title) {
						if (summary.agent === 'agy') {
							await agy.renameSessionTitle(summary.cwd, sessionId, result.title);
						} else if (summary.agent === 'copilot') {
							await copilot.renameSessionTitle(summary.cwd, sessionId, result.title);
						}
						return result.title;
					}
					return undefined;
				} finally {
					sub.dispose();
				}
			},
		);
	}

	async function renameSummaryInteractive(summary: SessionSummary): Promise<void> {
		if (summary.agent === 'terminal' || summary.agent === 'freehand') {
			return;
		}
		if (summary.panel) {
			const active = unified.findByPanel(summary.panel);
			if (active) {
				await active.renameInteractive();
				return;
			}
		}
		if (!summary.nativeId) {
			return;
		}
		const cts = new vscode.CancellationTokenSource();
		try {
			const name = await pickChatName(summary.title, cts.token);
			if (!name) return;
			if (summary.agent === 'codex') {
				await verifyCwdForHistory(summary.cwd);
				await codex.renameThread(summary.cwd, terminals.get('codex'), summary.nativeId, name);
			} else if (summary.agent === 'agy') {
				await agy.renameSessionTitle(summary.cwd, summary.nativeId, name);
			} else if (summary.agent === 'copilot') {
				await copilot.renameSessionTitle(summary.cwd, summary.nativeId, name);
			}
		} finally {
			cts.dispose();
		}
	}

	async function loadSessionExportData(summary: SessionSummary): Promise<SessionExportData | undefined> {
		if (summary.agent === 'terminal' || summary.agent === 'freehand') {
			void vscode.window.showInformationMessage('Export to Markdown is available for Codex, Antigravity, and Copilot sessions.');
			return undefined;
		}
		if (summary.panel) {
			const active = unified.findByPanel(summary.panel);
			if (active) {
				return active.exportSessionData();
			}
			if (summary.agent === 'codex' && summary.nativeId) {
				const openCodex = codex.findSessionByThread(summary.cwd, summary.nativeId);
				if (openCodex) {
					return openCodex.exportSessionData();
				}
			}
		}
		if (!summary.nativeId) {
			void vscode.window.showInformationMessage('Send a message first to export this session.');
			return undefined;
		}
		await verifyCwdForHistory(summary.cwd);
		const branch = summary.worktreeLabel || path.basename(summary.cwd);
		if (summary.agent === 'codex') {
			return codex.readFullThread(summary.cwd, branch, terminals.get('codex'), summary.nativeId, summary.title);
		}
		if (summary.agent === 'agy') {
			return agy.readHistorySession(summary.cwd, branch, terminals.get('agy'), summary.nativeId, summary.title);
		}
		return copilot.readHistorySession(summary.cwd, branch, summary.nativeId, summary.title);
	}

	async function exportSessionMarkdown(node?: SessionNode): Promise<void> {
		let summary = node?.summary;
		if (!summary) {
			const exportable = sessionManager.activeSessions()
				.filter(item => item.agent === 'codex' || item.agent === 'agy' || item.agent === 'copilot');
			if (!exportable.length) {
				void vscode.window.showInformationMessage('No active Codex, Antigravity, or Copilot session to export.');
				return;
			}
			const currentPanel = dock.current;
			const focused = (currentPanel && exportable.find(item => item.panel === currentPanel))
				?? (exportable.length === 1 ? exportable[0] : undefined);
			if (focused) {
				summary = focused;
			} else {
				const picked = await vscode.window.showQuickPick(
					exportable.map(item => ({
						label: item.title,
						description: `${agentDisplayName(item.agent)} · ${item.worktreeLabel}`,
						summary: item,
					})),
					{ title: 'Export Session to Markdown', placeHolder: 'Choose a session to export' },
				);
				summary = picked?.summary;
			}
		}
		if (!summary) return;
		const target = summary;
		await exportSessionToMarkdown(() => loadSessionExportData(target));
	}

	function summaryFromRef(ref: { agent: ChatAgent; cwd: string; nativeId: string; title?: string; archived?: boolean }): SessionSummary {
		const active = sessionManager.activeSessions(ref.cwd).find(
			item => item.agent === ref.agent && item.nativeId === ref.nativeId,
		);
		if (active) {
			return active;
		}
		return {
			id: `${ref.agent}\0${ref.cwd}\0${ref.nativeId}`,
			cwd: ref.cwd,
			worktreeLabel: sessionManager.worktreeLabel(ref.cwd),
			agent: ref.agent,
			nativeId: ref.nativeId,
			title: ref.title || ref.nativeId,
			state: 'history',
			archived: ref.archived,
			working: false,
			waitingApproval: false,
			unread: false,
		};
	}

	async function archiveSummary(summary: SessionSummary): Promise<boolean> {
		if (summary.agent === 'terminal' || summary.agent === 'freehand') {
			void vscode.window.showInformationMessage('Archiving is available for Codex, Antigravity, and Copilot sessions.');
			return false;
		}
		if (!summary.nativeId) {
			void vscode.window.showInformationMessage('This session has no saved history yet. Close it instead.');
			return false;
		}
		if (summary.working || summary.waitingApproval) {
			const confirm = 'Archive Session';
			if (await vscode.window.showWarningMessage(
				confirm,
				{
					modal: true,
					detail: `${summary.title}\n${agentDisplayName(summary.agent)} · ${summary.worktreeLabel}\nThis session is currently active. Close and archive it?`,
				},
				confirm,
			) !== confirm) {
				return false;
			}
		}
		const sessionId = summary.nativeId;
		if (summary.agent === 'codex') {
			await verifyCwdForHistory(summary.cwd);
			await codex.archiveThread(summary.cwd, terminals.get('codex'), sessionId);
		} else if (summary.agent === 'agy') {
			agy.closeSessionById(summary.cwd, sessionId);
			await archivedSessions.archive('agy', summary.cwd, sessionId);
		} else {
			const nativeOk = await copilot.setSessionArchived(summary.cwd, sessionId, true);
			if (!nativeOk) {
				await archivedSessions.archive('copilot', summary.cwd, sessionId);
			}
		}
		sessionManager.invalidateHistory(summary.cwd, summary.agent);
		dock.refreshLauncher();
		void vscode.window.showInformationMessage(`Archived "${summary.title}".`, 'Undo').then(choice => {
			if (choice === 'Undo') {
				void unarchiveSummary({ ...summary, state: 'history', archived: true, panel: undefined }, { silent: true }).catch(error => {
					log.error(String(error));
					void vscode.window.showErrorMessage(`Could not undo archive: ${error instanceof Error ? error.message : String(error)}`);
				});
			}
		});
		return true;
	}

	async function unarchiveSummary(summary: SessionSummary, options?: { silent?: boolean }): Promise<boolean> {
		if (summary.agent === 'terminal' || summary.agent === 'freehand' || !summary.nativeId) {
			return false;
		}
		const sessionId = summary.nativeId;
		if (summary.agent === 'codex') {
			await verifyCwdForHistory(summary.cwd);
			await codex.unarchiveThread(summary.cwd, terminals.get('codex'), sessionId);
		} else if (summary.agent === 'agy') {
			await archivedSessions.unarchive('agy', summary.cwd, sessionId);
		} else {
			await archivedSessions.unarchive('copilot', summary.cwd, sessionId);
			await copilot.setSessionArchived(summary.cwd, sessionId, false);
		}
		sessionManager.invalidateHistory(summary.cwd, summary.agent);
		dock.refreshLauncher();
		if (!options?.silent) {
			void vscode.window.showInformationMessage(`Unarchived "${summary.title}".`);
		}
		return true;
	}

	async function deleteSummary(summary: SessionSummary): Promise<boolean> {
		if (summary.agent === 'terminal' || summary.agent === 'freehand') {
			void vscode.window.showInformationMessage('Deleting history is available for Codex, Antigravity, and Copilot sessions.');
			return false;
		}
		if (!summary.nativeId) {
			void vscode.window.showInformationMessage('This session has no saved history yet. Close it instead.');
			return false;
		}
		const confirm = 'Delete Session';
		const detailLines = [
			summary.title,
			`${agentDisplayName(summary.agent)} · ${summary.worktreeLabel}`,
			summary.state === 'active'
				? 'This active session will be closed and its conversation history permanently deleted. This cannot be undone.'
				: 'Permanently delete this session and its conversation history? This cannot be undone.',
		];
		if (await vscode.window.showWarningMessage(confirm, { modal: true, detail: detailLines.join('\n') }, confirm) !== confirm) {
			return false;
		}
		const sessionId = summary.nativeId;
		if (summary.agent === 'codex') {
			await verifyCwdForHistory(summary.cwd);
			await codex.deleteThread(summary.cwd, terminals.get('codex'), sessionId);
		} else if (summary.agent === 'agy') {
			await verifyCwdForHistory(summary.cwd);
			await agy.deleteSession(summary.cwd, terminals.get('agy'), sessionId);
			await archivedSessions.remove('agy', summary.cwd, sessionId);
		} else {
			await copilot.deleteSession(summary.cwd, sessionId);
			await archivedSessions.remove('copilot', summary.cwd, sessionId);
		}
		sessionManager.invalidateHistory(summary.cwd, summary.agent);
		dock.refreshLauncher();
		void vscode.window.showInformationMessage(`Deleted "${summary.title}".`);
		return true;
	}

	async function pickManageableActiveSession(title: string): Promise<SessionSummary | undefined> {
		const manageable = sessionManager.activeSessions()
			.filter(item => (item.agent === 'codex' || item.agent === 'agy' || item.agent === 'copilot') && Boolean(item.nativeId));
		if (!manageable.length) {
			void vscode.window.showInformationMessage('No saved active Codex, Antigravity, or Copilot session found.');
			return undefined;
		}
		const currentPanel = dock.current;
		const focused = (currentPanel && manageable.find(item => item.panel === currentPanel))
			?? (manageable.length === 1 ? manageable[0] : undefined);
		if (focused) {
			return focused;
		}
		const picked = await vscode.window.showQuickPick(
			manageable.map(item => ({
				label: item.title,
				description: `${agentDisplayName(item.agent)} · ${item.worktreeLabel}`,
				summary: item,
			})),
			{ title, placeHolder: 'Choose a session' },
		);
		return picked?.summary;
	}

	async function backfillCodexHistoryTitles(scopeCwd?: string): Promise<void> {
		const availableWorktrees = tree.repositories.flatMap(repo => repo.worktrees).filter(node => node.available);
		let targets: WorktreeNode[];
		if (scopeCwd) {
			const found = availableWorktrees.find(node => node.location === scopeCwd);
			targets = found ? [found] : [];
		} else if (availableWorktrees.length <= 1) {
			targets = availableWorktrees;
		} else {
			const picked = await vscode.window.showQuickPick([
				{
					label: `All Worktrees (${availableWorktrees.length})`,
					description: 'Scan unnamed Codex history across every worktree',
					nodes: availableWorktrees,
				},
				...availableWorktrees.map(node => ({
					label: worktreeName(node.entry),
					description: node.location,
					nodes: [node],
				})),
			], {
				title: 'Generate Titles for Unnamed Codex History',
				placeHolder: 'Choose which worktree(s) to scan',
			});
			if (!picked) {
				return;
			}
			targets = picked.nodes;
		}
		if (!targets.length) {
			void vscode.window.showInformationMessage('No available worktrees found.');
			return;
		}

		const preset = terminals.get('codex');
		const summary = await vscode.window.withProgress(
			{
				location: vscode.ProgressLocation.Notification,
				title: 'Generating Codex session titles',
				cancellable: true,
			},
			async (progress, token) => {
				const controller = new AbortController();
				const sub = token.onCancellationRequested(() => controller.abort());
				try {
					progress.report({ message: 'Scanning Codex history…' });
					const unnamed: { cwd: string; branch: string; sessionId: string; rawPreview?: string }[] = [];
					const seen = new Set<string>();
					for (const node of targets) {
						if (controller.signal.aborted) break;
						try {
							await verifyCwdForHistory(node.location);
							const entries = await codex.listAllHistory(node.location, preset, 10, controller.signal);
							const branch = worktreeName(node.entry);
							for (const entry of entries) {
								if (!entry.hasNativeName && !seen.has(entry.sessionId)) {
									seen.add(entry.sessionId);
									unnamed.push({
										cwd: node.location,
										branch,
										sessionId: entry.sessionId,
										rawPreview: entry.rawPreview,
									});
								}
							}
						} catch (error) {
							if (!controller.signal.aborted) {
								log.warn(`Backfill scan failed (${node.location}): ${String(error)}`);
							}
						}
					}

					if (!unnamed.length) {
						return { total: 0, renamed: 0, failed: 0, cancelled: controller.signal.aborted };
					}

					const limiter = new ConcurrencyLimiter(3);
					let processed = 0;
					let renamed = 0;
					let failed = 0;
					const stepIncrement = 100 / unnamed.length;

					await Promise.all(unnamed.map(item => limiter.run(async () => {
						if (controller.signal.aborted) return;
						try {
							const sample = await codex.readThreadSample(item.cwd, preset, item.sessionId);
							if (controller.signal.aborted) return;
							if (sample.name?.trim()) {
								return;
							}
							const result = await sessionNamer.generateTitle({
								userMessage: sample.userMessage,
								assistantReply: sample.assistantReply,
								branch: item.branch,
								fallbackPreview: sample.preview ?? item.rawPreview,
							}, { signal: controller.signal });
							if (controller.signal.aborted) return;
							if (result.title) {
								await codex.renameThread(item.cwd, preset, item.sessionId, result.title);
								renamed++;
								progress.report({
									increment: stepIncrement,
									message: `${++processed}/${unnamed.length} · ${result.title}`,
								});
								return;
							}
							failed++;
						} catch (error) {
							if (!controller.signal.aborted) {
								failed++;
								log.warn(`Backfill failed for Codex thread ${item.sessionId}: ${String(error)}`);
							}
						}
						if (!controller.signal.aborted) {
							progress.report({
								increment: stepIncrement,
								message: `${++processed}/${unnamed.length}`,
							});
						}
					})));

					return { total: unnamed.length, renamed, failed, cancelled: controller.signal.aborted };
				} finally {
					sub.dispose();
				}
			},
		);

		sessionManager.invalidateHistory(scopeCwd, 'codex');
		dock.refreshLauncher();

		if (summary.total === 0) {
			void vscode.window.showInformationMessage('All Codex history sessions already have titles.');
		} else if (summary.cancelled) {
			void vscode.window.showInformationMessage(`Cancelled after generating titles for ${summary.renamed}/${summary.total} Codex sessions.`);
		} else if (summary.failed > 0) {
			void vscode.window.showInformationMessage(`Generated titles for ${summary.renamed}/${summary.total} Codex sessions (${summary.failed} skipped).`);
		} else {
			void vscode.window.showInformationMessage(`Generated titles for ${summary.renamed} Codex history sessions.`);
		}
	}

	sessionManager = new SessionManager(
		context.extensionUri,
		dock,
		terminals,
		{
			listCodex: async (cwd, search, cursor, _signal, archived) => {
				await verifyCwdForHistory(cwd);
				return codex.listHistory(cwd, terminals.get('codex'), search, cursor, archived);
			},
			listAgy: async (cwd, signal) => {
				await verifyCwdForHistory(cwd);
				return agy.listHistory(cwd, terminals.get('agy'), signal);
			},
			listAgyAll: signal => agy.listAllHistory(terminals.get('agy'), signal),
			listCopilotAll: signal => copilot.listAllHistory(signal),
		},
		{
			worktrees: () => tree.repositories.flatMap(repo => repo.worktrees),
			resume: async (agent, cwd, sessionId, target) => {
				const node = tree.activeWorktree(cwd);
				if (!node || node.location !== cwd) {
					throw new Error('This worktree is no longer available.');
				}
				await queue.run(node.parent.repo.id, async () => {
					const { entry, location } = await verifyCheckoutNode(node);
					if (location !== cwd) {
						throw new Error('The worktree directory changed.');
					}
					const editor = !target ? dock.activeEditor(unifiedWebviewType) : undefined;
					await unified.open(location, worktreeName(entry), {
						agent,
						nativeId: sessionId,
						reuseEditor: editor,
						target: target ?? (editor ? 'editor' : dock.current?.visible ? 'sidebar' : undefined),
					});
				});
			},
			openNew: openNewWorktreeChat,
			generateTitle: generateTitleForSummary,
			backfillCodexTitles: backfillCodexHistoryTitles,
			archiveSession: archiveSummary,
			unarchiveSession: unarchiveSummary,
			deleteSession: deleteSummary,
		},
		log,
		archivedSessions,
	);
	codex.setNamer(sessionNamer, cwd => sessionManager.invalidateHistory(cwd, 'codex'));
	agy.setNamer(sessionNamer, cwd => sessionManager.invalidateHistory(cwd, 'agy'));
	copilot.setNaming(drafts, sessionNamer, cwd => sessionManager.invalidateHistory(cwd, 'copilot'));
	const sessions = new SessionTree(tree, sessionManager, context.workspaceState);
	const sessionView = vscode.window.createTreeView('worktreeSidebar.sessions', { treeDataProvider: sessions });
	sessionView.description = sessions.filterBadge();
	context.subscriptions.push(sessionView, sessions.changed, sessionManager, unified,
		tree.onDidChangeTreeData(node => {
			if (!node) {
				sessions.changed.fire(undefined);
				dock.refreshLauncher();
			}
		}),
		sessionManager.onDidChange(() => {
			sessionView.description = sessions.filterBadge();
			sessions.changed.fire(undefined);
			dock.refreshLauncher();
		}),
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
	context.subscriptions.push(vscode.window.registerWebviewPanelSerializer(unifiedWebviewType, {
		async deserializeWebviewPanel(panel, state: unknown) {
			try {
				const saved = readDockedSessionState(state);
				if (!saved || saved.agent === 'freehand') {
					panel.dispose();
					return;
				}
				const verified = await verifyWorktreeByCwd(saved.chat.cwd);
				if (!verified) {
					throw new Error('This chat’s worktree is unavailable or has changed.');
				}
				unified.restore(panel, saved.agent, saved.chat, worktreeName(verified.entry));
			} catch (error) {
				panel.dispose();
				log.error(String(error));
				void vscode.window.showWarningMessage('Could not reopen a Worktrees chat. See the Worktrees log for details.');
			}
		},
	}));
	for (const [agent, viewType] of [
		['codex', 'worktreeSidebar.codexGui'],
		['agy', 'worktreeSidebar.agyGui'],
		['copilot', copilotWebviewType],
	] as const) {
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
					unified.restore(panel, agent, chat, worktreeName(verified.entry));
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
		if (!node?.summary) return;
		await sessionManager.focusSession(node.summary);
		if (view.visible) {
			await view.reveal(node.parent, { select: true, focus: false, expand: false });
		}
	});
	register<SessionNode>('dockSession', node => {
		if (node?.summary?.panel) return dock.show(node.summary.panel);
	});
	register<SessionNode>('undockSession', node => {
		if (node?.summary?.panel?.inSidebar) node.summary.panel.move();
	});
	for (const [command, target] of [['dockHistorySession', 'sidebar'], ['editorHistorySession', 'editor']] as const) {
		register<SessionNode | { historyItemId: string }>(command, async node => {
			if (!node) return;
			if ('historyItemId' in node) return dock.openHistoryItem(node.historyItemId, target);
			if (node.summary) await sessionManager.focusSession(node.summary, target);
		});
	}
	register<SessionNode>('closeSession', node => {
		if (node?.summary?.panel) node.summary.panel.dispose(true);
		else if (node?.summary?.terminal) node.summary.terminal.dispose();
	});
	type SessionActionArg = SessionNode | { historyItemId: string } | { agent: ChatAgent; cwd: string; nativeId: string; title?: string; archived?: boolean };
	register<SessionActionArg>('archiveSession', async node => {
		if (node && 'historyItemId' in node) {
			await dock.mutateHistoryItem(node.historyItemId, 'archive');
			return;
		}
		const summary = node && 'summary' in node
			? node.summary
			: node && 'nativeId' in node
				? summaryFromRef(node)
				: await pickManageableActiveSession('Archive Session');
		if (summary) await archiveSummary(summary);
	});
	register<SessionActionArg>('unarchiveSession', async node => {
		if (node && 'historyItemId' in node) {
			await dock.mutateHistoryItem(node.historyItemId, 'unarchive');
			return;
		}
		const summary = node && 'summary' in node
			? node.summary
			: node && 'nativeId' in node
				? summaryFromRef({ ...node, archived: true })
				: undefined;
		if (summary) await unarchiveSummary(summary);
	});
	register<SessionActionArg>('deleteSession', async node => {
		if (node && 'historyItemId' in node) {
			await dock.mutateHistoryItem(node.historyItemId, 'delete');
			return;
		}
		const summary = node && 'summary' in node
			? node.summary
			: node && 'nativeId' in node
				? summaryFromRef(node)
				: await pickManageableActiveSession('Delete Session');
		if (summary) await deleteSummary(summary);
	});
	register('toggleArchivedSessions', async () => {
		await sessions.toggleArchived();
		sessionView.description = sessions.filterBadge();
	});
	register<SessionNode>('generateSessionTitle', async node => {
		if (!node?.summary) return;
		const title = await generateTitleForSummary(node.summary);
		if (title) {
			void vscode.window.showInformationMessage(`Session renamed to "${title}".`);
		}
	});
	register<SessionNode>('renameSession', async node => {
		if (!node?.summary) return;
		await renameSummaryInteractive(node.summary);
	});
	register<SessionNode>('exportSessionMarkdown', async node => {
		await exportSessionMarkdown(node);
	});
	register<HistoryGroupNode | WorktreeNode>('backfillSessionTitles', async node => {
		const scopeCwd = node?.kind === 'historyGroup'
			? node.parent.location
			: node?.kind === 'worktree'
				? node.location
				: undefined;
		await backfillCodexHistoryTitles(scopeCwd);
	});
	register('configureSessionNaming', () => sessionNamer.configureInteractive(() => backfillCodexHistoryTitles()));
	register('setSessionNamingApiKey', () => sessionNamer.setApiKeyInteractive());
	register('manageAgents', () => agentManager.open());
	register('searchSessions', () => sessionManager.pickSessionSearch());
	register('filterSessions', async () => {
		await sessions.pickFilter();
		sessionView.description = sessions.filterBadge();
	});
	register('refreshSessions', () => sessions.refreshAll());
	register<string>('expandWorktreeSessions', cwd => {
		if (typeof cwd === 'string') sessions.expandWorktreeActive(cwd);
	});
	register<WorktreeNode>('loadMoreHistory', async (node, archived) => {
		if (node?.kind === 'worktree') await sessions.loadMoreHistory(node, archived === true);
	});
	register<string>('retryHistoryAgent', (cwd, agent) => {
		if (typeof cwd === 'string' && (agent === 'codex' || agent === 'agy' || agent === 'copilot')) {
			sessions.retryHistoryAgent(cwd, agent);
		}
	});
	register<unknown>('moveAgentToSidebar', (resource, context) => dock.showFromContext(resource, context));
	register('moveAgentToEditor', () => dock.current?.move());
	register('closeAgentView', () => dock.closeCurrent());
	register('newSidebarAgent', () => dock.newChat());
	register('resumeSidebarHistory', () => dock.history());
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
			const existing = dock.sessions(location)
				.filter(panel => sessionManager.panelAgent(panel) === 'codex')
				.sort((a, b) => b.lastFocus - a.lastFocus)[0];
			if (existing?.onFile) {
				existing.reveal();
				existing.onFile(file);
			} else {
				await unified.open(location, worktreeName(entry), {
					agent: 'codex',
					initialFiles: [file],
				});
			}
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

	function toSidebarRecentItem(summary: SessionSummary): SidebarRecentItem {
		return {
			id: summary.id,
			cwd: summary.cwd,
			worktreeLabel: summary.worktreeLabel,
			agent: summary.agent,
			nativeId: summary.nativeId,
			title: summary.title,
			timeLabel: summary.state === 'history' ? relativeHistoryTime(summary.updatedAt) : undefined,
			state: summary.state,
			archived: summary.archived,
			location: summary.location,
			working: summary.working,
			waitingApproval: summary.waitingApproval,
			unread: summary.unread,
		};
	}

	async function openUnifiedGui(
		node: WorktreeNode,
		options?: {
			agent?: ChatAgent;
			target?: 'sidebar' | 'editor';
			reuseBlank?: boolean;
			initialDraft?: string;
			initialModel?: { model: string; effort?: string };
			initialPermission?: string;
			initialImages?: DraftImage[];
			autoSendText?: string;
		},
	) {
		await queue.run(node.parent.repo.id, async () => {
			const { entry, location } = await verifyCheckoutNode(node);
			await unified.open(location, worktreeName(entry), options);
		});
	}

	async function openTuiForWorktree(node: WorktreeNode, preset?: Preset) {
		const chosen = preset ?? await terminals.pick(`Start Agent TUI · ${worktreeName(node.entry)}`);
		if (!chosen) return;
		await queue.run(node.parent.repo.id, async () => {
			const { node: checkout, location } = await verifyCheckoutNode(node);
			await terminals.open(checkout, location, true, chosen);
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
				await unified.open(location, worktreeName(entry), { agent: 'copilot', target, reuseBlank: !fresh });
			} else if (preset && useCodexGui(preset)) {
				await unified.open(location, worktreeName(entry), { agent: 'codex', target, reuseBlank: !fresh });
			} else if (preset?.id === 'agy' && vscode.workspace.getConfiguration('worktreeSidebar').get('agyInterface') === 'gui') {
				await unified.open(location, worktreeName(entry), { agent: 'agy', target, reuseBlank: !fresh });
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
			if (state.agent === 'freehand') {
				freehand.restore(sidebarView, state.state, branch, terminals.get('freehand').executable);
			} else {
				unified.restore(sidebarView, state.agent, state.chat, branch);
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
		agents: () => CHAT_AGENTS.map(id => ({ id, label: agentDisplayName(id) })),
		async modelPicker(agent, cwd, signal, selection) {
			if (agent === 'codex') {
				const picker = await codex.homeModelPicker(terminals.get('codex'), selection);
				return picker.models.length ? picker : { ...picker, unavailableReason: 'Codex did not advertise available models.' };
			}
			if (agent === 'agy') {
				const picker = agy.homeModelPicker(cwd, selection);
				return picker.models.length ? picker : {
					...picker, unavailableReason: 'Open an Antigravity session in this worktree once to load its available models.',
				};
			}
			const picker = await copilotHomeCatalog.picker(cwd, signal, selection ?? copilot.defaultModelPreference());
			return picker.models.length ? picker : { ...picker, unavailableReason: 'The local Copilot Agent Host did not advertise available models.' };
		},
		async permissionPicker(agent, cwd, signal) {
			if (agent === 'codex') return codexPermissionPicker(codex.defaultPermissionPreference());
			if (agent === 'agy') return agy.homePermissionPicker(cwd);
			const { config } = await copilotHomeCatalog.get(cwd, signal);
			const picker = copilotPermissionPicker(config);
			return picker?.options.length ? picker : {
				selected: '', options: [], unavailableReason: 'This Copilot Agent Host advertises permission modes only inside a session.',
			};
		},
		activeRecent(cwd) {
			return sessionManager.activeSessions(cwd)
				.filter(item => item.agent !== 'terminal')
				.slice(0, 5)
				.map(toSidebarRecentItem);
		},
		async recentSessions(cwd, signal, onUpdate) {
			const result = await sessionManager.recentSessions(cwd, 5, signal, onUpdate ? partial => {
				onUpdate({
					items: partial.items.map(toSidebarRecentItem),
					errors: partial.errors,
				});
			} : undefined);
			return {
				items: result.items.map(toSidebarRecentItem),
				errors: result.errors,
			};
		},
		async startTask(cwd, agent, text, model, effort, images, initialPermission) {
			const node = tree.activeWorktree(cwd);
			if (!node || node.location !== cwd) {
				throw new Error('This worktree is no longer available.');
			}
			if (agent !== 'copilot') await agentManager.requireCli(agent);
			await openUnifiedGui(node, {
				agent,
				target: 'sidebar',
				reuseBlank: false,
				initialModel: model ? { model, effort } : undefined,
				initialPermission,
				initialDraft: text,
				initialImages: images,
				autoSendText: text,
			});
		},
		async openRecent(item, target = 'sidebar') {
			if (item.state === 'active') {
				const active = sessionManager.activeSessions(item.cwd).find(candidate => candidate.id === item.id);
				if (active) {
					await sessionManager.focusSession(active, 'sidebar');
					return;
				}
			}
			if (item.nativeId && (item.agent === 'codex' || item.agent === 'agy' || item.agent === 'copilot')) {
				if (item.archived) {
					await unarchiveSummary(summaryFromRef({
						agent: item.agent,
						cwd: item.cwd,
						nativeId: item.nativeId,
						archived: true,
					}), { silent: true });
				}
				await sessionManager.resumeHistory(item.agent, item.cwd, item.nativeId, target);
				return;
			}
			throw new Error('This session is no longer available.');
		},
		async browseSessions(options, onUpdate) {
			const serialize = (result: Awaited<ReturnType<typeof sessionManager.browseSessions>>) => ({
				...result, items: result.items.map(toSidebarRecentItem),
			});
			return serialize(await sessionManager.browseSessions(options, result => onUpdate(serialize(result))));
		},
		async archiveSession(item) {
			if (!item.nativeId || (item.agent !== 'codex' && item.agent !== 'agy' && item.agent !== 'copilot')) {
				return false;
			}
			return archiveSummary(summaryFromRef({
				agent: item.agent,
				cwd: item.cwd,
				nativeId: item.nativeId,
				title: item.title,
			}));
		},
		async unarchiveSession(item) {
			if (!item.nativeId || (item.agent !== 'codex' && item.agent !== 'agy' && item.agent !== 'copilot')) {
				return false;
			}
			return unarchiveSummary(summaryFromRef({
				agent: item.agent,
				cwd: item.cwd,
				nativeId: item.nativeId,
				title: item.title,
				archived: true,
			}));
		},
		async deleteSession(item) {
			if (!item.nativeId || (item.agent !== 'codex' && item.agent !== 'agy' && item.agent !== 'copilot')) {
				return false;
			}
			return deleteSummary(summaryFromRef({
				agent: item.agent,
				cwd: item.cwd,
				nativeId: item.nativeId,
				title: item.title,
				archived: item.archived,
			}));
		},
		async openTui(cwd) {
			const node = tree.activeWorktree(cwd);
			if (!node || node.location !== cwd) {
				throw new Error('This worktree is no longer available.');
			}
			await openTuiForWorktree(node);
		},
		async openFreehand(cwd) {
			const node = tree.activeWorktree(cwd);
			if (!node || node.location !== cwd) {
				throw new Error('This worktree is no longer available.');
			}
			await openSession(node, false, terminals.get('freehand'), undefined, 'sidebar');
		},
		retryHistory(cwd, agent) {
			sessionManager.invalidateHistory(cwd, agent);
		},
	});

	register('terminal', async node => {
		const worktree = await pickWorktree(node);
		if (worktree) await openSession(worktree, false);
	});
	register('newTerminal', async node => {
		const worktree = await pickWorktree(node);
		if (worktree) await openSession(worktree, true);
	});
	register('agent', async node => {
		const worktree = await pickWorktree(node);
		if (worktree) {
			await openUnifiedGui(worktree, { agent: 'codex', reuseBlank: true });
		}
	});
	register('newAgent', async node => {
		const worktree = await pickWorktree(node);
		if (worktree) {
			await openUnifiedGui(worktree, { agent: 'codex', reuseBlank: false });
		}
	});
	register('tui', async node => {
		const worktree = await pickWorktree(node);
		if (worktree) {
			await openTuiForWorktree(worktree);
		}
	});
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
		const activePanels = dock.sessions(worktree.location)
			.sort((a, b) => b.lastFocus - a.lastFocus)
			.map(panel => ({
				label: panel.chatName || panel.title,
				focus: () => panel.reveal(),
			}));
		const choices: (vscode.QuickPickItem & { run?(): void | Thenable<unknown>; runInSidebar?(): void | Thenable<unknown> })[] = [];
		if (activePanels.length) {
			choices.push({ label: 'Active GUI Sessions', kind: vscode.QuickPickItemKind.Separator });
			for (const editor of activePanels) {
				choices.push({ label: editor.label, run: editor.focus });
			}
		}
		const openTerms = terminals.openTerminals(worktree);
		if (openTerms.length) {
			choices.push({ label: 'Active Terminals', kind: vscode.QuickPickItemKind.Separator });
			for (const term of openTerms) {
				choices.push({ label: term.name, run: () => term.show() });
			}
		}
		if (worktree.available) {
			choices.push({ label: 'Sessions', kind: vscode.QuickPickItemKind.Separator });
			choices.push({
				label: 'New Agent Session',
				description: 'Unified GUI (Codex / Antigravity / Copilot)',
				buttons: [dockButton],
				run: () => openUnifiedGui(worktree, { agent: 'codex', reuseBlank: false }),
				runInSidebar: () => openUnifiedGui(worktree, { agent: 'codex', target: 'sidebar', reuseBlank: false }),
			});
			choices.push({
				label: 'Search Session History…',
				description: 'All agents in this worktree',
				buttons: [dockButton],
				run: () => sessionManager.pickSessionSearch({ cwd: worktree.location, title: `Sessions · ${worktreeName(worktree.entry)}` }),
				runInSidebar: () => dock.history(worktree.location),
			});
			choices.push({
				label: 'Start Agent TUI…',
				description: 'Run CLI preset in terminal',
				run: () => openTuiForWorktree(worktree),
			});
			choices.push({
				label: 'Open Freehand',
				buttons: [dockButton],
				run: () => openSession(worktree, false, terminals.get('freehand')),
				runInSidebar: () => openSession(worktree, false, terminals.get('freehand'), undefined, 'sidebar'),
			});
		}
		function addActions(group: string, actions: [id: string, label: string][]): void {
			choices.push({ label: group, kind: vscode.QuickPickItemKind.Separator });
			for (const [id, label] of actions) {
				choices.push({ label, run: () => vscode.commands.executeCommand('worktreeSidebar.' + id, worktree) });
			}
		}

		if (worktree.available) {
			addActions('Terminals and Tasks', [
				['newTerminal', 'New Terminal'], ['runTask', 'Run Task in Worktree'],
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
		if (unified.inDirectory(location)) {
			throw new Error('Close the Agent editors for this directory first.');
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
