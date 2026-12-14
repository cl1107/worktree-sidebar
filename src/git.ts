import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import * as path from 'node:path';
import { parseStatus, WorktreeStatus } from './changes';

export class GitError extends Error {
	constructor(readonly code: number | string | null | undefined, args: readonly string[], cwd: string, detail: string) {
		super(`git ${JSON.stringify(args)} (${cwd}): ${detail.trim()}`);
	}
}

export function git(cwd: string, ...args: string[]): Promise<string> {
	// Do not let inherited repository overrides redirect reads or mutations.
	const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
	return new Promise((resolve, reject) => {
		execFile('git', args, { cwd, env: { ...env, LC_ALL: 'C', GIT_NO_REPLACE_OBJECTS: '1', GIT_TERMINAL_PROMPT: '0' }, timeout: ['pull', 'push'].includes(args[0]) ? 300000 : 30000, maxBuffer: 32 * 1024 * 1024 }, (error, stdout, stderr) => {
			if (error) {
				reject(new GitError(error.code, args, cwd, stderr || error.message));
			} else {
				resolve(stdout);
			}
		});
	});
}

export function missing(error: unknown): boolean {
	return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

export async function canonical(location: string): Promise<string> {
	try {
		return await realpath(location);
	} catch (error) {
		if (!missing(error)) {
			throw error;
		}
		const parent = path.dirname(location);
		if (parent === location) {
			throw error;
		}
		return path.join(await canonical(parent), path.basename(location));
	}
}

export function contains(root: string, location: string): boolean {
	const relative = path.relative(root, location);
	return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

export interface Worktree {
	path: string;
	head?: string;
	branch?: string;
	main: boolean;
	bare: boolean;
	detached: boolean;
	locked?: string;
	prunable?: string;
}

export function parseWorktrees(output: string): Worktree[] {
	const entries: Worktree[] = [];
	for (const record of output.split('\0\0').filter(Boolean)) {
		const [location, ...fields] = record.split('\0');
		if (!location.startsWith('worktree ') || !path.isAbsolute(location.slice(9))) {
			throw new Error('Unexpected Git worktree record');
		}
		const entry: Worktree = { path: location.slice(9), main: entries.length === 0, bare: false, detached: false };
		for (const field of fields) {
			const delimiter = field.indexOf(' ');
			const key = delimiter < 0 ? field : field.slice(0, delimiter);
			const value = delimiter < 0 ? '' : field.slice(delimiter + 1);
			switch (key) {
				case 'HEAD': entry.head = value; break;
				case 'branch': entry.branch = value; break;
				case 'bare': entry.bare = true; break;
				case 'detached': entry.detached = true; break;
				case 'locked': entry.locked = value; break;
				case 'prunable': entry.prunable = value; break;
			}
		}
		entries.push(entry);
	}
	return entries;
}

export async function commonDir(cwd: string): Promise<string> {
	return realpath((await git(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir')).replace(/\n$/, ''));
}

export async function available(location: string): Promise<boolean> {
	try {
		return (await stat(location)).isDirectory();
	} catch (error) {
		if (missing(error) || (error instanceof Error && 'code' in error && ['ENOTDIR', 'EACCES', 'EPERM'].includes(String(error.code)))) {
			return false;
		}
		throw error;
	}
}

export type SyncTarget = { remote: string; ref: string };

export async function syncTarget(location: string, branch: string): Promise<SyncTarget | undefined> {
	const row = (await git(location, 'for-each-ref', '--format=%(refname)%09%(upstream:remotename)%09%(upstream:remoteref)',
		'--', branch)).split('\n').find(line => line.startsWith(branch + '\t'));
	if (!row) {
		throw new Error('The checked-out branch has no commit.');
	}
	const [, remote, ref] = row.split('\t');
	if (!remote && !ref) {
		return undefined;
	}
	if (!remote || remote === '.' || !ref?.startsWith('refs/heads/')) {
		throw new Error('This branch does not track a branch on a Git remote.');
	}
	return { remote, ref };
}

export async function remotes(location: string): Promise<string[]> {
	return (await git(location, 'remote')).split('\n').filter(Boolean);
}

export async function syncBranch(location: string, branch: string, target: SyncTarget, action: 'pull' | 'push', publish: boolean): Promise<void> {
	if (!branch.startsWith('refs/heads/') || !target.ref.startsWith('refs/heads/') ||
		!(await remotes(location)).includes(target.remote)) {
		throw new Error('The branch or Git remote is unavailable.');
	}
	if ((await git(location, 'symbolic-ref', 'HEAD')).trim() !== branch) {
		throw new Error('The checked-out branch changed. Refresh and try again.');
	}
	const current = await syncTarget(location, branch);
	if (publish ? current !== undefined : current?.remote !== target.remote || current?.ref !== target.ref) {
		throw new Error('The upstream changed. Review the target and try again.');
	}
	if (action === 'pull') {
		await git(location, 'pull', '--no-rebase', '--ff-only', '--no-autostash', '--no-recurse-submodules', '--', target.remote, target.ref);
	} else {
		await git(location, 'push', '--porcelain', '--no-follow-tags', '--no-mirror', '--recurse-submodules=no',
			...(publish ? ['--set-upstream'] : []), '--', target.remote, branch + ':' + target.ref);
	}
}

export interface MoveEndpoint {
	entry: Worktree;
	location: string;
}

export class Repository {
	constructor(readonly id: string) {}

	run(...args: string[]): Promise<string> {
		return git(this.id, '--git-dir=.', ...args);
	}

	async list(): Promise<Worktree[]> {
		return parseWorktrees(await this.run('worktree', 'list', '--porcelain', '-z'));
	}

	async get(location: string): Promise<Worktree> {
		const entry = (await this.list()).find(entry => entry.path === location);
		if (!entry) {
			throw new Error('Worktree registration changed. Refresh and try again.');
		}
		return entry;
	}

	async refs(includeRemotes: boolean): Promise<string[]> {
		return (await this.run('for-each-ref', '--format=%(refname)%09%(symref)', 'refs/heads',
			...(includeRemotes ? ['refs/remotes'] : []))).split('\n')
			.filter(line => line.endsWith('\t')).map(line => line.slice(0, -1));
	}

	async resolve(ref: string): Promise<string> {
		if (!/^refs\/(heads|remotes)\//.test(ref)) {
			throw new Error('Select a local branch or remote-tracking reference.');
		}
		const oid = (await this.run('rev-parse', '--verify', '--end-of-options', ref + '^{commit}')).trim();
		if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid)) {
			throw new Error('Git returned an invalid commit ID.');
		}
		return oid;
	}

	async validateBranch(branch: string): Promise<void> {
		if (!branch || branch.startsWith('-') || (await this.run('check-ref-format', '--branch', branch)) !== branch + '\n') {
			throw new Error('Enter a valid, literal Git branch name.');
		}
	}

	async validateAdd(branch: string, location: string, start?: string): Promise<string> {
		await this.validateBranch(branch);
		const ref = 'refs/heads/' + branch;
		const entries = await this.list();
		const occupied = entries.find(entry => entry.branch === ref);
		if (occupied) {
			throw new OccupiedBranch(occupied);
		}
		const exists = (await this.refs(false)).includes(ref);
		if (exists === (start !== undefined)) {
			throw new Error(exists ? 'The new branch already exists.' : 'The local branch no longer exists.');
		}
		if (!path.isAbsolute(location) || path.normalize(location) !== location || location === path.parse(location).root) {
			throw new Error('Enter a normalized absolute path.');
		}
		const target = await canonical(location);
		if (target !== location) {
			throw new Error('Use the actual destination path without symbolic link components.');
		}
		for (const entry of entries) {
			const registered = await canonical(entry.path);
			if (registered === target || contains(target, registered)) {
				throw new Error('The destination overlaps a registered worktree.');
			}
		}
		if (contains(this.id, target)) {
			throw new Error('The destination is inside Git metadata.');
		}
		try {
			const info = await lstat(target);
			if (!info.isDirectory() || (await readdir(target)).length > 0) {
				throw new Error('The destination must be absent or an empty directory.');
			}
		} catch (error) {
			if (!missing(error)) {
				throw error;
			}
		}
		return this.resolve(start ?? ref);
	}

	async add(branch: string, location: string, expected: string, start?: string): Promise<void> {
		if (await this.validateAdd(branch, location, start) !== expected) {
			throw new Error('The selected reference moved. Review the new commit and try again.');
		}
		await this.run('worktree', 'add', ...(start ? ['-b', branch] : []), '--', location, start ? expected : branch);
	}

	async verifyCheckout(entry: Worktree): Promise<string> {
		if (!(await lstat(entry.path)).isDirectory()) {
			throw new Error('The worktree path no longer refers to a directory.');
		}
		const location = await realpath(entry.path);
		const topLevel = (await git(location, 'rev-parse', '--show-toplevel')).replace(/\n$/, '');
		if (await realpath(topLevel) !== location || await commonDir(location) !== this.id) {
			throw new Error('The directory is no longer this worktree.');
		}
		if (!entry.main) {
			const metadata = await realpath((await git(location, 'rev-parse', '--absolute-git-dir')).replace(/\n$/, ''));
			if (path.dirname(metadata) !== path.join(this.id, 'worktrees')) {
				throw new Error('The directory no longer has linked-worktree metadata.');
			}
			const link = (await readFile(path.join(metadata, 'gitdir'), 'utf8')).replace(/\n$/, '');
			if (path.resolve(metadata, link) !== path.join(entry.path, '.git')) {
				throw new Error('The worktree metadata points to a different checkout.');
			}
		}
		return location;
	}

	async listFiles(location: string): Promise<string[]> {
		const [tracked, untracked, deleted] = await Promise.all([
			git(location, 'ls-files', '--stage', '-z'),
			git(location, 'ls-files', '--others', '--exclude-standard', '-z'),
			git(location, 'ls-files', '--deleted', '-z'),
		]);
		const absent = new Set(deleted.split('\0'));
		const files = new Set<string>();
		for (const record of tracked.split('\0').filter(Boolean)) {
			const separator = record.indexOf('\t');
			if (separator === -1) {
				throw new Error('Git returned an invalid index entry.');
			}
			const file = record.slice(separator + 1);
			if (!record.startsWith('160000 ') && !absent.has(file)) {
				files.add(file);
			}
		}
		for (const file of untracked.split('\0')) {
			if (file && !file.endsWith('/')) {
				files.add(file);
			}
		}
		return [...files];
	}

	async status(entry: Worktree): Promise<WorktreeStatus> {
		const location = await this.verifyCheckout(entry);
		return parseStatus(await git(location, '--no-optional-locks', 'status', '--porcelain=v2', '--branch', '--ahead-behind', '-z', '--untracked-files=all'));
	}

	async dirty(entry: Worktree): Promise<boolean> {
		const location = await this.verifyCheckout(entry);
		return !!(await git(location, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none'));
	}

	async checkMove(source: MoveEndpoint, target: MoveEndpoint): Promise<void> {
		if (source.location === target.location || contains(source.location, target.location) || contains(target.location, source.location)) {
			throw new Error('Select two separate, non-overlapping worktrees.');
		}
		await this.checkMoveEndpoint(source);
		const to = await this.checkMoveEndpoint(target);
		if (await this.dirty(to)) {
			throw new Error('The target worktree must be clean before moving changes.');
		}
		const status = parseStatus(await git(source.location, '--no-optional-locks', 'status', '--porcelain=v2', '-z',
			'--untracked-files=all', '--ignore-submodules=none'));
		if (!status.changes.length) {
			throw new Error('The source worktree has no changes to move.');
		}
		if (status.changes.some(change => change.unmerged || change.submodule)) {
			throw new Error('Resolve source conflicts or handle submodule changes separately before moving changes.');
		}
		const paths = status.changes.flatMap(change => change.previous ? [change.path, change.previous] : [change.path]);
		this.assertNoIgnoredCollision(await this.ignoredPaths(target.location), paths);
	}

	private async checkMoveEndpoint(endpoint: MoveEndpoint): Promise<Worktree> {
		const current = await this.get(endpoint.entry.path);
		if (!current.head || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(current.head) || /^0+$/.test(current.head) ||
			current.head !== endpoint.entry.head || current.branch !== endpoint.entry.branch ||
			current.detached !== endpoint.entry.detached || await this.verifyCheckout(current) !== endpoint.location) {
			throw new Error('A worktree or its HEAD changed. Refresh and review the move again.');
		}
		const operation = (await git(endpoint.location, 'rev-parse', '--absolute-git-dir')).replace(/\n$/, '');
		for (const name of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer']) {
			try {
				await lstat(path.join(operation, name));
			} catch (error) {
				if (missing(error)) {
					continue;
				}
				throw error;
			}
			throw new Error('Finish the merge, rebase or other Git operation in this worktree before moving changes.');
		}
		return current;
	}

	async moveChanges(source: MoveEndpoint, target: MoveEndpoint, checkEditors: () => Promise<void>): Promise<void> {
		await this.checkMove(source, target);
		await checkEditors();
		const marker = `Worktrees move ${randomUUID()}`;
		let saved = '';
		try {
			await git(source.location, 'stash', 'push', '--include-untracked', '--message', marker);
			const records = await this.run('stash', 'list', '--format=%H%x00%gs');
			const matches = records.split('\n').filter(record => record.endsWith(': ' + marker));
			const oid = matches.length === 1 ? matches[0].split('\0')[0] : '';
			if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid)) {
				throw new Error('Git did not report a unique transfer stash. Inspect the stash list before retrying.');
			}
			saved = oid;
			const [, base, index, untracked] = (await this.run('rev-list', '--parents', '-n', '1', oid)).trim().split(' ');
			if (!index || base !== source.entry.head || await this.dirty(await this.checkMoveEndpoint(source))) {
				throw new Error('The source changed or Git left changes behind. The target has not been updated.');
			}
			const currentTarget = await this.checkMoveEndpoint(target);
			await checkEditors();
			if (await this.dirty(currentTarget)) {
				throw new Error('The target acquired changes. The stash was not applied.');
			}
			await this.checkIgnoredMovePaths(target.location, { oid, base, index, untracked });
			await git(target.location, 'stash', 'apply', '--index', oid);
		} catch (error) {
			const recovery = saved ? `Backup stash retained: ${saved}.` : `Inspect the shared stash list for “${marker}” before retrying.`;
			throw new Error(`Could not complete the move. ${recovery} ${error instanceof Error ? error.message : String(error)}`, { cause: error });
		}
		await this.dropStash(saved);
	}

	private async dropStash(oid: string): Promise<void> {
		const records = await this.run('stash', 'list', '--format=%H%x00%gd');
		const match = records.split('\n').find(record => record.startsWith(oid + '\0'));
		const ref = match?.split('\0')[1];
		if (ref) {
			await this.run('stash', 'drop', ref);
		}
	}

	private async checkIgnoredMovePaths(location: string, stash: { oid: string; base: string; index: string; untracked?: string }): Promise<void> {
		const ignored = await this.ignoredPaths(location);
		if (!ignored.length) {
			return;
		}
		const config = ['diff-tree', '--no-commit-id', '--name-only', '--no-renames', '-r', '-z'];
		const changes = [
			await this.run(...config, stash.base, stash.oid),
			await this.run(...config, stash.base, stash.index),
			stash.untracked ? await this.run('ls-tree', '-r', '--name-only', '-z', stash.untracked) : '',
		].join('\0').split('\0').filter(Boolean);
		this.assertNoIgnoredCollision(ignored, changes);
	}

	private async ignoredPaths(location: string): Promise<string[]> {
		return (await git(location, '--no-optional-locks', 'status', '--porcelain=v1', '-z', '--ignored=matching',
			'--untracked-files=normal')).split('\0').filter(record => record.startsWith('!! '))
			.map(record => record.slice(3).replace(/\/$/, ''));
	}

	private assertNoIgnoredCollision(ignored: string[], changes: string[]): void {
		const comparable = (file: string) => process.platform === 'darwin' || process.platform === 'win32'
			? file.normalize('NFC').toLowerCase() : file;
		const paths = changes.map(comparable);
		const collision = ignored.find(file => {
			const target = comparable(file);
			return paths.some(change => contains(target, change) || contains(change, target));
		});
		if (collision) {
			throw new Error(`The target has an ignored path that overlaps the move: ${collision}.`);
		}
	}

	async included(head: string, target: string): Promise<boolean> {
		if (![head, target].every(oid => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid))) {
			throw new Error('Missing or invalid commit ID.');
		}
		try {
			await this.run('merge-base', '--is-ancestor', head, target);
			return true;
		} catch (error) {
			if (error instanceof GitError && error.code === 1) {
				return false;
			}
			throw error;
		}
	}
}

export class OccupiedBranch extends Error {
	constructor(readonly worktree: Worktree) {
		super(`This branch is already checked out at ${worktree.path}.`);
	}
}

export class RepositoryQueue {
	private readonly pending = new Map<string, Promise<void>>();

	async run<T>(id: string, action: () => Promise<T>): Promise<T> {
		const result = (this.pending.get(id) ?? Promise.resolve()).then(action);
		const tail = result.then(() => undefined, () => undefined);
		this.pending.set(id, tail);
		try {
			return await result;
		} finally {
			if (this.pending.get(id) === tail) {
				this.pending.delete(id);
			}
		}
	}
}
