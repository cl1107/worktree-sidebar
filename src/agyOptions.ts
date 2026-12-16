import { setTimeout as delay } from 'node:timers/promises';
import * as vscode from 'vscode';
import type { PickerOption } from './codexModel';
import { string } from './codexTranscript';
import { record } from './stdioRpc';

export type AgyChoice = vscode.QuickPickItem & { value: string };
export type AgySettingChoice = { action: 'option'; value: string } | { action: 'full' };
export type AgyPermissionChoice = AgySettingChoice | { action: 'default' };
export const agyPermissionId = (choice: AgyPermissionChoice): string =>
	choice.action === 'option' ? 'mode:' + choice.value : choice.action;

export function readAgyPermissionId(value: unknown): AgyPermissionChoice | undefined {
	if (value === 'full' || value === 'default') return { action: value };
	if (typeof value !== 'string' || !value.startsWith('mode:')) return;
	const mode = value.slice(5);
	if (mode && mode.length <= 256 && !/[\x00-\x1f\x7f]/.test(mode)) return { action: 'option', value: mode };
}
type Select = { id: string; current: string; choices: AgyChoice[] };

function choices(value: unknown, key: 'id' | 'value'): AgyChoice[] {
	const items: AgyChoice[] = [];
	for (const raw of Array.isArray(value) ? value : []) {
		const item = record(raw);
		const name = string(item?.name);
		const id = string(item?.[key]);
		if (id && name) {
			items.push({ value: id, label: name, detail: string(item?.description) });
		} else if (key === 'value' && Array.isArray(item?.options)) {
			items.push(...choices(item.options, key));
		}
	}
	return items;
}

export class AgyOptions {
	private options = new Map<string, Select>();
	private legacyMode?: Select;
	private commands?: AgyChoice[];
	private reportCommands?: () => void;
	private readonly commandsReady = new Promise<void>(resolve => { this.reportCommands = resolve; });

	async availableCommands(): Promise<readonly AgyChoice[]> {
		if (!this.commands) {
			const timer = new AbortController();
			try {
				await Promise.race([this.commandsReady, delay(1200, undefined, { signal: timer.signal })]);
			} finally {
				timer.abort();
			}
		}
		return this.commands ?? [];
	}

	adopt(response: unknown): void {
		const result = record(response);
		const modes = record(result?.modes);
		const current = string(modes?.currentModeId);
		if (current) {
			this.legacyMode = { id: 'mode', current, choices: choices(modes?.availableModes, 'id') };
		}
		if (Array.isArray(result?.configOptions)) {
			const options = new Map<string, Select>();
			for (const raw of result.configOptions) {
				const option = record(raw);
				const id = string(option?.id);
				const category = string(option?.category);
				const current = string(option?.currentValue);
				if (id && category && current && option?.type === 'select') {
					options.set(category, { id, current, choices: choices(option.options, 'value') });
				}
			}
			this.options = options;
		}
	}

	update(event: Record<string, unknown>): void {
		switch (event.sessionUpdate) {
			case 'available_commands_update':
				if (Array.isArray(event.availableCommands)) {
					this.commands = event.availableCommands.flatMap(raw => {
						const command = record(raw);
						const name = string(command?.name);
						return name ? [{ label: '/' + name, value: name, detail: string(command?.description),
							description: string(record(command?.input)?.hint) }] : [];
					});
					this.reportCommands?.();
				}
				break;
			case 'current_mode_update': {
				const current = string(event.currentModeId);
				const mode = this.options.get('mode') ?? this.legacyMode;
				if (current && mode) {
					mode.current = current;
				}
				break;
			}
			case 'config_option_update':
				this.adopt(event);
				break;
		}
	}

	label(category: string): string | undefined {
		const option = this.options.get(category) ?? (category === 'mode' ? this.legacyMode : undefined);
		return option?.choices.find(choice => choice.value === option.current)?.label ?? option?.current;
	}

	selected(category: string): { value: string; label: string } | undefined {
		const option = this.options.get(category) ?? (category === 'mode' ? this.legacyMode : undefined);
		if (!option?.current) {
			return;
		}
		return {
			value: option.current,
			label: option.choices.find(choice => choice.value === option.current)?.label ?? option.current,
		};
	}

	pickerOptions(category: string): PickerOption[] {
		const option = this.options.get(category) ?? (category === 'mode' ? this.legacyMode : undefined);
		return (option?.choices ?? []).map(choice => ({
			value: choice.value,
			label: choice.label,
			description: choice.detail,
		}));
	}

	permissionPicker(fullAccess: boolean, busy = false, staged?: AgyPermissionChoice, includeDefault = false) {
		const current = this.selected('mode');
		const choices = this.pickerOptions('mode')
			.filter(item => readAgyPermissionId('mode:' + item.value))
			.map(({ value, label, description }) => ({ value: 'mode:' + value, label, description }));
		return {
			selected: staged ? agyPermissionId(staged) : fullAccess ? 'full' : current ? 'mode:' + current.value : 'default',
			busy,
			options: [
				...(includeDefault || !choices.length || staged?.action === 'default'
					? [{ value: 'default', label: 'Agent default', description: 'Use Antigravity without the extension’s full-access override.' }] : []),
				...choices,
				{ value: 'full', label: 'Full access', description: 'Restart ACP with Antigravity’s full-access flag. Interactive requests may still appear.', requiresConfirmation: true },
			],
		};
	}

	async pick(category: 'model' | 'thought_level', token: vscode.CancellationToken): Promise<AgySettingChoice | undefined> {
		const option = this.options.get(category);
		const offered: (vscode.QuickPickItem & AgySettingChoice)[] = (option?.choices ?? []).map(item => ({
			...item, action: 'option', description: item.value === option?.current ? 'Current' : undefined,
		}));
		if (!offered.length) {
			void vscode.window.showInformationMessage('Antigravity did not advertise choices for this setting.');
			return;
		}
		const title = category === 'model' ? 'Antigravity Model' : 'Antigravity Thinking Level';
		return await vscode.window.showQuickPick(offered, { title }, token);
	}

	current(category: string): string | undefined {
		return this.options.get(category)?.current;
	}

	offers(category: string, value: string): boolean {
		const option = this.options.get(category) ?? (category === 'mode' ? this.legacyMode : undefined);
		return option?.choices.some(choice => choice.value === value) === true;
	}

	async apply(category: string, value: string, sessionId: string, rpc: { request(method: string, params: object): Promise<unknown> }): Promise<void> {
		const config = this.options.get(category);
		const option = config ?? (category === 'mode' ? this.legacyMode : undefined);
		if (!option?.choices.some(choice => choice.value === value)) {
			throw new Error('Antigravity no longer offers the selected setting.');
		}
		if (value === option.current) {
			return;
		}
		if (config) {
			const response = record(await rpc.request('session/set_config_option', { sessionId, configId: config.id, value }));
			if (!Array.isArray(response?.configOptions)) {
				throw new Error('Antigravity returned an invalid configuration response.');
			}
			this.adopt(response);
			if (this.options.get(category)?.current !== value) {
				throw new Error('Antigravity did not confirm the selected setting.');
			}
		} else {
			await rpc.request('session/set_mode', { sessionId, modeId: value });
			option.current = value;
		}
	}
}
