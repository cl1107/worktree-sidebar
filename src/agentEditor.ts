import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';

function escapeHtml(text: string): string {
	return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

export function agentEditorHtml(
	webview: vscode.Webview, media: vscode.Uri, branch: string, cwd: string,
	options: { agent: string; files?: boolean; model?: boolean },
): string {
	const nonce = randomUUID();
	const asset = (file: string) => webview.asWebviewUri(vscode.Uri.joinPath(media, file)).toString();
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'">
<link rel="stylesheet" href="${asset('codex.css')}">
<title>${escapeHtml(options.agent)} · ${escapeHtml(branch)}</title>
</head>
<body${options.files ? ' data-files="enabled"' : ''}>
<header>
	<div><strong>${escapeHtml(branch)}</strong><div id="cwd">${escapeHtml(cwd)}</div></div>
	<button id="history" type="button">History</button>
</header>
<main id="scroll">
	<button id="older" type="button" hidden>Load earlier messages</button>
	<div id="transcript"></div>
</main>
<section id="approvals" aria-label="${escapeHtml(options.agent)} requests"></section>
<form id="composer">
	<div id="status" role="status"></div>
	<div id="error" role="alert" hidden></div>
	<ul id="attachments" aria-label="Attached worktree files" hidden></ul>
	<textarea id="prompt" aria-label="Message ${escapeHtml(options.agent)}" placeholder="Message ${escapeHtml(options.agent)}" rows="3"></textarea>
	<div id="actions">
		${options.files ? '<span id="drop-hint">Hold Shift to drop files</span>' : ''}
		${options.model ? '<button id="model" class="secondary" type="button" aria-label="Choose model and reasoning effort">Model</button>' : ''}
		<button id="stop" type="button" hidden>Stop</button>
		<button id="send" type="submit" disabled>Send</button>
	</div>
</form>
<script nonce="${nonce}" src="${asset('codex.js')}"></script>
</body>
</html>`;
}
