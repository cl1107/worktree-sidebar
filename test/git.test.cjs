const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { git, commonDir, Repository, OccupiedBranch, RepositoryQueue } = require('../out/git');

async function fixture(t) {
	const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'worktree-sidebar-'));
	t.after(() => fs.rm(root, { recursive: true }));
	const base = path.join(root, '主 仓库');
	await git(root, 'init', '-qb', 'main', base);
	await git(base, 'config', 'user.name', 'Worktree Test');
	await git(base, 'config', 'user.email', 'test@example.invalid');
	await git(base, 'config', 'commit.gpgsign', 'false');
	await git(base, 'config', 'core.hooksPath', '/dev/null');
	await fs.writeFile(path.join(base, 'same.md'), 'base\n');
	await git(base, 'add', '--', 'same.md');
	await git(base, 'commit', '-qm', 'initial');
	return { root, base, repo: new Repository(await commonDir(base)) };
}

test('discovery from linked checkout, creation, collision, locks and branch retention', async t => {
	const { root, base, repo } = await fixture(t);
	const dst = path.join(root, '新 checkout');
	const ref = 'refs/heads/main';
	const head = await repo.resolve(ref);
	await fs.mkdir(dst);
	await repo.add('feat/new', dst, head, ref);
	assert.equal(await commonDir(dst), repo.id);
	assert.deepEqual((await repo.list()).map(entry => [entry.path, entry.main]), [[base, true], [dst, false]]);
	await assert.rejects(repo.validateAdd('feat/new', path.join(root, 'other')), OccupiedBranch);
	await assert.rejects(repo.validateAdd('-unsafe', path.join(root, 'other'), ref));
	await assert.rejects(repo.validateAdd('@{-1}', path.join(root, 'other'), ref));
	await assert.rejects(repo.validateAdd('feat/other', dst, ref), /overlaps/);
	await assert.rejects(repo.validateAdd('feat/other', path.join(base, '.git', 'target'), ref), /metadata/);
	await fs.symlink(base, path.join(root, 'alias'));
	await assert.rejects(repo.validateAdd('feat/other', path.join(root, 'alias', 'target'), ref), /symbolic/);
	await repo.run('worktree', 'lock', '--reason', '离线', '--', dst);
	assert.equal((await repo.get(dst)).locked, '离线');
	await assert.rejects(repo.run('worktree', 'remove', '--', dst), /locked/);
	await repo.run('worktree', 'unlock', '--', dst);
	const entry = await repo.get(dst);
	assert.equal(await repo.dirty(entry), false);
	await fs.writeFile(path.join(dst, 'new file'), 'untracked');
	assert.equal(await repo.dirty(entry), true);
	await assert.rejects(repo.run('worktree', 'remove', '--', dst));
	await fs.unlink(path.join(dst, 'new file'));
	await fs.appendFile(path.join(dst, 'same.md'), 'dirty');
	assert.equal(await repo.dirty(entry), true);
	await git(dst, 'restore', '--', 'same.md');
	await repo.run('worktree', 'remove', '--', dst);
	assert.equal(await repo.resolve('refs/heads/feat/new'), head);
	await repo.add('feat/new', dst, head);
	assert.equal((await repo.get(dst)).branch, 'refs/heads/feat/new');
	await fs.rename(dst, dst + '.offline');
	assert.equal((await repo.get(dst)).path, dst);
	await assert.rejects(repo.verifyCheckout(entry));
});

test('ordinary merge, squash and target movement follow the actual commit graph', async t => {
	const { root, base, repo } = await fixture(t);
	const dst = path.join(root, 'feat');
	const ref = 'refs/heads/main';
	const old = await repo.resolve(ref);
	await repo.add('feat/graph', dst, old, ref);
	await fs.writeFile(path.join(dst, 'feature'), 'feature');
	await git(dst, 'add', '--', 'feature');
	await git(dst, 'commit', '-qm', 'feature');
	const feature = await repo.resolve('refs/heads/feat/graph');
	assert.equal(await repo.included(feature, old), false);
	await git(base, 'merge', '--squash', 'feat/graph');
	await git(base, 'commit', '-qm', 'squash');
	assert.equal(await repo.included(feature, await repo.resolve(ref)), false);
	await assert.rejects(repo.add('feat/stale', path.join(root, 'stale'), old, ref), /moved/);
	await git(base, 'merge', '--no-ff', '--no-edit', 'feat/graph');
	assert.equal(await repo.included(feature, await repo.resolve(ref)), true);
	const detached = path.join(root, 'detached\npath');
	await repo.run('worktree', 'add', '--detach', '--', detached, feature);
	assert.equal((await repo.get(detached)).detached, true);
	await repo.run('branch', '--', 'keep/detached', feature);
	await repo.run('worktree', 'remove', '--', detached);
	assert.equal(await repo.resolve('refs/heads/keep/detached'), feature);
});

