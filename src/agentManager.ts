import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import * as vscode from 'vscode';
import { agentEditorHtml } from './agentEditor';
import { connectCopilot } from './copilotGui';
import { directExecutable, Terminals } from './terminals';

const exec = promisify(execFile);
const providers = [
	{ id: 'codex', name: 'Codex', executable: 'codex', mode: 'App Server / TUI', docs: 'https://github.com/openai/codex', install: 'npm install -g @openai/codex', npm: '@openai/codex', login: 'codex login' },
	{ id: 'agy', name: 'Antigravity', executable: 'agy', mode: 'ACP / TUI', docs: 'https://antigravity.google/docs/getting-started/', install: 'curl -fsSL https://antigravity.google/cli/install.sh | bash', update: 'agy update', login: 'agy' },
	{ id: 'freehand', name: 'Freehand', executable: 'freehand', mode: 'Web UI / TUI', docs: 'https://github.com/microsoft/FreeHand', install: 'curl -LsSf https://raw.githubusercontent.com/microsoft/FreeHand/main/install.sh | sh', update: 'freehand update', login: 'freehand login' },
	{ id: 'copilot', name: 'Copilot CLI', executable: 'copilot', mode: 'TUI', docs: 'https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli', install: 'npm install -g @github/copilot', npm: '@github/copilot', login: 'copilot' },
	{ id: 'grok', name: 'Grok', executable: 'grok', mode: 'TUI', docs: 'https://docs.grok.com/build/overview', install: 'curl -fsSL https://x.ai/cli/unified/install.sh | bash', update: 'grok update', login: 'grok' },
] as const;
type Provider = typeof providers[number];
type Action = 'install' | 'update' | 'login';
type AgentStatus = { id: string; name: string; mode: string; state: 'installed' | 'missing' | 'connected' | 'unavailable'; executable?: string; version?: string; detail?: string; commands: Partial<Record<Action, string>> };
function shellQuote(value: string): string { return "'" + value.replaceAll("'", "'\\''") + "'"; }
const supported = () => process.platform === 'darwin' || process.platform === 'linux';

export class AgentManager implements vscode.Disposable {
	private panel?: vscode.WebviewPanel;
	private readonly running = new Map<string, vscode.Terminal>();
	private readonly listeners: vscode.Disposable[];
	private generation = 0;
	private statuses: AgentStatus[] = [];

	constructor(private readonly media: vscode.Uri, private readonly terminals: Terminals, private readonly changed: () => void) {
		this.listeners = [
			vscode.window.onDidCloseTerminal(terminal => {
				for (const [id, running] of this.running) {
					if (running !== terminal) continue;
					this.running.delete(id);
					void this.refresh();
					this.changed();
				}
			}),
			vscode.workspace.onDidChangeConfiguration(event => {
				if (event.affectsConfiguration('worktreeSidebar.agentPresets')) void this.refresh();
			}),
		];
	}

	async requireCli(id: string): Promise<string> {
		const executable = this.terminals.get(id).executable;
		const name = process.platform === 'win32' && !path.extname(executable) ? executable + '.exe' : executable;
		return directExecutable(name);
	}

	private async detect(provider: Provider): Promise<AgentStatus> {
		const base = { id: provider.id, name: provider.name, mode: provider.mode };
		let executable: string;
		try {
			executable = await this.requireCli(provider.id);
		} catch (error) {
			// Never offer installation over a user's explicitly configured executable.
			let defaultPreset = false;
			try { defaultPreset = this.terminals.get(provider.id).executable === provider.executable; } catch {}
			return { ...base, state: 'missing', detail: String(error), commands: supported() && defaultPreset ? { install: provider.install } : {} };
		}
		let version: string | undefined;
		let detail: string | undefined;
		try {
			const result = await exec(executable, ['--version'], { cwd: os.homedir(), timeout: 5000, maxBuffer: 65536 });
			version = (result.stdout.trim() || result.stderr.trim()).split(/\r?\n/)[0].slice(0, 160);
		} catch { detail = 'Executable found; version could not be read. Sign-in and protocol readiness are not verified.'; }
		const commands: AgentStatus['commands'] = {};
		if (supported()) {
			// Use the exact detected binary for native commands, not a shell alias.
			const binary = shellQuote(executable);
			commands.login = provider.login === provider.executable ? binary : binary + ' login';
			if ('update' in provider) commands.update = binary + ' update';
			else if ('npm' in provider) {
				const resolved = await realpath(executable).catch(() => executable);
				if (resolved.includes('/node_modules/' + provider.npm + '/')) commands.update = 'npm install -g ' + provider.npm;
			}
		}
		return { ...base, state: 'installed', executable, version, detail, commands };
	}

