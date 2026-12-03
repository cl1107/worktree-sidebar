import { randomUUID } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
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

const icons = {
	plus: '<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3.25v9.5M3.25 8h9.5"/></svg>',
	history: '<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8a5 5 0 1 0 1.46-3.54L3 5.92"/><path d="M3 3.25v2.67h2.67"/><path d="M8 5.25V8l2 1.25"/></svg>',
	more: '<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><circle cx="3.5" cy="8" r="1.1" fill="currentColor" stroke="none"/><circle cx="8" cy="8" r="1.1" fill="currentColor" stroke="none"/><circle cx="12.5" cy="8" r="1.1" fill="currentColor" stroke="none"/></svg>',
	image: '<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><rect x="2.25" y="2.75" width="11.5" height="10.5" rx="2"/><circle cx="5.75" cy="6" r="1"/><path d="M3 11.75l3.25-3.25 2.5 2.5 1.75-1.75 2.5 2.5"/></svg>',
	at: '<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="2.25"/><path d="M10.25 8v.75a1.75 1.75 0 0 0 3.5 0V8a5.75 5.75 0 1 0-2.5 4.75"/></svg>',
	skill: '<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M9.75 2.75 6.25 13.25"/></svg>',
	shield: '<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.25 12.75 4v3.75c0 3.05-2.05 5.25-4.75 6-2.7-.75-4.75-2.95-4.75-6V4z"/></svg>',
	chevron: '<svg class="icon icon-chevron" viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 6.5 8 10l3.5-3.5"/></svg>',
	thinking: '<svg class="icon icon-effort" viewBox="0 0 16 16" aria-hidden="true"><path d="M6.25 12.25h3.5M6.75 14h2.5M5.75 9.75c-.95-.78-1.5-1.88-1.5-3.1a3.75 3.75 0 1 1 7.5 0c0 1.22-.55 2.32-1.5 3.1-.45.37-.75.9-.75 1.5h-3c0-.6-.3-1.13-.75-1.5Z"/></svg>',
	search: '<svg class="icon icon-search" viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4.25"/><path d="m10.25 10.25 3 3"/></svg>',
	steer: '<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.25 3.5v4.25a2 2 0 0 0 2 2h7.25"/><path d="m9.75 7 2.75 2.75-2.75 2.75"/></svg>',
	stop: '<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><rect x="4" y="4" width="8" height="8" rx="1.5" fill="currentColor" stroke="none"/></svg>',
	arrowUp: '<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 12.5V3.75"/><path d="M4.25 7.25 8 3.5l3.75 3.75"/></svg>',
	contextRing: '<svg class="context-ring" viewBox="0 0 16 16" aria-hidden="true"><circle class="context-ring-track" cx="8" cy="8" r="6"/><circle class="context-ring-fill" cx="8" cy="8" r="6"/></svg>',
} as const;

