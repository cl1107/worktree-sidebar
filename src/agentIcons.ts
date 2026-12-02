import * as vscode from 'vscode';

export function agentIcon(extension: vscode.Uri, agent: 'codex' | 'grok' | 'agy'): { light: vscode.Uri; dark: vscode.Uri } {
	const filename = agent === 'agy' ? 'antigravity.svg' : agent + '.svg';
	return {
		light: vscode.Uri.joinPath(extension, 'assets', 'icons', 'light', filename),
		dark: vscode.Uri.joinPath(extension, 'assets', 'icons', 'dark', filename),
	};
}
