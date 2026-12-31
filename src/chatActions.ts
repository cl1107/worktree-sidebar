import { randomUUID } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { parseStatus } from './changes';
import { contains, git, missing } from './git';
import { record, StdioRpc } from './stdioRpc';

export type ContextUsage = { used: number; limit: number };

function contextUsage(used: unknown, limit: unknown): ContextUsage | undefined {
	if (typeof used === 'number' && Number.isSafeInteger(used) && used > 0 &&
		typeof limit === 'number' && Number.isSafeInteger(limit) && limit > 0) {
		return { used, limit };
	}
}

export function codexContextUsage(params: unknown): ContextUsage | undefined {
	const usage = record(record(params)?.tokenUsage);
	return contextUsage(record(usage?.last)?.totalTokens, usage?.modelContextWindow);
}

export function agyContextUsage(update: unknown): ContextUsage | undefined {
	const usage = record(update);
	if (usage?.sessionUpdate === 'usage_update') {
		return contextUsage(usage.used, usage.size);
	}
}

export async function pickChatName(value: string, token: vscode.CancellationToken): Promise<string | undefined> {
	const name = await vscode.window.showInputBox({
		title: 'Rename Chat',
		prompt: 'Enter a name for this conversation',
		value,
		validateInput: input => input.trim() ? undefined : 'Enter a chat name.',
	}, token);
	return name?.trim() || undefined;
}

export function codexDeepLink(threadId: string): string {
	return `codex://threads/${encodeURIComponent(threadId)}`;
}

export async function copySessionId(sessionId: string | undefined): Promise<void> {
	if (!sessionId) {
		void vscode.window.showInformationMessage('Start a chat first to copy its session ID.');
		return;
	}
	await vscode.env.clipboard.writeText(sessionId);
	void vscode.window.showInformationMessage(`Copied session ID: ${sessionId}`);
}

export async function renameCodexChat(rpc: StdioRpc, threadId: string, name: string): Promise<void> {
	await rpc.request('thread/name/set', { threadId, name });
}

export async function archiveCodexChat(rpc: StdioRpc, threadId: string): Promise<void> {
	await rpc.request('thread/archive', { threadId });
}

export async function unarchiveCodexChat(rpc: StdioRpc, threadId: string): Promise<void> {
	await rpc.request('thread/unarchive', { threadId });
}

export async function deleteCodexChat(rpc: StdioRpc, threadId: string): Promise<void> {
	await rpc.request('thread/delete', { threadId });
}

export async function compactCodexChat(rpc: StdioRpc, threadId: string): Promise<void> {
	await rpc.request('thread/compact/start', { threadId });
}

export async function forkCodexChat(
	rpc: StdioRpc,
	options: { threadId: string; cwd: string; beforeTurnId?: string; lastTurnId?: string },
	permission: object,
): Promise<string> {
	const result = record(await rpc.request('thread/fork', {
		...options, ...permission, excludeTurns: true, deferGoalContinuation: true,
	}, 60000));
	const id = record(result?.thread)?.id;
	if (typeof id !== 'string' || id === options.threadId || result?.cwd !== options.cwd) {
		throw new Error('Codex returned an invalid fork.');
	}
	return id;
}

export async function revertCodexChat(rpc: StdioRpc, threadId: string, beforeTurnId: string): Promise<void> {
	const result = record(await rpc.request('thread/revert', { threadId, beforeTurnId }, 60000));
	if (record(result?.thread)?.id !== threadId) {
		throw new Error('Codex returned an invalid rewind result.');
	}
}

export const agyCompactCommand = '/compact';

export type FileSnapshot = { path: string; before: string; after: string; excerpt?: boolean };

function patchSnapshots(patch: string): Pick<FileSnapshot, 'before' | 'after'> | undefined {
	const before: string[] = [];
	const after: string[] = [];
	let seenHunk = false;
	let remainingBefore = 0;
	let remainingAfter = 0;
	const lines = patch.split('\n');
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index];
		if (line === '\\ No newline at end of file') {
			const previous = lines[index - 1]?.[0];
			if (seenHunk && (previous === ' ' || previous === '-')) {
				before[before.length - 1] = before.at(-1)?.slice(0, -1) ?? '';
			}
			if (seenHunk && (previous === ' ' || previous === '+')) {
				after[after.length - 1] = after.at(-1)?.slice(0, -1) ?? '';
			}
			continue;
		}
		const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
		if (hunk) {
			if (remainingBefore || remainingAfter) {
				return;
			}
			if (seenHunk) {
				before.push('⋯\n');
				after.push('⋯\n');
			}
			seenHunk = true;
			remainingBefore = Number(hunk[1] ?? 1);
			remainingAfter = Number(hunk[2] ?? 1);
		} else if (seenHunk && (remainingBefore || remainingAfter)) {
			const prefix = line[0];
			if (prefix === ' ' || prefix === '-') {
				before.push(line.slice(1) + '\n');
				remainingBefore--;
			}
			if (prefix === ' ' || prefix === '+') {
				after.push(line.slice(1) + '\n');
				remainingAfter--;
			}
			if (remainingBefore < 0 || remainingAfter < 0 || (prefix !== ' ' && prefix !== '-' && prefix !== '+')) {
				return;
			}
		}
	}
	if (seenHunk && remainingBefore === 0 && remainingAfter === 0) {
		return { before: before.join(''), after: after.join('') };
	}
}