export function agentEditorHtml(
	webview: vscode.Webview, media: vscode.Uri, markdown: vscode.Uri, branch: string, cwd: string,
	options: { agent: string; files?: boolean; model?: boolean },
): string {
	const nonce = randomUUID();
	const asset = (file: string) => webview.asWebviewUri(vscode.Uri.joinPath(media, file)).toString();
	const agentName = escapeHtml(options.agent);
	const branchName = escapeHtml(branch);
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; img-src data: blob:; script-src 'nonce-${nonce}'">
<link rel="stylesheet" href="${asset('codex.css')}">
<link rel="stylesheet" href="${asset('chatCompletion.css')}">
<link rel="stylesheet" href="${asset('chatImages.css')}">
<title>${agentName} · ${branchName}</title>
</head>
<body${options.files ? ' data-files="enabled"' : ''}>
<header>
	<div class="worktree" title="${escapeHtml(cwd)}">
		<span class="agent-name">${agentName}</span>
		<span class="worktree-sep" aria-hidden="true">·</span>
		<strong id="chat-title" data-branch="${branchName}">${branchName}</strong>
	</div>
	<div class="header-actions">
		<button id="new-chat" class="ghost" type="button" title="Start a new chat">${icons.plus}<span>New chat</span></button>
		<button id="history" class="ghost" type="button" title="Browse session history">${icons.history}<span>History</span></button>
		<button id="chat-actions" class="ghost icon-btn" type="button" aria-label="Chat actions" title="Chat actions">${icons.more}</button>
	</div>
</header>
<main id="scroll">
	<button id="older" class="ghost older-btn" type="button" hidden>Load earlier messages</button>
	<div id="empty">
		<div class="empty-card">
			<div class="empty-agent">${agentName}</div>
			<p class="empty-title">Start a conversation on <span>${branchName}</span></p>
			<p class="empty-hint">Type <kbd>@</kbd> to reference worktree files or <kbd>/</kbd> for skills and commands</p>
		</div>
	</div>
	<div id="transcript"></div>
</main>
<section id="approvals" aria-label="${agentName} requests"></section>
<form id="composer">
	<div id="chat-status">
		<div id="status" role="status"></div>
		<div id="context-usage" class="context-usage" role="meter" aria-label="Context usage" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" hidden>
			${icons.contextRing}
			<span id="context-usage-text" class="context-usage-text"></span>
		</div>
	</div>
	<div id="error" role="alert" hidden></div>
	<div id="queued" aria-label="Queued messages" hidden></div>
	<div id="composer-box">
		<ul id="chat-images" aria-label="Image attachments" hidden></ul>
		<div id="chat-image-error" role="alert" hidden></div>
		<ul id="attachments" aria-label="Attached worktree files" hidden></ul>
		<textarea id="prompt" aria-label="Message ${agentName}" placeholder="Message ${agentName}…" rows="2"></textarea>
		<div id="actions">
			<div class="composer-tools">
				<button id="chat-image-add" class="ghost icon-btn" type="button" aria-label="Attach images" title="Attach images">${icons.image}</button>
				<input id="chat-image-input" type="file" multiple hidden>
				<button id="reference" class="ghost icon-btn" type="button" aria-label="Reference a file or symbol (@)" title="Reference a file or symbol (@)">${icons.at}</button>
				<button id="skill" class="ghost tool-btn" type="button" aria-label="Choose a skill or command" title="Choose a skill or command">${icons.skill}<span>Skill</span></button>
				<button id="permissions" class="ghost tool-btn" type="button" aria-label="Choose chat permissions" title="Choose chat permissions">${icons.shield}<span id="permissions-label">Permissions</span></button>
			</div>
			<div class="composer-right">
				${options.model ? `<div class="picker-group">
					<div class="picker" id="model-picker">
						<button id="model" class="ghost picker-trigger" type="button" aria-haspopup="listbox" aria-expanded="false" aria-controls="model-menu" aria-label="Choose model">
							<span id="model-label" class="picker-label">Model</span>${icons.chevron}
						</button>
						<div id="model-menu" class="picker-menu" role="dialog" aria-label="Choose model" hidden>
							<div id="model-search-wrap" class="picker-search-wrap" hidden>
								${icons.search}
								<input id="model-search" class="picker-search" type="text" placeholder="Search models…" autocomplete="off" spellcheck="false" aria-label="Search models">
							</div>
							<div id="model-list" class="picker-list" role="listbox" aria-label="Models"></div>
							<div id="model-empty" class="picker-empty" hidden></div>
						</div>
					</div>
					<div class="picker" id="effort-picker" hidden>
						<button id="effort" class="ghost picker-trigger picker-effort-trigger" type="button" aria-haspopup="listbox" aria-expanded="false" aria-controls="effort-menu" aria-label="Choose reasoning effort">
							${icons.thinking}<span id="effort-label" class="picker-label"></span>${icons.chevron}
						</button>
						<div id="effort-menu" class="picker-menu picker-menu-compact" role="dialog" aria-label="Choose reasoning effort" hidden>
							<div id="effort-header" class="picker-header">Reasoning effort</div>
							<div id="effort-list" class="picker-list" role="listbox" aria-label="Reasoning effort"></div>
						</div>
					</div>
				</div>` : ''}
				<div class="submit-actions">
					<button id="steer" class="ghost tool-btn steer-btn" type="button" title="Send to the running turn" hidden>${icons.steer}<span>Steer</span></button>
					<button id="stop" class="stop-btn" type="button" aria-label="Stop" title="Stop" hidden>${icons.stop}</button>
					<button id="send" type="submit" aria-label="Send message" title="Send message" disabled>${icons.arrowUp}</button>
				</div>
			</div>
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
