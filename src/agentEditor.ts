import { randomUUID } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as vscode from 'vscode';
import { contains } from './git';
import { message } from './stdioRpc';

export async function openTranscriptLink(value: unknown, cwd: string): Promise<void> {
	if (typeof value !== 'string') {
		return;
	}
	try {
		if (/^https?:\/\//i.test(value)) {
			await vscode.env.openExternal(vscode.Uri.parse(value, true));
			return;
		}
		const location = /(?::(\d+)(?::(\d+))?|#L(\d+)(?:C(\d+))?(?:-L\d+)?)$/.exec(value);
		const destination = location ? value.slice(0, location.index) : value;
		if (/^file:/i.test(destination) && !/^file:\/\/\/[^/\\?#][^\\?#]*$/i.test(destination)) {
			return;
		}
		const target = /^file:/i.test(destination) ? fileURLToPath(destination) : decodeURIComponent(destination);
		if (!target || target.startsWith('#') || /^[\\/]{2}/.test(target)
			|| (/^[a-z][a-z\d+.-]*:/i.test(target) && !path.isAbsolute(target))) {
			return;
		}
		const file = await realpath(path.resolve(cwd, target));
		if (!contains(cwd, file)) {
			const folders = (vscode.workspace.workspaceFolders ?? []).filter(folder => folder.uri.scheme === 'file');
			const roots = await Promise.allSettled(folders.map(folder => realpath(folder.uri.fsPath)));
			if (!roots.some(root => root.status === 'fulfilled' && contains(root.value, file))) {
				throw new Error('This link must point to a file in the current worktree or an open workspace folder.');
			}
		}
		if (!(await stat(file)).isFile()) {
			throw new Error('This link must point to a file.');
		}
		const document = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
		const line = Math.min(document.lineCount, Number(location?.[1] ?? location?.[3] ?? 1));
		const column = Math.min(document.lineAt(Math.max(0, line - 1)).text.length + 1, Number(location?.[2] ?? location?.[4] ?? 1));
		const position = document.validatePosition(new vscode.Position(Math.max(0, line - 1), Math.max(0, column - 1)));
		await vscode.window.showTextDocument(document, { selection: new vscode.Range(position, position) });
	} catch (error) {
		void vscode.window.showWarningMessage(`Could not open chat link. ${message(error)}`);
	}
}

function escapeHtml(text: string): string {
	return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

export function agentEditorHtml(
	webview: Pick<vscode.Webview, 'asWebviewUri' | 'cspSource'>, media: vscode.Uri, branch: string, cwd: string,
	options: { sidebarId?: string; key: string; agent: string; agentId?: string; files?: boolean; model?: boolean; mode?: 'chat' | 'home' | 'manager' },
): string {
	const nonce = randomUUID();
	const asset = (file: string) => webview.asWebviewUri(vscode.Uri.joinPath(media, file)).toString();
	const agentName = escapeHtml(options.agent);
	const agentId = escapeHtml(options.agentId ?? (options.agent === 'Antigravity' ? 'agy' : options.agent.toLowerCase()));
	const branchName = escapeHtml(branch);
	const cwdAttr = escapeHtml(cwd);
	const mode = options.mode ?? 'chat';
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; img-src data: blob:; script-src 'nonce-${nonce}'">
<link rel="stylesheet" href="${asset('webview.css')}">
<title>${mode === 'manager' ? 'Agent Manager' : mode === 'home' ? 'Agent' : `${agentName} · ${branchName}`}</title>
</head>
<body${options.sidebarId ? ' data-sidebar="true"' : ''}${options.files ? ' data-files="enabled"' : ''} data-mode="${mode}">
<div id="app" data-sidebar-id="${options.sidebarId ?? ''}" data-mode="${mode}" data-key="${escapeHtml(options.key)}" data-agent="${agentName}" data-agent-id="${agentId}" data-branch="${branchName}" data-cwd="${cwdAttr}" data-files="${options.files ? 'enabled' : 'disabled'}" data-model="${options.model === false ? 'disabled' : 'enabled'}"></div>
<script nonce="${nonce}" src="${asset('webview.js')}"></script>
</body>
</html>`;
}
