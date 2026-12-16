import * as vscode from 'vscode';
import {
	buildNamingMessages,
	needsAutoTitle,
	normalizeChatCompletionsUrl,
	normalizeGeneratedTitle,
	pickPreferredVscodeLmModel,
	ruleFallbackTitle,
	sanitizeSessionTitle,
	SessionNamingInput,
	stripPromptNoise,
	truncateTitle,
} from './sessionTitle';
import { message, record } from './stdioRpc';

export {
	buildNamingMessages,
	needsAutoTitle,
	normalizeChatCompletionsUrl,
	normalizeGeneratedTitle,
	pickPreferredVscodeLmModel,
	ruleFallbackTitle,
	sanitizeSessionTitle,
	SessionNamingInput,
	stripPromptNoise,
	truncateTitle,
};

export type SessionNamingProvider = 'auto' | 'custom' | 'vscodeLm' | 'rule';
export type SessionNamingSource = 'custom' | 'vscodeLm' | 'rule';

export interface SessionNamingSettings {
	enabled: boolean;
	provider: SessionNamingProvider;
	baseUrl: string;
	model: string;
	vscodeLmFamily: string;
	prompt: string;
}

export interface SessionNamingResult {
	title?: string;
	source: SessionNamingSource;
	modelUsed?: string;
	error?: string;
}

export const SESSION_NAMING_API_KEY_SECRET = 'worktreeSidebar.sessionNaming.apiKey';

export type FetchLike = (input: string, init?: RequestInit) => Promise<{
	ok: boolean;
	status: number;
	statusText: string;
	json(): Promise<unknown>;
	text(): Promise<string>;
}>;

function extractOpenAiContent(payload: unknown): string | undefined {
	const root = record(payload);
	const choices = Array.isArray(root?.choices) ? root.choices : [];
	const first = record(choices[0]);
	const msg = record(first?.message);
	const content = msg?.content;
	if (typeof content === 'string') {
		return content;
	}
	if (Array.isArray(content)) {
		const parts = content
			.map(item => record(item))
			.filter(item => item?.type === 'text' && typeof item.text === 'string')
			.map(item => item!.text as string);
		if (parts.length) {
			return parts.join('');
		}
	}
	if (typeof first?.text === 'string') {
		return first.text;
	}
	return undefined;
}

export async function callOpenAiCompatible(
	options: {
		baseUrl: string;
		model: string;
		apiKey?: string;
		system: string;
		user: string;
		timeoutMs?: number;
		signal?: AbortSignal;
		fetchImpl?: FetchLike;
	},
): Promise<string> {
	options.signal?.throwIfAborted();
	const endpoint = normalizeChatCompletionsUrl(options.baseUrl);
	if (!endpoint) {
		throw new Error('Custom naming model baseUrl is not configured.');
	}
	if (!options.model.trim()) {
		throw new Error('Custom naming model name is not configured.');
	}
	const fetcher: FetchLike = options.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
	if (typeof fetcher !== 'function') {
		throw new Error('Fetch API is unavailable in this environment.');
	}

	const controller = new AbortController();
	const timeoutMs = options.timeoutMs ?? 20_000;
	const timer = setTimeout(() => controller.abort(new Error('Session naming request timed out.')), timeoutMs);
	const onAbort = () => controller.abort(options.signal?.reason);
	options.signal?.addEventListener('abort', onAbort, { once: true });

	try {
		const headers: Record<string, string> = {
			'Content-Type': 'application/json',
		};
		if (options.apiKey?.trim()) {
			headers.Authorization = `Bearer ${options.apiKey.trim()}`;
		}
		const response = await fetcher(endpoint, {
			method: 'POST',
			headers,
			body: JSON.stringify({
				model: options.model.trim(),
				messages: [
					{ role: 'system', content: options.system },
					{ role: 'user', content: options.user },
				],
				max_tokens: 64,
				temperature: 0.2,
			}),
			signal: controller.signal,
		});
		if (!response.ok) {
			const detail = (await response.text().catch(() => '')).trim().slice(0, 240);
			throw new Error(`HTTP ${response.status}${detail ? `: ${detail}` : response.statusText ? ` ${response.statusText}` : ''}`);
		}
		const payload = await response.json();
		const text = extractOpenAiContent(payload);
		const title = normalizeGeneratedTitle(text);
		if (!title) {
			throw new Error('Custom naming model returned an empty title.');
		}
		return title;
	} finally {
		clearTimeout(timer);
		options.signal?.removeEventListener('abort', onAbort);
	}
}

