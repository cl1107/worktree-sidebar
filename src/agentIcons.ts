import * as vscode from 'vscode';

export type AgentIconId = 'codex' | 'grok' | 'agy' | 'freehand' | 'copilot';

export function agentIcon(extension: vscode.Uri, agent: AgentIconId): { light: vscode.Uri; dark: vscode.Uri } {
	const filename = agent === 'agy' ? 'antigravity.svg' : agent + '.svg';
	return {
		light: vscode.Uri.joinPath(extension, 'assets', 'icons', 'light', filename),
		dark: vscode.Uri.joinPath(extension, 'assets', 'icons', 'dark', filename),
	};
}