test('repository queue serializes mutations and recovers after failure', async () => {
	const queue = new RepositoryQueue();
	const steps = [];
	let release;
	const gate = new Promise(resolve => { release = resolve; });
	const first = queue.run('repo', async () => { steps.push('first'); await gate; throw new Error('failure'); });
	const second = queue.run('repo', async () => { steps.push('second'); });
	await queue.run('other', async () => { steps.push('other'); });
	assert.deepEqual(steps, ['first', 'other']);
	release();
	await assert.rejects(first, /failure/);
	await second;
	assert.deepEqual(steps, ['first', 'other', 'second']);
});

test('sync uses the selected branch and remote with fast-forward pull and no force push', async t => {
	const { remotes, syncBranch, syncTarget } = require('../out/git');
	const { root, base, repo } = await fixture(t);
	const remote = path.join(root, 'remote.git');
	const worktree = path.join(root, 'sync');
	const main = 'refs/heads/main';
	const head = await repo.resolve(main);
	await git(root, 'init', '--bare', '-q', remote);
	await git(base, 'remote', 'add', 'origin', remote);
	await repo.add('feat/sync', worktree, head, main);
	const branch = 'refs/heads/feat/sync';
	const target = { remote: 'origin', ref: branch };
	assert.deepEqual(await remotes(worktree), ['origin']);
	assert.equal(await syncTarget(worktree, branch), undefined);
	await syncBranch(worktree, branch, target, 'push', true);
	assert.deepEqual(await syncTarget(worktree, branch), target);
	assert.equal((await git(remote, '--git-dir=.', 'rev-parse', branch)).trim(), head);
	await assert.rejects(syncBranch(worktree, main, target, 'push', false), /checked-out branch changed/);

	await git(base, 'commit', '-qm', 'remote advance', '--allow-empty');
	await git(base, 'push', 'origin', main + ':' + branch);
	await syncBranch(worktree, branch, target, 'pull', false);
	assert.equal(await repo.resolve(branch), await repo.resolve(main));
	assert.equal(await repo.resolve(branch), (await git(remote, '--git-dir=.', 'rev-parse', branch)).trim());

	await git(base, 'commit', '-qm', 'remote divergence', '--allow-empty');
	await git(base, 'push', 'origin', main + ':' + branch);
	await git(worktree, 'commit', '-qm', 'local divergence', '--allow-empty');
	const local = await repo.resolve(branch);
	await assert.rejects(syncBranch(worktree, branch, target, 'pull', false), /fast-forward/);
	await assert.rejects(syncBranch(worktree, branch, target, 'push', false), /rejected/);
	assert.equal(await repo.resolve(branch), local);
	await git(worktree, 'config', 'branch.feat/sync.merge', main);
	await assert.rejects(syncBranch(worktree, branch, target, 'push', false), /upstream changed/);
});

test('status reports both change sides, rename paths, and ahead/behind from local refs', async t => {
	const { root, base, repo } = await fixture(t);
	const dst = path.join(root, 'linked');
	const head = await repo.resolve('refs/heads/main');
	await repo.add('feat/status', dst, head, 'refs/heads/main');
	await git(dst, 'branch', '--set-upstream-to=main');
	await git(dst, 'commit', '-qm', 'local ahead', '--allow-empty');
	await git(base, 'commit', '-qm', 'upstream ahead', '--allow-empty');
	await git(dst, 'mv', '--', 'same.md', '新 file\nline.md');
	await fs.appendFile(path.join(dst, '新 file\nline.md'), 'working');
	await fs.writeFile(path.join(dst, 'untracked.md'), 'new');
	const status = await repo.status(await repo.get(dst));
	assert.deepEqual([status.upstream, status.ahead, status.behind], ['main', 1, 1]);
	assert.deepEqual(status.changes, [
		{ path: '新 file\nline.md', previous: 'same.md', index: 'R', working: 'M' },
		{ path: 'untracked.md', index: '.', working: '?' },
	]);
});

