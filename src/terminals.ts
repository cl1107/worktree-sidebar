import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { agentIcon } from './agentIcons';
import { contains } from './git';
import { WorktreeNode, worktreeName } from './tree';

export interface Preset {
	id: string;
	name: string;
	executable: string;
	args: string[];
	interactiveShell?: boolean;
}

function isPreset(value: unknown): value is Preset {
	return typeof value === 'object' && value !== null
		&& 'id' in value && typeof value.id === 'string' && !!value.id.trim()
		&& 'name' in value && typeof value.name === 'string' && !!value.name.trim()
		&& 'executable' in value && typeof value.executable === 'string' && !!value.executable.trim() && !value.executable.includes('\0')
		&& 'args' in value && Array.isArray(value.args) && value.args.every(arg => typeof arg === 'string' && !arg.includes('\0'))
		&& (!('interactiveShell' in value) || typeof value.interactiveShell === 'boolean');
}

export const primaryAgents = ['codex', 'freehand', 'agy', 'copilot'];
export const agentCommands = [...primaryAgents, 'grok'];

const builtinPresets: readonly Preset[] = [
	{ id: 'codex', name: 'Codex', executable: 'codex', args: [] },
	{ id: 'freehand', name: 'Freehand', executable: 'freehand', args: [] },
	{ id: 'agy', name: 'Antigravity', executable: 'agy', args: [], interactiveShell: true },
	{ id: 'copilot', name: 'Copilot CLI', executable: 'copilot', args: [] },
	{ id: 'grok', name: 'Grok', executable: 'grok', args: [] },
];

const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