export async function callVscodeLm(
	options: {
		preferredFamily?: string;
		system: string;
		user: string;
		timeoutMs?: number;
		signal?: AbortSignal;
	},
): Promise<{ title: string; modelUsed: string }> {
	options.signal?.throwIfAborted();
	const lm = (vscode as unknown as { lm?: typeof vscode.lm }).lm;
	if (!lm || typeof lm.selectChatModels !== 'function') {
		throw new Error('VS Code Language Model API (vscode.lm) is unavailable.');
	}
	const family = options.preferredFamily?.trim();
	let models = family ? await lm.selectChatModels({ family }) : [];
	options.signal?.throwIfAborted();
	if (!models.length) {
		models = await lm.selectChatModels();
		options.signal?.throwIfAborted();
	}
	const model = pickPreferredVscodeLmModel(models, family);
	if (!model) {
		throw new Error('No VS Code language model is available.');
	}

	const cts = new vscode.CancellationTokenSource();
	const timeoutMs = options.timeoutMs ?? 20_000;
	const timer = setTimeout(() => cts.cancel(), timeoutMs);
	const onAbort = () => cts.cancel();
	options.signal?.addEventListener('abort', onAbort, { once: true });

	try {
		const promptText = `${options.system}\n\n---\n\n${options.user}`;
		const messages = [vscode.LanguageModelChatMessage.User(promptText)];
		const response = await model.sendRequest(messages, {}, cts.token);
		let raw = '';
		for await (const chunk of response.text) {
			raw += chunk;
			if (raw.length > 500) {
				break;
			}
		}
		const title = normalizeGeneratedTitle(raw);
		if (!title) {
			throw new Error('VS Code language model returned an empty title.');
		}
		return { title, modelUsed: model.name || model.family || model.id };
	} finally {
		clearTimeout(timer);
		options.signal?.removeEventListener('abort', onAbort);
		cts.dispose();
	}
}

export function readSessionNamingSettings(): SessionNamingSettings {
	const config = vscode.workspace.getConfiguration('worktreeSidebar');
	const rawProvider = config.get<string>('sessionNaming.provider', 'auto');
	const provider: SessionNamingProvider =
		rawProvider === 'custom' || rawProvider === 'vscodeLm' || rawProvider === 'rule' ? rawProvider : 'auto';
	return {
		enabled: config.get<boolean>('sessionNaming.enabled', true),
		provider,
		baseUrl: config.get<string>('sessionNaming.baseUrl', '').trim(),
		model: config.get<string>('sessionNaming.model', '').trim(),
		vscodeLmFamily: config.get<string>('sessionNaming.vscodeLmFamily', '').trim(),
		prompt: config.get<string>('sessionNaming.prompt', '').trim(),
	};
}

export class SessionNamer {
	constructor(
		private readonly secrets: vscode.SecretStorage,
		private readonly log: vscode.LogOutputChannel,
		private readonly fetchImpl?: FetchLike,
	) {}

	settings(): SessionNamingSettings {
		return readSessionNamingSettings();
	}

	async getApiKey(): Promise<string | undefined> {
		const key = await this.secrets.get(SESSION_NAMING_API_KEY_SECRET);
		return key?.trim() || undefined;
	}

	async setApiKey(value: string | undefined): Promise<void> {
		const trimmed = value?.trim();
		if (trimmed) {
			await this.secrets.store(SESSION_NAMING_API_KEY_SECRET, trimmed);
		} else {
			await this.secrets.delete(SESSION_NAMING_API_KEY_SECRET);
		}
	}

	async generateAutoTitle(input: SessionNamingInput, options?: { signal?: AbortSignal }): Promise<SessionNamingResult | undefined> {
		const settings = this.settings();
		if (!settings.enabled) {
			return undefined;
		}
		return this.generateTitle(input, { signal: options?.signal });
	}

