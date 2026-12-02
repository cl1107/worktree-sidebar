import { randomUUID } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { contains } from './git';
import { message } from './stdioRpc';

export function markdownAssets(extension: vscode.Uri): vscode.Uri {
	return vscode.Uri.joinPath(extension, 'node_modules', 'markdown-it', 'dist');
}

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
		const target = decodeURIComponent(location ? value.slice(0, location.index) : value);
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
	webview: vscode.Webview, media: vscode.Uri, markdown: vscode.Uri, branch: string, cwd: string,
	options: { agent: string; files?: boolean; model?: boolean },
): string {
	const nonce = randomUUID();
	const asset = (file: string) => webview.asWebviewUri(vscode.Uri.joinPath(media, file)).toString();
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; img-src data: blob:; script-src 'nonce-${nonce}'">
<link rel="stylesheet" href="${asset('codex.css')}">
<link rel="stylesheet" href="${asset('chatCompletion.css')}">
<link rel="stylesheet" href="${asset('chatImages.css')}">
<title>${escapeHtml(options.agent)} · ${escapeHtml(branch)}</title>
</head>
<body${options.files ? ' data-files="enabled"' : ''}>
<header>
	<div class="worktree" title="${escapeHtml(cwd)}"><span class="agent-name">${escapeHtml(options.agent)}</span><strong id="chat-title" data-branch="${escapeHtml(branch)}">${escapeHtml(branch)}</strong></div>
	<div class="header-actions">
		<button id="new-chat" class="secondary" type="button">New chat</button>
		<button id="history" type="button">History</button>
		<button id="chat-actions" class="secondary" type="button" aria-label="Chat actions" title="Chat actions">⋯</button>
	</div>
</header>
<main id="scroll">
	<button id="older" type="button" hidden>Load earlier messages</button>
	<div id="empty">Start a conversation with ${escapeHtml(options.agent)}</div>
	<div id="transcript"></div>
</main>
<section id="approvals" aria-label="${escapeHtml(options.agent)} requests"></section>
<form id="composer">
	<div id="chat-status">
		<div id="status" role="status"></div>
		<meter id="context-usage" min="0" max="100" aria-label="Context usage" hidden></meter>
	</div>
	<div id="error" role="alert" hidden></div>
	<div id="queued" aria-label="Queued messages" hidden></div>
	<div id="composer-box">
		<ul id="chat-images" aria-label="Image attachments" hidden></ul>
		<div id="chat-image-error" role="alert" hidden></div>
		<ul id="attachments" aria-label="Attached worktree files" hidden></ul>
		<textarea id="prompt" aria-label="Message ${escapeHtml(options.agent)}" placeholder="Message ${escapeHtml(options.agent)}" rows="2"></textarea>
		<div id="actions">
			<div class="composer-tools">
				<button id="chat-image-add" class="secondary" type="button" aria-label="Attach images" title="Attach images">+</button>
				<input id="chat-image-input" type="file" multiple hidden>
				<button id="reference" class="secondary" type="button" aria-label="Reference a file or component" title="Reference a file or component">@</button>
				<button id="skill" class="secondary" type="button" aria-label="Choose a skill or command">Skill</button>
				<button id="permissions" class="secondary" type="button" aria-label="Choose chat permissions">Permissions</button>
			</div>
			${options.model ? '<button id="model" class="secondary" type="button" aria-label="Choose model and reasoning effort">Model</button>' : ''}
			<button id="steer" class="secondary" type="button" title="Send to the running turn" hidden>Steer</button>
			<button id="stop" type="button" hidden>Stop</button>
			<button id="send" type="submit" aria-label="Send message" title="Send message" disabled>↑</button>
		</div>
	</div>
</form>
<script nonce="${nonce}" src="${webview.asWebviewUri(vscode.Uri.joinPath(markdown, 'markdown-it.min.js')).toString()}"></script>
<script nonce="${nonce}" src="${asset('chatCompletion.js')}"></script>
<script nonce="${nonce}" src="${asset('chatImages.js')}"></script>
<script nonce="${nonce}" src="${asset('codex.js')}"></script>
</body>
</html>`;
}
