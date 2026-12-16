import { AgentDock, AgentPanel, Surface } from './agentPanel';
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { agentIcon } from './agentIcons';
import { FreehandBridge, startFreehandWebServer } from './freehandBridge';
import { available, canonical, contains } from './git';
import { directExecutable, Preset, SessionFocus } from './terminals';
import { WorktreeNode, worktreeName } from './tree';

export const freehandWebviewType = 'worktreeSidebar.freehandGui';

export interface FreehandPanelState {
	readonly cwd: string;
	readonly hash?: string;
}

export function useFreehandWeb(preset: Preset): boolean {
	return preset.id === 'freehand'
		&& vscode.workspace.getConfiguration('worktreeSidebar').get<string>('freehandInterface', 'web') !== 'tui';
}

export function readFreehandPanelState(value: unknown): FreehandPanelState | undefined {
	if (typeof value !== 'object' || value === null || !('cwd' in value) || typeof value.cwd !== 'string' || !value.cwd.trim()) {
		return undefined;
	}
	const hash = 'hash' in value && typeof value.hash === 'string' && /^#[A-Za-z0-9_.-]*$/.test(value.hash)
		? value.hash : undefined;
	return { cwd: value.cwd, hash };
}

function escapeHtml(text: string): string {
	return text
		.replaceAll('&', '&amp;')
		.replaceAll('<', '&lt;')
		.replaceAll('>', '&gt;')
		.replaceAll('"', '&quot;');
}

function loadingHtml(branch: string, cwd: string, hash: string): string {
	const nonce = randomUUID();
	const state = JSON.stringify({ cwd, hash }).replaceAll('<', '\\u003c');
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'">
<title>Freehand · ${escapeHtml(branch)}</title>
<style nonce="${nonce}">
html, body { margin: 0; padding: 0; width: 100%; height: 100%; background: var(--vscode-editor-background); color: var(--vscode-foreground); font-family: var(--vscode-font-family, sans-serif); font-size: var(--vscode-editor-font-size, var(--vscode-font-size, 14px)); line-height: 1.5; }
.wrap { display: flex; align-items: center; justify-content: center; width: 100%; height: 100%; color: var(--vscode-descriptionForeground); }
</style>
</head>
<body>
<div class="wrap">Starting Freehand Web UI…</div>
<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
vscode.setState(${state});
</script>
</body>
</html>`;
}

function errorHtml(branch: string, cwd: string, hash: string, detail: string): string {
	const nonce = randomUUID();
	const state = JSON.stringify({ cwd, hash }).replaceAll('<', '\\u003c');
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'">
<title>Freehand · ${escapeHtml(branch)}</title>
<style nonce="${nonce}">
html, body { margin: 0; padding: 0; width: 100%; height: 100%; background: var(--vscode-editor-background); color: var(--vscode-foreground); font-family: var(--vscode-font-family, sans-serif); font-size: var(--vscode-editor-font-size, var(--vscode-font-size, 14px)); line-height: 1.5; }
.wrap { max-width: 560px; margin: 48px auto; padding: 0 24px; }
h2 { margin: 0 0 8px; font-size: 1.15em; font-weight: 600; }
p { margin: 0 0 16px; color: var(--vscode-descriptionForeground); white-space: pre-wrap; word-break: break-word; }
.actions { display: flex; gap: 8px; }
button { border: 0; border-radius: 2px; padding: 6px 14px; cursor: pointer; font: inherit; background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
button:hover { background: var(--vscode-button-hoverBackground); }
button.secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
button.secondary:hover { background: var(--vscode-button-secondaryHoverBackground); }
</style>
</head>
<body>
<div class="wrap">
<h2>Could not open Freehand Web UI</h2>
<p>${escapeHtml(detail)}</p>
<div class="actions">
<button id="retry" type="button">Retry</button>
<button id="log" class="secondary" type="button">Show Log</button>
</div>
</div>
<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
vscode.setState(${state});
document.getElementById('retry')?.addEventListener('click', () => vscode.postMessage({ type: 'retry' }));
document.getElementById('log')?.addEventListener('click', () => vscode.postMessage({ type: 'showLog' }));
</script>
</body>
</html>`;
}