export async function directExecutable(name: string): Promise<string> {
	const candidates = path.isAbsolute(name) ? [name] : path.basename(name) === name && name !== '.' && name !== '..'
		? [
			...(process.env.PATH ?? '').split(path.delimiter).filter(dir => path.isAbsolute(dir)).map(dir => path.join(dir, name)),
			...(process.platform !== 'win32' && ['freehand', 'agy', 'grok', 'codex', 'copilot'].includes(name) ? [path.join(os.homedir(), '.local', 'bin', name)] : []),
		]
		: [];
	for (const candidate of candidates) {
		try {
			await access(candidate, constants.X_OK);
			if ((await stat(candidate)).isFile()) {
				return candidate;
			}
		} catch (error) {
			if (!(error instanceof Error) || !('code' in error) || !['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(String(error.code))) {
				throw error;
			}
		}
	}
	throw new Error(`Executable not found: ${name}. Use an absolute executable path or a command on the VS Code PATH.`);
}

type ManagedTerminal = { repo: string; location: string; cwd: string; agent?: { id: string; number: number; counterKey: string } };
export type SessionFocus = { label: string; focus(): void };
export type SessionChoice = vscode.QuickPickItem & {
	run?(): void | Thenable<unknown>;
	runInSidebar?(): void | Thenable<unknown>;
};

export class Terminals implements vscode.Disposable {
	private readonly managed = new Map<vscode.Terminal, ManagedTerminal>();
	private readonly counters = new Map<string, number>();
	private readonly focused = new Map<vscode.Terminal, number>();
	private sequence = 0;
	private readonly listeners: vscode.Disposable[];

	constructor(private readonly extension: vscode.Uri, private readonly onChange: () => void) {
		this.listeners = [
			vscode.window.onDidCloseTerminal(terminal => {
				this.focused.delete(terminal);
				const info = this.managed.get(terminal);
				if (this.managed.delete(terminal)) {
					const key = info?.agent?.counterKey;
					if (key && ![...this.managed.values()].some(value => value.agent?.counterKey === key)) {
						this.counters.delete(key);
					}
					this.onChange();
				}
			}),
			vscode.window.onDidChangeActiveTerminal(terminal => {
				if (terminal && this.managed.has(terminal)) {
					this.focused.set(terminal, ++this.sequence);
				}
			}),
		];
	}

	count(node: WorktreeNode): number {
		return this.sessions(node).length;
	}

	inDirectory(location: string): number {
		return [...this.managed.values()].filter(terminal => contains(location, terminal.cwd) || terminal.location === location).length;
	}

	private presets(): Preset[] {
		const config = vscode.workspace.getConfiguration('worktreeSidebar');
		const inspected = config.inspect<unknown>('agentPresets');
		const customized = inspected?.globalValue !== undefined
			|| inspected?.workspaceValue !== undefined
			|| inspected?.workspaceFolderValue !== undefined;
		const presets = config.get<unknown>('agentPresets');
		if (!customized && presets === undefined) {
			return builtinPresets.map(preset => ({ ...preset, args: [...preset.args] }));
		}
		if (!Array.isArray(presets) || !presets.every(isPreset) || new Set(presets.map(preset => preset.id)).size !== presets.length) {
			throw new Error('Agent presets need valid names, executables, argument arrays and unique IDs.');
		}
		if (!customized && builtinPresets.some(builtin => !presets.some(preset => preset.id === builtin.id))) {
			return builtinPresets.map(preset => ({ ...preset, args: [...preset.args] }));
		}
		return presets;
	}

	private defaultPreset(id: string): Preset | undefined {
		const defaults = vscode.workspace.getConfiguration('worktreeSidebar').inspect<unknown>('agentPresets')?.defaultValue;
		const configured = Array.isArray(defaults) ? defaults.filter(isPreset).find(preset => preset.id === id) : undefined;
		if (configured) {
			return configured;
		}
		const builtin = builtinPresets.find(preset => preset.id === id);
		return builtin ? { ...builtin, args: [...builtin.args] } : undefined;
	}

	get(id: string): Preset {
		const preset = this.presets().find(preset => preset.id === id) ?? this.defaultPreset(id);
		if (!preset) {
			throw new Error(`Configure the ${id} preset in Worktrees settings or restore the default presets.`);
		}
		return preset;
	}

	async pick(title?: string): Promise<Preset | undefined> {
		const presets = this.presets();
		if (!presets.length) {
			if (await vscode.window.showInformationMessage(
				'No Agent presets configured.',
				'Open Settings',
			) === 'Open Settings') {
				await vscode.commands.executeCommand('workbench.action.openSettings', 'worktreeSidebar.agentPresets');
			}
			return;
		}
		const builtinOrder = ['codex', 'agy', 'copilot', 'freehand', 'grok'];
		const builtinSet = new Set(builtinOrder);
		const builtins = builtinOrder
			.map(id => presets.find(preset => preset.id === id))
			.filter((preset): preset is Preset => Boolean(preset));
		const custom = presets.filter(preset => !builtinSet.has(preset.id));
		const items: (vscode.QuickPickItem & { preset?: Preset })[] = builtins.map(preset => ({
			label: preset.name,
			description: preset.executable,
			preset,
		}));
		if (custom.length) {
			items.push({ label: 'Custom Presets', kind: vscode.QuickPickItemKind.Separator });
			for (const preset of custom) {
				items.push({ label: preset.name, description: preset.executable, preset });
			}
		}
		return (await vscode.window.showQuickPick(items, {
			title,
			placeHolder: 'Select an Agent TUI preset',
		}))?.preset;
	}

	openTerminals(node: WorktreeNode): vscode.Terminal[] {
		return this.sessions(node).map(([terminal]) => terminal);
	}

	private sessions(node: WorktreeNode): [vscode.Terminal, ManagedTerminal][] {
		return [...this.managed].filter(([terminal, info]) => !terminal.exitStatus &&
			info.repo === node.parent.repo.id && info.location === node.location)
			.sort(([a], [b]) => (this.focused.get(b) ?? 0) - (this.focused.get(a) ?? 0));
	}

	sessionChoices(
		node: WorktreeNode,
		editors: SessionFocus[],
		start: (preset: Preset) => Promise<void>,
		sidebar?: { canDock(preset: Preset): boolean; start(preset: Preset): Promise<void>; button: vscode.QuickInputButton },
	): SessionChoice[] {
		const sessions = this.sessions(node).filter(([, info]) => !!info.agent);
		const choices: SessionChoice[] = [];
		if (editors.length) {
			choices.push({ label: 'Open Agent Editors', kind: vscode.QuickPickItemKind.Separator });
			for (const editor of editors) {
				choices.push({ label: editor.label, run: editor.focus });
			}
		}
		if (sessions.length) {
			choices.push({ label: 'Open Agent Terminals', kind: vscode.QuickPickItemKind.Separator });
			for (const [terminal] of sessions) {
				choices.push({ label: terminal.name, run: () => {
					if (terminal.exitStatus || !this.managed.has(terminal)) {
						throw new Error('This Agent terminal has closed. Open the session menu again.');
					}
					this.focus(terminal);
				} });
			}
		}
		const presets = this.presets();
		if (presets.length) {
			choices.push({ label: 'New Session', kind: vscode.QuickPickItemKind.Separator });
			for (const preset of presets) {
				const dockable = Boolean(sidebar?.canDock(preset));
				choices.push({
					label: `New ${preset.name} Session`,
					buttons: dockable && sidebar ? [sidebar.button] : undefined,
					run: () => start(preset),
					runInSidebar: dockable && sidebar ? () => sidebar.start(preset) : undefined,
				});
			}
		}
		return choices;
	}

	private focus(terminal: vscode.Terminal): void {
		this.focused.set(terminal, ++this.sequence);
		terminal.show();
	}

	async open(node: WorktreeNode, cwd: string, fresh: boolean, preset?: Preset): Promise<void> {
		const id = preset?.id;
		const repo = node.parent.repo.id;
		const existing = this.sessions(node).find(([, info]) => info.cwd === cwd && info.agent?.id === id)?.[0];
		if (!fresh && existing) {
			this.focus(existing);
			return;
		}

		const location = vscode.workspace.getConfiguration('worktreeSidebar').get('terminalLocation') === 'panel'
			? vscode.TerminalLocation.Panel : vscode.TerminalLocation.Editor;
		const options: vscode.TerminalOptions = {
			cwd,
			name: `${preset?.name ?? 'Terminal'} · ${cwd === node.location ? worktreeName(node.entry) : path.basename(cwd)}`,
			location,
			isTransient: true,
		};
		if (preset?.interactiveShell) {
			const shell = vscode.env.shell;
			if (!['bash', 'zsh'].includes(path.basename(shell))) {
				throw new Error('Interactive presets require Bash or Zsh. Use a direct executable for other shells.');
			}
			// A simple unquoted command word enables alias expansion. Everything else is literal.
			const executable = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(preset.executable) ? preset.executable : quote(preset.executable);
			options.shellPath = shell;
			options.shellArgs = ['-i', '-c', [executable, ...preset.args.map(quote)].join(' ')];
		} else if (preset) {
			options.shellPath = await directExecutable(preset.executable);
			options.shellArgs = preset.args;
		}
		let agent: ManagedTerminal['agent'];
		if (id) {
			const counterKey = JSON.stringify([repo, node.location, id]);
			const number = (this.counters.get(counterKey) ?? 0) + 1;
			agent = { id, number, counterKey };
			if (id === 'codex' || id === 'grok' || id === 'agy' || id === 'freehand') {
				options.iconPath = agentIcon(this.extension, id);
			} else {
				options.iconPath = new vscode.ThemeIcon(id === 'copilot' ? 'copilot' : 'hubot');
			}
			options.name += ` #${number}`;
		}
		const terminal = vscode.window.createTerminal(options);
		if (agent) {
			this.counters.set(agent.counterKey, agent.number);
		}
		this.managed.set(terminal, { repo, location: node.location, cwd, agent });
		this.focus(terminal);
		this.onChange();
	}

	dispose(): void {
		this.listeners.forEach(listener => listener.dispose());
		this.managed.clear();
		this.counters.clear();
		this.focused.clear();
	}
}
