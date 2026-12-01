const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { git } = require('../out/git');

async function main() {
	const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'worktree-host-'));
	try {
		const base = path.join(root, 'main');
		await git(root, 'init', '-qb', 'main', base);
		for (const [key, value] of [
			['user.name', 'Worktree Host Test'], ['user.email', 'test@example.invalid'],
			['commit.gpgsign', 'false'], ['core.hooksPath', '/dev/null'],
		]) {
			await git(base, 'config', key, value);
		}
		await fs.writeFile(path.join(base, 'same.md'), 'base\n');
		await git(base, 'add', '--', 'same.md');
		await git(base, 'commit', '-qm', 'initial');
		await git(base, 'worktree', 'add', '-b', 'feat/a', '--', path.join(root, 'A 中文'));
		await git(base, 'worktree', 'add', '-b', 'feat/b', '--', path.join(root, 'B branch'));
		const workspace = path.join(root, 'test.code-workspace');
		await fs.writeFile(workspace, JSON.stringify({ folders: [{ path: 'A 中文' }, { path: 'B branch' }] }));
		const profile = path.join(root, 'profile');
		await fs.mkdir(path.join(profile, 'User'), { recursive: true });
		await fs.writeFile(path.join(profile, 'User', 'settings.json'), JSON.stringify({
			'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off',
			'window.nativeFullScreen': false, 'window.dialogStyle': 'custom', 'workbench.startupEditor': 'none',
			'extensions.autoUpdate': false, 'terminal.integrated.enablePersistentSessions': false,
		}));
		const code = process.env.WORKTREE_VSCODE ?? '/Applications/Visual Studio Code.app/Contents/MacOS/Code';
		const child = spawn(code, [
			'--user-data-dir=' + profile, '--extensions-dir=' + path.join(root, 'extensions'),
			'--extensionDevelopmentPath=' + path.resolve(__dirname, '..'),
			'--extensionTestsPath=' + path.join(__dirname, 'host.cjs'),
			'--disable-updates', '--skip-welcome', '--skip-release-notes', workspace,
		], { env: { ...process.env, WORKTREE_TEST_ROOT: root, WORKTREE_HOST_MARK: 'isolated' }, stdio: 'inherit' });
		const timeout = setTimeout(() => child.kill(), 90000);
		const codeResult = await new Promise((resolve, reject) => {
			child.on('error', reject);
			child.on('exit', resolve);
		}).finally(() => clearTimeout(timeout));
		process.stdout.write(await fs.readFile(path.join(root, 'host-results.txt'), 'utf8'));
		if (codeResult !== 0) { process.exitCode = 1; }
	} finally {
		await fs.rm(root, { recursive: true });
	}
}
main().catch(error => { console.error(error); process.exitCode = 1; });
