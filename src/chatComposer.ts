import * as vscode from 'vscode';

export function copyResponse(value: unknown): void {
	if (typeof value === 'string') {
		void vscode.env.clipboard.writeText(value).then(undefined, () => {
			void vscode.window.showWarningMessage('Could not copy the response.');
		});
	}
}

export function withFileReferences(text: string, files: readonly string[]): string {
	return files.length
		? `${text}\n\nWorktree file references:\n${files.map(file => '- ' + JSON.stringify(file)).join('\n')}`
		: text;
}

const codexPermissions = {
	manual: {
		label: 'Manual approval',
		detail: 'Read-only sandbox. Requests for elevated access go to you.',
		launch: { approvalPolicy: 'on-request', sandbox: 'read-only', approvalsReviewer: 'user' },
		turn: { approvalPolicy: 'on-request', sandboxPolicy: { type: 'readOnly', networkAccess: false }, approvalsReviewer: 'user' },
	},
	auto: {
		label: 'Approve for me',
		detail: 'Workspace writes are allowed. Codex reviews requests for elevated access.',
		launch: { approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'auto_review' },
	},
	full: {
		label: 'Full access',
		detail: 'Codex can access the filesystem and network without asking.',
		launch: { approvalPolicy: 'never', sandbox: 'danger-full-access' },
		turn: { approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' } },
	},
} as const;

export type CodexPermission = keyof typeof codexPermissions;
export type PermissionPickerState = {
	selected: string;
	options: { value: string; label: string; description?: string; requiresConfirmation?: boolean }[];
	busy?: boolean;
	unavailableReason?: string;
};
export const codexPermissionLabel = (mode: CodexPermission): string => codexPermissions[mode].label;
export const codexLaunchPermission = (mode: CodexPermission) => codexPermissions[mode].launch;

export function codexTurnPermission(mode: CodexPermission, cwd: string) {
	if (mode !== 'auto') {
		return codexPermissions[mode].turn;
	}
	return {
		approvalPolicy: 'on-request',
		approvalsReviewer: 'auto_review',
		sandboxPolicy: {
			type: 'workspaceWrite', writableRoots: [cwd], networkAccess: false,
			excludeTmpdirEnvVar: true, excludeSlashTmp: true,
		},
	};
}

export function readCodexPermission(value: unknown): CodexPermission | undefined {
	return value === 'manual' || value === 'auto' || value === 'full' ? value : undefined;
}

export function codexPermissionPicker(current: CodexPermission = 'manual', busy = false): PermissionPickerState {
	const modes: CodexPermission[] = ['manual', 'auto', 'full'];
	return { selected: current, busy, options: modes.map(mode => ({
		value: mode, label: codexPermissions[mode].label, description: codexPermissions[mode].detail,
		requiresConfirmation: mode === 'full',
	})) };
}

export type CodexSkill = { type: 'skill'; name: string; path: string };