export function codexFileSnapshots(item: unknown): FileSnapshot[] {
	const changes = record(item)?.changes;
	if (!Array.isArray(changes)) {
		return [];
	}
	const files: FileSnapshot[] = [];
	for (const value of changes) {
		const change = record(value);
		const kind = record(change?.kind);
		const name = change?.path;
		const diff = change?.diff;
		if (typeof name !== 'string' || !name || typeof diff !== 'string') {
			continue;
		}
		switch (kind?.type) {
			case 'add':
				files.push({ path: name, before: '', after: diff });
				break;
			case 'delete':
				files.push({ path: name, before: diff, after: '' });
				break;
			case 'update': {
				const excerpts = patchSnapshots(diff);
				if (excerpts) {
					const moved = typeof kind.move_path === 'string' ? kind.move_path : name;
					files.push({ path: moved, ...excerpts, excerpt: true });
				}
				break;
			}
		}
	}
	return files;
}

export function agyFileSnapshots(update: unknown): FileSnapshot[] {
	const content = record(update)?.content;
	if (!Array.isArray(content)) {
		return [];
	}
	const files: FileSnapshot[] = [];
	for (const value of content) {
		const diff = record(value);
		if (diff?.type === 'diff' && typeof diff.path === 'string' && diff.path &&
			typeof diff.newText === 'string' && (diff.oldText == null || typeof diff.oldText === 'string')) {
			files.push({ path: diff.path, before: diff.oldText ?? '', after: diff.newText });
		}
	}
	return files;
}

function pickFile<T extends { path: string }>(files: readonly T[], cwd: string, placeHolder: string): Thenable<{ label: string; value: T } | undefined> {
	const entries = files.map(value => ({
		label: path.isAbsolute(value.path) && contains(cwd, value.path) ? path.relative(cwd, value.path) : value.path,
		value,
	}));
	return entries.length === 1 ? Promise.resolve(entries[0]) : vscode.window.showQuickPick(entries, { placeHolder });
}

export class ChatDiffs implements vscode.Disposable {
	private readonly contents = new Map<string, string>();
	private readonly registration = vscode.workspace.registerTextDocumentContentProvider('worktree-chat-diff', {
		provideTextDocumentContent: uri => this.contents.get(uri.toString()),
	});
	private readonly closing = vscode.workspace.onDidCloseTextDocument(document => this.contents.delete(document.uri.toString()));

	async openSnapshots(cwd: string, files: readonly FileSnapshot[]): Promise<void> {
		if (!files.length) {
			return;
		}
		const entry = await pickFile(files, cwd, 'Choose a file changed by this chat');
		if (entry) {
			await this.open(entry.value.path, entry.value.before, entry.value.after, entry.value.excerpt ? 'Chat Change Excerpt' : 'Chat Change');
		}
	}

	async openWorktree(cwd: string): Promise<void> {
		const root = await realpath(cwd);
		if (root !== cwd) {
			throw new Error('The worktree directory changed or is unavailable.');
		}
		const status = parseStatus(await git(cwd, 'status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all'));
		const files = status.changes.filter(change => !change.submodule);
		if (!files.length) {
			void vscode.window.showInformationMessage('This worktree has no file changes.');
			return;
		}
		const entry = await pickFile(files, cwd, 'Choose a changed file in this worktree');
		if (!entry) {
			return;
		}
		const change = entry.value;
		const location = path.resolve(cwd, change.path);
		if (!contains(cwd, location)) {
			throw new Error('The worktree directory changed or is unavailable.');
		}
		const before = change.index === 'A' || change.working === '?' || !status.head
			? ''
			: await git(cwd, 'show', `${status.head}:${change.previous ?? change.path}`);
		const stat = await lstat(location).catch(error => {
			if (!missing(error)) {
				throw error;
			}
		});
		if (stat && (!stat.isFile() || !contains(root, await realpath(location)))) {
			throw new Error('The diff is available for regular files inside this worktree.');
		}
		const after = stat ? vscode.Uri.file(location) : '';
		await this.open(change.path, before, after, 'Worktree Change');
	}

	private async open(file: string, before: string, after: string | vscode.Uri, label: string): Promise<void> {
		if (before.includes('\0') || (typeof after === 'string' && after.includes('\0'))) {
			throw new Error('Binary changes cannot be displayed as a text diff.');
		}
		const name = path.basename(file);
		const id = randomUUID();
		const snapshot = (side: string, content: string) => {
			const uri = vscode.Uri.from({ scheme: 'worktree-chat-diff', authority: id, path: `/${side}/${name}` });
			this.contents.set(uri.toString(), content);
			return uri;
		};
		const original = snapshot('before', before);
		const modified = typeof after === 'string' ? snapshot('after', after) : after;
		try {
			await vscode.commands.executeCommand('vscode.diff', original, modified, `${name} (${label})`);
		} catch (error) {
			this.contents.delete(original.toString());
			this.contents.delete(modified.toString());
			throw error;
		}
	}

	dispose(): void {
		this.registration.dispose();
		this.closing.dispose();
		this.contents.clear();
	}
}