	async generateTitle(
		input: SessionNamingInput,
		options?: { signal?: AbortSignal; allowRuleFallback?: boolean },
	): Promise<SessionNamingResult> {
		options?.signal?.throwIfAborted();
		const settings = this.settings();
		const allowRule = options?.allowRuleFallback !== false;
		const { system, user } = buildNamingMessages(input, settings.prompt);
		const hasInput = Boolean(input.userMessage?.trim() || input.assistantReply?.trim() || input.fallbackPreview?.trim());
		if (!hasInput) {
			return { title: undefined, source: 'rule' };
		}

		const customConfigured = Boolean(settings.baseUrl && settings.model);
		const errors: string[] = [];

		if (settings.provider === 'custom' || (settings.provider === 'auto' && customConfigured)) {
			if (!customConfigured) {
				errors.push('Custom naming model requires baseUrl and model.');
			} else {
				try {
					const apiKey = await this.getApiKey();
					const title = await callOpenAiCompatible({
						baseUrl: settings.baseUrl,
						model: settings.model,
						apiKey,
						system,
						user,
						signal: options?.signal,
						fetchImpl: this.fetchImpl,
					});
					return { title, source: 'custom', modelUsed: settings.model };
				} catch (error) {
					if (options?.signal?.aborted) {
						throw error;
					}
					const text = message(error);
					errors.push(`Custom model: ${text}`);
					this.log.warn(`Session naming (custom model) failed: ${text}`);
				}
			}
		}

		if (settings.provider === 'vscodeLm' || settings.provider === 'auto') {
			try {
				const result = await callVscodeLm({
					preferredFamily: settings.vscodeLmFamily,
					system,
					user,
					signal: options?.signal,
				});
				return { title: result.title, source: 'vscodeLm', modelUsed: result.modelUsed };
			} catch (error) {
				if (options?.signal?.aborted) {
					throw error;
				}
				const text = message(error);
				errors.push(`VS Code LM: ${text}`);
				this.log.warn(`Session naming (vscode.lm) failed: ${text}`);
			}
		}

		if (allowRule) {
			return {
				title: ruleFallbackTitle(input),
				source: 'rule',
				error: errors.length ? errors.join(' | ') : undefined,
			};
		}
		return {
			title: undefined,
			source: 'rule',
			error: errors.length ? errors.join(' | ') : 'No naming provider succeeded.',
		};
	}

	async setApiKeyInteractive(): Promise<void> {
		const existing = await this.getApiKey();
		const value = await vscode.window.showInputBox({
			title: 'Session Naming API Key',
			prompt: existing
				? 'Enter a new API key (stored in VS Code SecretStorage), or leave empty to clear it.'
				: 'Enter an API key for your OpenAI-compatible naming model (stored in VS Code SecretStorage).',
			password: true,
			placeHolder: existing ? '•••••••• (leave empty to clear)' : 'sk-...',
		});
		if (value === undefined) {
			return;
		}
		await this.setApiKey(value);
		void vscode.window.showInformationMessage(
			value.trim()
				? 'Session naming API key saved to VS Code SecretStorage.'
				: 'Session naming API key cleared.',
		);
	}

