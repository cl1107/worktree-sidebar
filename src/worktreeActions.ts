import * as vscode from 'vscode';
import { canonical, contains } from './git';
import { WorktreeNode, worktreeName } from './tree';

type TaskChoice = { label: string; type: 'native'; task: vscode.Task }
	| { label: string; type: 'npm'; script: string }
	| { label: string; type: 'shell' };

export class WorktreeTasks implements vscode.Disposable {
	private readonly running = new Map<vscode.TaskExecution, string>();
	private readonly end = vscode.tasks.onDidEndTask(event => this.running.delete(event.execution));

	inDirectory(location: string): boolean {
		return [...this.running.values()].some(cwd => contains(location, cwd));
	}

	async run(node: WorktreeNode, start: (action: () => Promise<void>) => Promise<void>): Promise<void> {
		const repo = node.parent.repo;
		const location = await repo.verifyCheckout(await repo.get(node.entry.path));
		const workspace = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(location));
		const native: TaskChoice[] = [];
		if (workspace?.uri.scheme === 'file' && await canonical(workspace.uri.fsPath) === location) {
			for (const task of await vscode.tasks.fetchTasks()) {
				if (typeof task.scope === 'object' && task.scope.uri.toString() === workspace.uri.toString()) {
					native.push({ label: `${task.name} · ${task.source}`, type: 'native', task });
				}
			}
		}
		const scripts = await packageScripts(vscode.Uri.file(location));
		const choices: TaskChoice[] = [
			...native,
			...scripts.map(script => ({ label: `npm run ${script}`, script, type: 'npm' as const })),
			{ label: 'Run a Shell Command…', type: 'shell' },
		];
		const choice = await vscode.window.showQuickPick(choices, { title: `Run Task in ${worktreeName(node.entry)}`, placeHolder: location });
		if (!choice) {
			return;
		}
		const command = choice.type === 'shell'
			? await vscode.window.showInputBox({ title: 'Shell Command', prompt: location, ignoreFocusOut: true })
			: undefined;
		if (choice.type === 'shell' && !command?.trim()) {
			return;
		}
		await start(async () => {
			if (await repo.verifyCheckout(await repo.get(node.entry.path)) !== location) {
				throw new Error('The worktree moved. Refresh and select it again.');
			}
			if (choice.type === 'npm' && !(await packageScripts(vscode.Uri.file(location))).includes(choice.script)) {
				throw new Error('This npm script changed. Select a task again.');
			}
			const task = choice.type === 'native' ? choice.task : this.createTask(choice, command, location, node);
			const running = await vscode.tasks.executeTask(task);
			if (vscode.tasks.taskExecutions.includes(running)) {
				this.running.set(running, location);
			}
		});
	}

	private createTask(choice: Exclude<TaskChoice, { type: 'native' }>, command: string | undefined, location: string, node: WorktreeNode): vscode.Task {
		const options = { cwd: location, env: { WORKTREE_PATH: location } };
		const execution = choice.type === 'npm'
			? new vscode.ProcessExecution('npm', ['run', '--', choice.script], options)
			: new vscode.ShellExecution(command ?? '', options);
		const task = new vscode.Task({ type: 'worktreeSidebar', location, command: choice.type === 'npm' ? choice.script : command },
			vscode.TaskScope.Workspace, `${choice.label} · ${worktreeName(node.entry)}`, 'Worktrees', execution);
		task.presentationOptions = { panel: vscode.TaskPanelKind.Dedicated };
		return task;
	}

	dispose(): void {
		this.end.dispose();
		this.running.clear();
	}
}

async function packageScripts(location: vscode.Uri): Promise<string[]> {
	let bytes: Uint8Array;
	try {
		bytes = await vscode.workspace.fs.readFile(vscode.Uri.joinPath(location, 'package.json'));
	} catch (error) {
		if (error instanceof vscode.FileSystemError && error.code === 'FileNotFound') {
			return [];
		}
		throw error;
	}
	const manifest: unknown = JSON.parse(Buffer.from(bytes).toString('utf8').replace(/^\uFEFF/, ''));
	if (!manifest || typeof manifest !== 'object' || !('scripts' in manifest) ||
		!manifest.scripts || typeof manifest.scripts !== 'object' || Array.isArray(manifest.scripts)) {
		return [];
	}
	return Object.entries(manifest.scripts).filter(([name, value]) => name && !name.includes('${') && typeof value === 'string')
		.map(([name]) => name).sort();
}