test('move transfers index, working files and untracked files while retaining the exact backup', async t => {
	const { root, base, repo } = await fixture(t);
	const dst = path.join(root, '目标 checkout');
	const head = await repo.resolve('refs/heads/main');
	await repo.add('feat/move', dst, head, 'refs/heads/main');
	await fs.writeFile(path.join(base, 'old-backup'), 'old');
	await git(base, 'stash', 'push', '-u', '-m', 'prior backup');
	const old = (await git(base, 'rev-parse', 'refs/stash')).trim();
	await fs.writeFile(path.join(base, 'same.md'), 'staged\n');
	await git(base, 'add', 'same.md');
	await fs.appendFile(path.join(base, 'same.md'), 'working\n');
	await fs.writeFile(path.join(base, '新 file'), 'untracked');
	const source = { location: base, entry: await repo.get(base) };
	const target = { location: dst, entry: await repo.get(dst) };
	await fs.writeFile(path.join(dst, 'dirty'), 'target');
	await assert.rejects(repo.moveChanges(source, target, async () => {}), /target worktree must be clean/);
	assert.equal((await git(base, 'rev-parse', 'refs/stash')).trim(), old);
	await fs.unlink(path.join(dst, 'dirty'));
	const backup = await repo.moveChanges(source, target, async () => {});
	assert.notEqual(backup, old);
	assert.equal(await repo.dirty(source.entry), false);
	assert.equal(await git(dst, 'show', ':same.md'), 'staged\n');
	assert.equal(await fs.readFile(path.join(dst, 'same.md'), 'utf8'), 'staged\nworking\n');
	assert.equal(await fs.readFile(path.join(dst, '新 file'), 'utf8'), 'untracked');
	assert.deepEqual((await git(base, 'stash', 'list', '--format=%H')).trim().split('\n'), [backup, old]);
});

test('move failures leave the backup retrievable across worktrees', async t => {
	const { root, base, repo } = await fixture(t);
	const dst = path.join(root, 'target');
	const head = await repo.resolve('refs/heads/main');
	await repo.add('feat/conflicting-move', dst, head, 'refs/heads/main');
	const source = { location: base, entry: await repo.get(base) };
	await fs.writeFile(path.join(dst, '.gitignore'), 'ignored-file\n');
	await fs.writeFile(path.join(dst, 'same.md'), 'target\n');
	await git(dst, 'add', '--', '.gitignore', 'same.md');
	await git(dst, 'commit', '-qm', 'target edits');
	const target = { location: dst, entry: await repo.get(dst) };

	await fs.writeFile(path.join(dst, 'ignored-file'), 'leave alone');
	await fs.writeFile(path.join(base, 'ignored-file'), 'incoming');
	await assert.rejects(repo.moveChanges(source, target, async () => {}), /ignored path/);
	assert.equal(await fs.readFile(path.join(base, 'ignored-file'), 'utf8'), 'incoming');
	await fs.unlink(path.join(dst, 'ignored-file'));
	let checks = 0;
	await assert.rejects(repo.moveChanges(source, target, async () => {
		if (++checks === 2) {
			await fs.writeFile(path.join(dst, 'ignored-file'), 'leave alone');
		}
	}), /Backup stash retained: [0-9a-f]+.*ignored path/);
	assert.equal(await fs.readFile(path.join(dst, 'ignored-file'), 'utf8'), 'leave alone');
	assert.equal(await repo.dirty(source.entry), false);
	assert.equal(await git(dst, 'show', 'stash@{0}^3:ignored-file'), 'incoming');

	await fs.writeFile(path.join(base, 'same.md'), 'source\n');
	await assert.rejects(repo.moveChanges(source, target, async () => {}), /Backup stash retained: [0-9a-f]+/);
	assert.equal(await repo.dirty(source.entry), false);
	assert.equal(await git(dst, 'show', 'stash@{0}:same.md'), 'source\n');
});

test('file inventory includes live tracked and untracked paths from only the selected worktree', async t => {
	const { root, base, repo } = await fixture(t);
	const other = path.join(root, '另一个 worktree');
	const ref = 'refs/heads/main';
	await fs.writeFile(path.join(base, '.gitignore'), 'ignored.tmp\n');
	await fs.writeFile(path.join(base, 'deleted.txt'), 'delete me');
	await git(base, 'add', '--', '.gitignore', 'deleted.txt');
	await git(base, 'commit', '-qm', 'search fixture');
	await repo.add('feat/search', other, await repo.resolve(ref), ref);
	await fs.writeFile(path.join(base, 'only-main.txt'), 'main');
	await fs.mkdir(path.join(other, '中文 path'));
	await fs.writeFile(path.join(other, '中文 path', 'new file.ts'), 'linked');
	await fs.writeFile(path.join(other, 'ignored.tmp'), 'ignored');
	await fs.unlink(path.join(other, 'deleted.txt'));
	assert.deepEqual((await repo.listFiles(other)).sort(), ['.gitignore', 'same.md', '中文 path/new file.ts']);
});
