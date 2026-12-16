import * as vscode from 'vscode';
import type { ChatModel } from './chatDrafts';
import { record } from './stdioRpc';

export type PickerOption = {
	value: string;
	label: string;
	description?: string;
	default?: boolean;
};

export type ModelPickerState = {
	loading: boolean;
	unavailableReason?: string;
	busy?: boolean;
	model?: { value: string; label: string };
	effort?: { value: string; label: string };
	models: PickerOption[];
	efforts: PickerOption[];
	effortLabel?: string;
};

export type CodexEffortOption = PickerOption;

export type CodexModelOption = {
	value: string;
	label: string;
	description?: string;
	defaultEffort?: string;
	isDefault?: boolean;
	efforts: CodexEffortOption[];
};

const effortLabels: Record<string, string> = {
	none: 'None',
	minimal: 'Minimal',
	low: 'Low',
	medium: 'Medium',
	high: 'High',
	xhigh: 'Extra High',
	max: 'Max',
};

export function formatEffortLabel(value: string): string {
	const known = effortLabels[value.toLowerCase()];
	if (known) {
		return known;
	}
	return value.replace(/[_-]+/g, ' ').replace(/\b\w/g, letter => letter.toUpperCase());
}

function parseModel(value: unknown): CodexModelOption | undefined {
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
	const defaultEffort = option.defaultReasoningEffort || undefined;
	const efforts = option.supportedReasoningEfforts.map((entry: unknown): CodexEffortOption => {
		const effort = record(entry);
		if (!effort || typeof effort.reasoningEffort !== 'string' || !effort.reasoningEffort
			|| typeof effort.description !== 'string') {
			throw new Error('Codex returned an invalid reasoning effort.');
		}
		return {
			value: effort.reasoningEffort,
			label: formatEffortLabel(effort.reasoningEffort),
			description: effort.description || undefined,
			default: effort.reasoningEffort === defaultEffort ? true : undefined,
		};
	});
	return {
		value: option.model,
		label: option.displayName || option.model,
		description: option.description || undefined,
		defaultEffort,
		isDefault: option.isDefault === true ? true : undefined,
		efforts,
	};
}

export async function listCodexModels(
	rpc: { request(method: string, params: object): Promise<unknown> },
	token?: vscode.CancellationToken,
): Promise<CodexModelOption[]> {
	const models = new Map<string, CodexModelOption>();
	const cursors = new Set<string>();
	let cursor: string | null = null;
	do {
		if (token?.isCancellationRequested) {
			return [];
		}
		const response = record(await rpc.request('model/list', { cursor, includeHidden: false }));
		if (token?.isCancellationRequested) {
			return [];
		}
		if (!Array.isArray(response?.data) || (response.nextCursor !== null && typeof response.nextCursor !== 'string')) {
			throw new Error('Codex returned an invalid model list.');
		}
		for (const value of response.data) {
			const item = parseModel(value);
			if (item) {
				models.set(item.value, item);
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
	return [...models.values()];
}

export function resolveCodexSelection(
	catalog: readonly CodexModelOption[] | undefined,
	model: string,
	preferredEffort?: string,
): ChatModel {
	const option = catalog?.find(item => item.value === model);
	if (!option) {
		return { model, effort: preferredEffort || undefined };
	}
	if (!option.efforts.length) {
		return { model: option.value };
	}
	if (preferredEffort && option.efforts.some(item => item.value === preferredEffort)) {
		return { model: option.value, effort: preferredEffort };
	}
	const fallback = option.defaultEffort && option.efforts.some(item => item.value === option.defaultEffort)
		? option.defaultEffort
		: option.efforts[0]?.value;
	return { model: option.value, effort: fallback };
}

export function codexModelPickerState(
	catalog: readonly CodexModelOption[] | undefined,
	current: ChatModel | undefined,
	loading: boolean,
): ModelPickerState {
	const models: PickerOption[] = (catalog ?? []).map(item => ({
		value: item.value,
		label: item.label,
		description: item.description,
		default: item.isDefault,
	}));
	const activeOption = current?.model
		? catalog?.find(item => item.value === current.model)
		: catalog?.find(item => item.isDefault);
	const model = current?.model
		? { value: current.model, label: activeOption?.label ?? current.model }
		: activeOption
			? { value: activeOption.value, label: activeOption.label }
			: undefined;
	const efforts = activeOption?.efforts ?? [];
	const effectiveEffort = current?.effort ?? activeOption?.defaultEffort;
	const effortChoice = effectiveEffort ? efforts.find(item => item.value === effectiveEffort) : undefined;
	const effort = effectiveEffort
		? { value: effectiveEffort, label: effortChoice?.label ?? formatEffortLabel(effectiveEffort) }
		: undefined;
	return {
		loading,
		model,
		effort,
		models,
		efforts,
		effortLabel: 'Reasoning effort',
	};
}

export async function pickCodexModel(
	rpc: { request(method: string, params: object): Promise<unknown> },
	token: vscode.CancellationToken,
	current?: ChatModel,
): Promise<ChatModel | undefined> {
	const models = await listCodexModels(rpc, token);
	if (token.isCancellationRequested) {
		return;
	}
	if (!models.length) {
		void vscode.window.showInformationMessage('Codex has no available models.');
		return;
	}
	const model = await vscode.window.showQuickPick(models.map(item => ({
		...item,
		detail: item.description,
		description: item.value === current?.model ? 'Current model' : item.value,
	})), { title: 'Codex Model', matchOnDescription: true }, token);
	if (!model || token.isCancellationRequested) {
		return;
	}
	if (!model.efforts.length) {
		return { model: model.value };
	}
	const efforts = model.efforts.map(item => {
		if (item.value === current?.effort && model.value === current.model) {
			return { ...item, detail: item.description, description: 'Current effort' };
		}
		return { ...item, detail: item.description, description: item.default ? 'Default effort' : undefined };
	});
	const effort = await vscode.window.showQuickPick(efforts, { title: `Codex Reasoning Effort · ${model.label}` }, token);
	if (effort && !token.isCancellationRequested) {
		return { model: model.value, effort: effort.value };
	}
}
