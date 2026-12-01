import * as vscode from 'vscode';
import { record } from './stdioRpc';

export type CodexModelSelection = { model: string; effort?: string };

type ModelChoice = vscode.QuickPickItem & {
	model: string;
	defaultEffort: string;
	efforts: (vscode.QuickPickItem & { effort: string })[];
};

function parseModel(value: unknown): ModelChoice | undefined {
	const option = record(value);
	if (!option || typeof option.model !== 'string' || !option.model
		|| typeof option.displayName !== 'string' || typeof option.description !== 'string'
		|| typeof option.defaultReasoningEffort !== 'string' || typeof option.hidden !== 'boolean'
		|| !Array.isArray(option.supportedReasoningEfforts)) {
		throw new Error('Codex returned an invalid model.');
	}
	if (option.hidden) {
		return;
	}
	const efforts = option.supportedReasoningEfforts.map((value: unknown) => {
		const effort = record(value);
		if (!effort || typeof effort.reasoningEffort !== 'string' || !effort.reasoningEffort
			|| typeof effort.description !== 'string') {
			throw new Error('Codex returned an invalid reasoning effort.');
		}
		return { label: effort.reasoningEffort, effort: effort.reasoningEffort, detail: effort.description };
	});
	return {
		label: option.displayName || option.model,
		detail: option.description,
		model: option.model,
		defaultEffort: option.defaultReasoningEffort,
		efforts,
	};
}

export async function pickCodexModel(
	rpc: { request(method: string, params: object): Promise<unknown> },
	token: vscode.CancellationToken,
	current?: CodexModelSelection,
): Promise<CodexModelSelection | undefined> {
	const models = new Map<string, ModelChoice>();
	const cursors = new Set<string>();
	let cursor: string | null = null;
	do {
		if (token.isCancellationRequested) {
			return;
		}
		const response = record(await rpc.request('model/list', { cursor, includeHidden: false }));
		if (token.isCancellationRequested) {
			return;
		}
		if (!Array.isArray(response?.data) || (response.nextCursor !== null && typeof response.nextCursor !== 'string')) {
			throw new Error('Codex returned an invalid model list.');
		}
		for (const value of response.data) {
			const item = parseModel(value);
			if (item) {
				models.set(item.model, item);
			}
		}
		cursor = response.nextCursor;
		if (cursor !== null) {
			if (cursors.has(cursor)) {
				throw new Error('Codex repeated a model list cursor.');
			}
			cursors.add(cursor);
		}
	} while (cursor !== null);

	if (!models.size) {
		void vscode.window.showInformationMessage('Codex has no available models.');
		return;
	}
	const model = await vscode.window.showQuickPick([...models.values()].map(item => ({
		...item,
		description: item.model === current?.model ? 'Current model' : item.model,
	})), { title: 'Codex Model', matchOnDescription: true }, token);
	if (!model || token.isCancellationRequested) {
		return;
	}
	if (!model.efforts.length) {
		return { model: model.model };
	}
	const efforts = model.efforts.map(item => {
		if (item.effort === current?.effort && model.model === current.model) {
			return { ...item, description: 'Current effort' };
		}
		return { ...item, description: item.effort === model.defaultEffort ? 'Default effort' : undefined };
	});
	const effort = await vscode.window.showQuickPick(efforts, { title: `Codex Reasoning Effort · ${model.label}` }, token);
	if (effort && !token.isCancellationRequested) {
		return { model: model.model, effort: effort.effort };
	}
}