function frameHtml(branch: string, cwd: string, hash: string, url: string): string {
	const nonce = randomUUID();
	const origin = new URL(url).origin;
	const src = url + hash;
	const state = JSON.stringify({ cwd, hash }).replaceAll('<', '\\u003c');
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; frame-src ${escapeHtml(origin)}">
<title>Freehand · ${escapeHtml(branch)}</title>
<style nonce="${nonce}">
html, body, iframe { margin: 0; padding: 0; width: 100%; height: 100%; border: 0; overflow: hidden; background: var(--vscode-editor-background); }
iframe { display: block; }
</style>
</head>
<body>
<iframe src="${escapeHtml(src)}" allow="clipboard-read; clipboard-write" title="Freehand"></iframe>
<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
const state = ${state};
document.querySelector('iframe').addEventListener('load', () => vscode.postMessage({ type: 'ready' }));
vscode.setState(state);
window.addEventListener('message', event => {
  const frame = document.querySelector("iframe");
  if (event.source !== frame.contentWindow && event.data?.type === "addReference") {
    frame.contentWindow.postMessage(event.data, ${JSON.stringify(origin)});
    return;
  }
  if (event.source !== frame.contentWindow || event.origin !== ${JSON.stringify(origin)}) { return; }
  const data = event.data;
  if (data && data.type === 'freehandHash' && typeof data.hash === 'string') {
    state.hash = /^#[A-Za-z0-9_.-]*$/.test(data.hash) ? data.hash : '';
    vscode.setState(state);
    vscode.postMessage({ type: 'hash', hash: state.hash });
  }
});
</script>
</body>
</html>`;
}

export class FreehandGui implements vscode.Disposable {
	private readonly sessions = new Set<FreehandSession>();
	private readonly icon: ReturnType<typeof agentIcon>;
	private readonly bridge: FreehandBridge;

	constructor(
		extension: vscode.Uri,
		private readonly log: vscode.LogOutputChannel,
		private readonly onChange: () => void,
		private readonly dock?: AgentDock,
	) {
		this.icon = agentIcon(extension, 'freehand');
		this.bridge = new FreehandBridge(async (executable, cwd) => {
			const name = process.platform === 'win32' && !path.extname(executable) ? executable + '.exe' : executable;
			const resolved = await directExecutable(name);
			return startFreehandWebServer(resolved, cwd);
		}, detail => this.log.warn(detail));
	}

	private matching(cwd: string): FreehandSession[] {
		return [...this.sessions].filter(session => session.cwd === cwd).sort((a, b) => b.focused - a.focused);
	}

	count(node: WorktreeNode): number {
		return this.matching(node.location).length;
	}

	choices(node: WorktreeNode): SessionFocus[] {
		return this.matching(node.location).map(session => ({ label: session.panel.title, focus: () => session.focus() }));
	}

	inDirectory(location: string): boolean {
		return [...this.sessions].some(session => contains(location, session.cwd));
	}

	open(node: WorktreeNode, preset: Preset, fresh: boolean): void {
		const existing = fresh ? undefined : this.matching(node.location)[0];
		if (existing) {
			existing.focus();
		} else {
			this.create(node.location, worktreeName(node.entry), preset.executable);
		}
	}

	restore(panel: Surface, state: FreehandPanelState, branch: string, executable: string): void {
		this.create(state.cwd, branch, executable, state.hash ?? '', panel);
	}

	private create(cwd: string, branch: string, executable: string, hash = '', restored?: Surface): void {
		const number = 1 + Math.max(0, ...this.matching(cwd).map(session => session.number));
		const panel = new AgentPanel(cwd, freehandWebviewType, `Freehand · ${branch} #${number}`, {
			enableScripts: true,
			retainContextWhenHidden: true,
		}, restored, this.dock);
		panel.iconPath = this.icon;
		panel.updateSession(undefined, false, { agentId: 'freehand', isBlank: false });
		const session = new FreehandSession(this, this.bridge, panel, cwd, branch, executable, number, hash);
		this.sessions.add(session);
		panel.stateChanged();
		this.onChange();
		void session.start();
	}

	remove(session: FreehandSession): void {
		this.sessions.delete(session);
		this.onChange();
	}

	report(error: unknown): string {
		const text = error instanceof Error ? error.message : String(error);
		this.log.error(text);
		return text;
	}

	showLog(): void {
		this.log.show();
	}

	dispose(): void {
		for (const session of [...this.sessions]) {
			session.panel.dispose();
		}
		this.bridge.dispose();
	}
}

class FreehandSession {
	private closed = false;
	private panelToken?: string;
	focused = performance.now();

	constructor(
		private readonly gui: FreehandGui,
		private readonly bridge: FreehandBridge,
		readonly panel: AgentPanel,
		readonly cwd: string,
		readonly branch: string,
		readonly executable: string,
		readonly number: number,
		private hash: string,
	) {
		panel.onDidDispose(() => {
			this.closed = true;
			if (this.panelToken) {
				this.bridge.unregisterPanel(this.panelToken);
				this.panelToken = undefined;
			}
			this.gui.remove(this);
		});
		panel.onDidChangeViewState(() => {
			if (panel.active) {
				this.focused = performance.now();
			}
		});
		panel.serialize = () => ({ agent: 'freehand', state: { cwd: this.cwd, hash: this.hash || undefined } });
		panel.onMessage((value: unknown) => {
			if (typeof value !== 'object' || value === null || !('type' in value)) {
				return;
			}
			if (value.type === 'hash' && 'hash' in value && typeof value.hash === 'string' && /^#[A-Za-z0-9_.-]*$/.test(value.hash)) {
				this.hash = value.hash;
				this.panel.stateChanged();
			} else if (value.type === 'retry') {
				void this.start();
			} else if (value.type === 'showLog') {
				this.gui.showLog();
			}
		});
	}

	focus(): void {
		this.focused = performance.now();
		this.panel.reveal();
	}

	async start(): Promise<void> {
		if (this.closed) {
			return;
		}
		if (this.panelToken) {
			this.bridge.unregisterPanel(this.panelToken);
			this.panelToken = undefined;
		}
		this.panel.webview.options = { enableScripts: true };
		this.panel.webview.html = loadingHtml(this.branch, this.cwd, this.hash);
		try {
			if (!await available(this.cwd) || await canonical(this.cwd) !== this.cwd) {
				throw new Error('The Freehand worktree directory changed or is unavailable. Reopen it from Worktrees.');
			}
			const registration = await this.bridge.registerPanel(this.cwd, this.executable);
			if (this.closed) {
				this.bridge.unregisterPanel(registration.token);
				return;
			}
			this.panelToken = registration.token;
			const externalUri = await vscode.env.asExternalUri(vscode.Uri.parse(registration.url));
			const iframeUrl = externalUri.toString(true);
			this.panel.webview.options = {
				enableScripts: true,
				portMapping: [{ webviewPort: registration.port, extensionHostPort: registration.port }],
			};
			this.panel.render = () => frameHtml(this.branch, this.cwd, this.hash, iframeUrl);
			this.panel.webview.html = this.panel.render();
		} catch (error) {
			if (this.closed) {
				return;
			}
			const detail = this.gui.report(error);
			this.panel.webview.html = errorHtml(this.branch, this.cwd, this.hash, detail);
		}
	}
}
