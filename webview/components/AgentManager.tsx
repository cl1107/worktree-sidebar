import { createSignal, For, Show, onSettled } from 'solid-js';
import type { JSX } from '@solidjs/web';

type Action = 'install' | 'update' | 'login';
type AgentRow = {
	id: string; name: string; mode: string; state: 'installed' | 'missing' | 'connected' | 'unavailable';
	executable?: string; version?: string; detail?: string; commands: Partial<Record<Action, string>>;
};
type Pending = { id: string; name: string; action: Action; command: string };
const labels = { installed: 'Installed', missing: 'Not found', connected: 'Host reachable', unavailable: 'Unavailable' };
const actionLabels = { install: 'Install', update: 'Update', login: 'Sign in' };

export function AgentManager(): JSX.Element {
	const vscode = typeof window.acquireVsCodeApi === 'function' ? window.acquireVsCodeApi() : undefined;
	const post = (value: Record<string, unknown>) => {
		// Manager messages have their own host-side validated protocol.
		(vscode as unknown as { postMessage(value: Record<string, unknown>): void } | undefined)?.postMessage(value);
	};
	const [rows, setRows] = createSignal<AgentRow[]>([]);
	const [loading, setLoading] = createSignal(true);
	const [running, setRunning] = createSignal<string[]>([]);
	const [notice, setNotice] = createSignal('');
	const [pending, setPending] = createSignal<Pending | undefined>(undefined);
	onSettled(() => {
		const listener = (event: MessageEvent) => {
			const data = event.data;
			if (data?.type !== 'agentManagerState') return;
			setRows(data.rows ?? []);
			setLoading(Boolean(data.loading));
			setRunning(data.running ?? []);
			if (data.notice) setNotice(data.notice);
		};
		window.addEventListener('message', listener);
		post({ type: 'ready' });
		return () => window.removeEventListener('message', listener);
	});
	const request = (row: AgentRow, action: Action) => {
		const command = row.commands[action];
		if (command) setPending({ id: row.id, name: row.name, action, command });
	};
	const confirm = () => {
		const item = pending();
		if (!item) return;
		post({ type: 'runAgentAction', id: item.id, action: item.action, command: item.command, confirmed: true });
		setPending(undefined);
	};
	return <main class="agent-manager">
		<header class="agent-manager-header">
			<div><h1>Agent Manager</h1><p>Manage agent runtimes on the VS Code extension host.</p></div>
			<button type="button" disabled={loading()} onClick={() => { setLoading(true); post({ type: 'refreshAgents' }); }}>Refresh</button>
		</header>
		<p class="agent-manager-summary" role="status">{loading() ? 'Checking local runtimes…' : rows().filter(row => row.state === 'installed' || row.state === 'connected').length + ' of ' + rows().length + ' runtimes detected'}</p>
		<p class="agent-manager-muted">Agents are installed separately. Detection does not verify account sign-in or protocol compatibility. Finish installation in the terminal, then refresh. Close the terminal to clear its running status.</p>
		<Show when={notice()}><p class="agent-manager-notice" role="status">{notice()}</p></Show>
		<Show when={pending()}><section class="agent-manager-confirm" role="region" aria-label="Confirm agent command">
			<h2>{actionLabels[pending()!.action]} {pending()!.name}</h2>
			<p>The following command will run in a visible terminal in your home directory with your user permissions. Review it before continuing.</p>
			<pre>{pending()!.command}</pre>
			<div class="agent-manager-actions"><button type="button" onClick={confirm}>Run in Terminal</button><button type="button" class="ghost" onClick={() => setPending(undefined)}>Cancel</button></div>
		</section></Show>
		<div class="agent-manager-list">
			<For each={rows()}>{row => <section class="agent-manager-row">
				<div class="agent-manager-row-main">
					<h2>{row.name}</h2><span class="agent-manager-muted">{row.mode}</span>
					<span class={'agent-manager-state ' + row.state}>{labels[row.state]}{row.version ? ' · ' + row.version : ''}</span>
					<Show when={row.executable}><code class="agent-manager-path">{row.executable}</code></Show>
					<Show when={row.detail}><p class="agent-manager-muted">{row.detail}</p></Show>
				</div>
				<div class="agent-manager-actions">
					<Show when={running().includes(row.id)}><span role="status">Terminal open</span></Show>
					<For each={(['install', 'update', 'login'] as const).filter(action => Boolean(row.commands[action]))}>{action =>
						<button type="button" disabled={loading() || running().includes(row.id)} onClick={() => request(row, action)}>{actionLabels[action]}</button>
					}</For>
					<button type="button" class="ghost" onClick={() => post({ type: 'agentSettings', id: row.id })}>{row.id === 'copilot-host' ? 'Configure' : 'Set CLI Path'}</button>
					<button type="button" class="ghost" onClick={() => post({ type: 'agentDocs', id: row.id })}>Docs</button>
				</div>
			</section>}</For>
		</div>
	</main>;
}