	async configureInteractive(onBackfill?: () => Promise<void>): Promise<void> {
		while (true) {
			const settings = this.settings();
			const hasKey = Boolean(await this.getApiKey());
			const config = vscode.workspace.getConfiguration('worktreeSidebar');
			const providerLabels: Record<SessionNamingProvider, string> = {
				auto: 'Auto (Custom -> VS Code LM -> Rule)',
				custom: 'Custom OpenAI-Compatible Model',
				vscodeLm: 'VS Code Built-in Model (vscode.lm)',
				rule: 'Rule-Based Cleaning Only',
			};

			type ActionItem = vscode.QuickPickItem & { action: string };
			const items: ActionItem[] = [
				{
					action: 'toggle',
					label: `$(${settings.enabled ? 'pass' : 'circle-slash'}) Auto-Naming: ${settings.enabled ? 'Enabled' : 'Disabled'}`,
					description: 'Click to toggle automatic naming after the first turn',
				},
				{
					action: 'provider',
					label: '$(symbol-method) Naming Provider',
					description: providerLabels[settings.provider],
				},
				{
					action: 'baseUrl',
					label: '$(globe) Custom API Base URL',
					description: settings.baseUrl || 'Not set (e.g. https://api.openai.com/v1 or http://localhost:11434/v1)',
				},
				{
					action: 'model',
					label: '$(hubot) Custom Model Name',
					description: settings.model || 'Not set (e.g. gpt-4o-mini, gemini-2.5-flash-lite, qwen-turbo)',
				},
				{
					action: 'apiKey',
					label: '$(key) Custom API Key (SecretStorage)',
					description: hasKey ? 'Configured (stored securely)' : 'Not set (optional for local Ollama)',
				},
				{
					action: 'vscodeLmFamily',
					label: '$(sparkle) Preferred VS Code LM Family',
					description: settings.vscodeLmFamily || 'Auto (prefer lightweight mini/flash/haiku model)',
				},
				{
					action: 'test',
					label: '$(beaker) Test Naming Model',
					description: 'Run a quick sample title generation with current settings',
				},
			];
			if (onBackfill) {
				items.push({
					action: 'backfill',
					label: '$(history) Backfill Unnamed Codex History Titles…',
					description: 'Generate titles for existing unnamed Codex sessions and write back via thread/name/set',
				});
			}

			const picked = await vscode.window.showQuickPick(items, {
				title: 'Configure Session Naming',
				placeHolder: 'Choose a setting to edit or test',
			});
			if (!picked) {
				return;
			}

			switch (picked.action) {
				case 'toggle':
					await config.update('sessionNaming.enabled', !settings.enabled, vscode.ConfigurationTarget.Global);
					break;
				case 'provider': {
					const chosen = await vscode.window.showQuickPick([
						{ label: 'Auto (Recommended)', description: 'Custom OpenAI-compatible if configured -> vscode.lm -> Rule fallback', value: 'auto' as const },
						{ label: 'Custom OpenAI-Compatible', description: 'Use configured baseUrl + model (Rule fallback on failure)', value: 'custom' as const },
						{ label: 'VS Code Built-in (vscode.lm)', description: 'Zero-config: reuse lightweight VS Code LM model', value: 'vscodeLm' as const },
						{ label: 'Rule-Based Only', description: 'Sanitize prompt text locally without calling any LLM', value: 'rule' as const },
					], { title: 'Select Session Naming Provider' });
					if (chosen) {
						await config.update('sessionNaming.provider', chosen.value, vscode.ConfigurationTarget.Global);
					}
					break;
				}
				case 'baseUrl': {
					const value = await vscode.window.showInputBox({
						title: 'Custom OpenAI-Compatible Base URL',
						prompt: 'Enter the API base URL (leave empty to unset). /chat/completions is appended automatically if omitted.',
						value: settings.baseUrl,
						placeHolder: 'https://api.openai.com/v1',
					});
					if (value !== undefined) {
						await config.update('sessionNaming.baseUrl', value.trim(), vscode.ConfigurationTarget.Global);
					}
					break;
				}
				case 'model': {
					const value = await vscode.window.showInputBox({
						title: 'Custom Session Naming Model',
						prompt: 'Enter the lightweight model ID (e.g. gpt-4o-mini, gemini-2.5-flash-lite, qwen-turbo). Leave empty to unset.',
						value: settings.model,
						placeHolder: 'gpt-4o-mini',
					});
					if (value !== undefined) {
						await config.update('sessionNaming.model', value.trim(), vscode.ConfigurationTarget.Global);
					}
					break;
				}
				case 'apiKey':
					await this.setApiKeyInteractive();
					break;
				case 'vscodeLmFamily': {
					const value = await vscode.window.showInputBox({
						title: 'Preferred VS Code LM Family',
						prompt: 'Optional model family filter for vscode.lm (e.g. gpt-4o-mini, gpt-4.1-mini). Leave empty for auto.',
						value: settings.vscodeLmFamily,
						placeHolder: 'gpt-4o-mini',
					});
					if (value !== undefined) {
						await config.update('sessionNaming.vscodeLmFamily', value.trim(), vscode.ConfigurationTarget.Global);
					}
					break;
				}
				case 'test': {
					const start = Date.now();
					const result = await vscode.window.withProgress(
						{ location: vscode.ProgressLocation.Notification, title: 'Testing session naming model…', cancellable: true },
						async (_progress, token) => {
							const controller = new AbortController();
							const sub = token.onCancellationRequested(() => controller.abort());
							try {
								return await this.generateTitle({
									userMessage: '[CleanShot 2026-12-16 at 15.00.00.png](file:///Users/demo/CleanShot.png)',
									assistantReply: '我看了一下截图，登录接口在 token 过期时没有触发刷新逻辑，导致返回 401 后直接跳转到空白页。我来修复拦截器的自动刷新和并发重试。',
									branch: 'feat/auth-refresh',
								}, { signal: controller.signal });
							} finally {
								sub.dispose();
							}
						},
					);
					const elapsed = Date.now() - start;
					const sourceDesc = result.source === 'custom'
						? `Custom (${result.modelUsed})`
						: result.source === 'vscodeLm'
							? `VS Code LM (${result.modelUsed})`
							: 'Rule fallback';
					if (result.error && result.source === 'rule') {
						void vscode.window.showWarningMessage(
							`Fallback to rule title: "${result.title ?? '(empty)'}" (${elapsed}ms). Errors: ${result.error}`,
						);
					} else {
						void vscode.window.showInformationMessage(
							`Generated title: "${result.title ?? '(empty)'}" via ${sourceDesc} (${elapsed}ms)`,
						);
					}
					break;
				}
				case 'backfill':
					if (onBackfill) {
						await onBackfill();
					}
					return;
			}
		}
	}
}