	private async detectHost(): Promise<AgentStatus> {
		const base = { id: 'copilot-host', name: 'Copilot', mode: 'VS Code Agent Host', commands: {} };
		try {
			const transport = await connectCopilot();
			await transport.close();
			return { ...base, state: 'connected', detail: 'Local Agent Host socket is reachable; Copilot entitlement is checked by VS Code.' };
		} catch (error) {
			return { ...base, state: 'unavailable', detail: String(error) };
		}
	}

	private post(loading = false, notice?: string) {
		void this.panel?.webview.postMessage({ type: 'agentManagerState', loading, rows: this.statuses, running: [...this.running.keys()], notice });
	}

	async refresh() {
		if (!this.panel) return;
		const generation = ++this.generation;
		this.post(true);
		const rows = await Promise.all([this.detectHost(), ...providers.map(provider => this.detect(provider))]);
		if (generation !== this.generation || !this.panel) return;
		this.statuses = [rows[1], rows[2], rows[3], rows[0], rows[4], rows[5]];
		this.post();
	}

	open() {
		if (this.panel) { this.panel.reveal(vscode.ViewColumn.One); void this.refresh(); return; }
		const panel = vscode.window.createWebviewPanel('worktreeSidebar.agentManager', 'Agent Manager', vscode.ViewColumn.One, {
			enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [this.media],
		});
		this.panel = panel;
		panel.webview.html = agentEditorHtml(panel.webview, this.media, '', '', { key: 'agent-manager', agent: 'Agent Manager', mode: 'manager' });
		const receive = panel.webview.onDidReceiveMessage(value => {
			void this.handle(value).catch(error => this.post(false, String(error)));
		});
		panel.onDidDispose(() => {
			receive.dispose();
			if (this.panel === panel) { this.panel = undefined; ++this.generation; }
		});
	}

	private async handle(value: unknown) {
		if (!value || typeof value !== 'object') return;
		const msg = value as Record<string, unknown>;
		if (msg.type === 'ready' || msg.type === 'refreshAgents') { await this.refresh(); return; }
		if (msg.type === 'agentSettings') {
			await vscode.commands.executeCommand('workbench.action.openSettings', msg.id === 'copilot-host' ? 'agent host' : 'worktreeSidebar.agentPresets');
			return;
		}
		const provider = providers.find(item => item.id === msg.id);
		if (msg.type === 'agentDocs') {
			const url = provider?.docs ?? (msg.id === 'copilot-host' ? 'https://code.visualstudio.com/docs/copilot/overview' : undefined);
			if (url) await vscode.env.openExternal(vscode.Uri.parse(url));
			return;
		}
		if (msg.type !== 'runAgentAction' || !provider || msg.confirmed !== true || !supported()
			|| (msg.action !== 'install' && msg.action !== 'update' && msg.action !== 'login') || this.running.has(provider.id)) return;
		const action = msg.action;
		// Recheck state at execution time. Commands must originate from the host registry, never from the webview.
		const status = await this.detect(provider);
		const command = status.commands[action];
		if (!command || command !== msg.command || this.running.has(provider.id)) { await this.refresh(); return; }
		const terminal = vscode.window.createTerminal({ name: provider.name + ' · ' + action, cwd: os.homedir(), location: vscode.TerminalLocation.Panel, isTransient: true });
		this.running.set(provider.id, terminal);
		terminal.show();
		terminal.sendText(command, true);
		this.post(false, 'Follow the terminal output. Close the terminal or select Refresh after completion.');
	}

	dispose() {
		for (const listener of this.listeners) listener.dispose();
		this.panel?.dispose();
	}
}
