import * as vscode from 'vscode';
import { string } from './codexTranscript';
import { record } from './stdioRpc';

export type QuestionApprovalDecision = { id: string; label: string };
export type ApprovalFormOption = {
	value: string;
	label: string;
	description?: string;
	recommended?: boolean;
};
export type ApprovalFormField = {
	id: string;
	kind: 'text' | 'number' | 'integer' | 'boolean' | 'single-select' | 'multi-select';
	title?: string;
	description?: string;
	required?: boolean;
	secret?: boolean;
	allowCustom?: boolean;
	allowEmpty?: boolean;
	options?: ApprovalFormOption[];
	min?: number;
	max?: number;
	defaultValue?: string | number | boolean | string[];
};
export type ApprovalForm = {
	source?: string;
	message?: string;
	url?: string;
	fields: ApprovalFormField[];
	submitLabel?: string;
	dismissLabel?: string;
};
export type ApprovalFormFieldAnswer = {
	value?: string | number | boolean | string[];
	custom?: string;
	skipped?: boolean;
};
export type ApprovalFormSubmission = {
	action: 'accept' | 'decline' | 'cancel' | 'openUrl';
	answers?: Record<string, ApprovalFormFieldAnswer>;
	customReply?: string;
};
export type QuestionApprovalView = {
	key: string;
	title: string;
	detail: string;
	decisions: QuestionApprovalDecision[];
	form?: ApprovalForm;
};

export function readApprovalFormSubmission(raw: unknown): ApprovalFormSubmission | undefined {
	const input = record(raw);
	if (!input) return undefined;
	const action = input.action;
	if (action !== 'accept' && action !== 'decline' && action !== 'cancel' && action !== 'openUrl') {
		return undefined;
	}
	let answers: Record<string, ApprovalFormFieldAnswer> | undefined;
	const rawAnswers = record(input.answers);
	if (rawAnswers) {
		answers = Object.create(null) as Record<string, ApprovalFormFieldAnswer>;
		for (const [id, entry] of Object.entries(rawAnswers)) {
			const item = record(entry);
			if (!item) continue;
			const parsed: ApprovalFormFieldAnswer = {};
			if (typeof item.value === 'string' || typeof item.value === 'boolean' || (typeof item.value === 'number' && Number.isFinite(item.value))) {
				parsed.value = item.value;
			} else if (Array.isArray(item.value) && item.value.every((v): v is string => typeof v === 'string')) {
				parsed.value = item.value;
			}
			if (typeof item.custom === 'string') {
				parsed.custom = item.custom;
			}
			if (typeof item.skipped === 'boolean') {
				parsed.skipped = item.skipped;
			}
			answers[id] = parsed;
		}
	}
	const customReply = typeof input.customReply === 'string' ? input.customReply : undefined;
	return { action, answers, customReply };
}

/** The WebView form is untrusted input. Validate against the request still pending on the host. */
export function validateApprovalFormSubmission(
	form: ApprovalForm,
	submission: ApprovalFormSubmission,
): Record<string, ApprovalFormFieldAnswer> {
	if (submission.action === 'decline' || submission.action === 'cancel') return {};
	if (submission.action === 'openUrl' && (!form.url || form.fields.length)) {
		throw new Error('This request does not accept an external URL response.');
	}
	if (submission.action === 'accept' && form.url && !form.fields.length) {
		throw new Error('Open the indicated page to accept this request.');
	}
	const answers = new Map<string, ApprovalFormFieldAnswer>();
	const within = (value: number, field: ApprovalFormField): boolean =>
		(field.min === undefined || value >= field.min) && (field.max === undefined || value <= field.max);
	for (const field of form.fields) {
		const entry = submission.answers && Object.hasOwn(submission.answers, field.id) ? submission.answers[field.id] : undefined;
		const label = field.title || field.description || field.id;
		const invalid = (): never => { throw new Error(`Check the answer for “${label}”.`); };
		if (!entry || entry.skipped) {
			if (field.required) invalid();
			continue;
		}
		const value = entry.value;
		const custom = entry.custom?.trim() || undefined;
		if (custom && !field.allowCustom) invalid();
		const isOption = (candidate: string): boolean => Boolean(field.options?.some(option => option.value === candidate));
		switch (field.kind) {
			case 'text':
				if (typeof value !== 'string' || (!field.allowEmpty && !value.trim())
					|| !within(typeof value === 'string' ? [...value].length : 0, field)) invalid();
				break;
			case 'number':
			case 'integer':
				if (typeof value !== 'number' || !Number.isFinite(value)
					|| (field.kind === 'integer' && !Number.isInteger(value)) || !within(value, field)) invalid();
				break;
			case 'boolean':
				if (typeof value !== 'boolean' || custom) invalid();
				break;
			case 'single-select':
				if (custom ? value !== undefined : typeof value !== 'string' || !isOption(value)) invalid();
				break;
			case 'multi-select':
				if (!Array.isArray(value) || !value.every(item => typeof item === 'string' && isOption(item))
					|| new Set(value).size !== value.length || !within(value.length + (custom ? 1 : 0), field)) invalid();
				break;
		}
		answers.set(field.id, { value, ...(custom ? { custom } : {}) });
	}
	return Object.fromEntries(answers);
}

export async function openApprovalUrl(raw: string): Promise<void> {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new Error('The request contains an invalid URL.');
	}
	if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) {
		throw new Error('Only HTTPS URLs without embedded credentials can be opened.');
	}
	if (!(await vscode.env.openExternal(vscode.Uri.parse(url.href, true)))) {
		throw new Error('Could not open the requested URL.');
	}
}

export type SelectOption = {
	value: string;
	label: string;
	description?: string;
};

export type ElicitationTextField = {
	id: string;
	kind: 'text';
	title?: string;
	description?: string;
	required: boolean;
	minLength?: number;
	maxLength?: number;
	defaultValue?: string;
};

export type ElicitationField =
	| ElicitationTextField
	| {
		id: string;
		kind: 'number' | 'integer';
		title?: string;
		description?: string;
		required: boolean;
		minimum?: number;
		maximum?: number;
		defaultValue?: number;
	}
	| {
		id: string;
		kind: 'boolean';
		title?: string;
		description?: string;
		required: boolean;
		defaultValue?: boolean;
	}
	| {
		id: string;
		kind: 'single-select';
		title?: string;
		description?: string;
		required: boolean;
		options: SelectOption[];
		defaultValue?: string;
		otherField?: ElicitationTextField;
	}
	| {
		id: string;
		kind: 'multi-select';
		title?: string;
		description?: string;
		required: boolean;
		options: SelectOption[];
		minItems?: number;
		maxItems?: number;
		defaultValue?: string[];
		otherField?: ElicitationTextField;
	};

export type ParsedElicitation = {
	mode: 'form' | 'url';
	message: string;
	url?: string;
	fields: ElicitationField[];
};

export type ElicitationOutcome = {
	action: 'accept' | 'decline' | 'cancel';
	content?: Record<string, unknown>;
};

export type CodexUserInputQuestion = {
	id: string;
	header?: string;
	question: string;
	isOther: boolean;
	isSecret: boolean;
	options: { label: string; description?: string }[];
};

function finiteNumber(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function parseTitledOptions(list: unknown): SelectOption[] {
	if (!Array.isArray(list)) return [];
	const options: SelectOption[] = [];
	for (const raw of list) {
		const item = record(raw);
		const value = string(item?.const);
		if (value === undefined) continue;
		const label = string(item?.title)?.trim() || value;
		const description = string(item?.description)?.trim() || undefined;
		options.push({ value, label, description });
	}
	return options;
}

function parseEnumOptions(values: unknown, names?: unknown): SelectOption[] {
	if (!Array.isArray(values)) return [];
	const labels = Array.isArray(names) ? names : [];
	const options: SelectOption[] = [];
	for (let i = 0; i < values.length; i++) {
		const value = string(values[i]);
		if (value === undefined) continue;
		const label = string(labels[i])?.trim() || value;
		options.push({ value, label });
	}
	return options;
}

const OTHER_TITLE_RE = /^other(?:\s*\(.*\))?$/i;
const OTHER_DESC_RE = /^optional\s+free-?form\s+answer\s+to:\s*(.+)$/i;

type ElicitationSelectField = Extract<ElicitationField, { kind: 'single-select' | 'multi-select' }>;

function canAcceptOtherField(field: ElicitationField): field is ElicitationSelectField {
	if (field.kind !== 'single-select' && field.kind !== 'multi-select') return false;
	if (field.otherField) return false;
	if (field.kind === 'single-select') return !field.required;
	return !field.required || (field.minItems ?? 0) === 0;
}

function isOtherIdPair(selectId: string, textId: string): boolean {
	if (!textId.startsWith(selectId)) return false;
	const suffix = textId.slice(selectId.length);
	return suffix.length > 0 && /^[_.-]?other$/i.test(suffix);
}

function matchesExplicitOtherField(select: ElicitationSelectField, text: ElicitationTextField): boolean {
	const title = text.title?.trim();
	const desc = text.description?.trim();
	const isOtherTitle = !title || OTHER_TITLE_RE.test(title);

	if (isOtherTitle && desc) {
		const match = OTHER_DESC_RE.exec(desc);
		if (match) {
			const target = match[1].trim();
			if (target && (target === select.title?.trim() || target === select.description?.trim() || target === select.id)) {
				return true;
			}
		}
	}

	if (isOtherIdPair(select.id, text.id)) {
		if (isOtherTitle || /\bother\b/i.test(title) || Boolean(desc && OTHER_DESC_RE.test(desc))) {
			return true;
		}
	}

	return false;
}

function matchesAdjacentGenericOtherField(text: ElicitationTextField): boolean {
	const title = text.title?.trim();
	const desc = text.description?.trim();
	if (desc && OTHER_DESC_RE.test(desc)) return false;
	return (!title || OTHER_TITLE_RE.test(title)) && /^other$/i.test(text.id);
}

function mergeElicitationOtherFields(rawFields: ElicitationField[]): ElicitationField[] {
	const merged: ElicitationField[] = [];
	const findTarget = (text: ElicitationTextField): ElicitationSelectField | undefined => {
		for (let i = merged.length - 1; i >= 0; i--) {
			const candidate = merged[i];
			if (canAcceptOtherField(candidate) && matchesExplicitOtherField(candidate, text)) {
				return candidate;
			}
		}
		const prev = merged.at(-1);
		if (prev && canAcceptOtherField(prev) && matchesAdjacentGenericOtherField(text)) {
			return prev;
		}
		return undefined;
	};

	for (const field of rawFields) {
		if (field.kind === 'text' && !field.required && field.defaultValue === undefined) {
			const target = findTarget(field);
			if (target) {
				target.otherField = field;
				continue;
			}
		}
		merged.push(field);
	}
	return merged;
}

export function parseElicitationParams(params: Record<string, unknown>): ParsedElicitation {
	const rawMode = string(params.mode);
	const url = string(params.url)?.trim() || undefined;
	const message = string(params.message)?.trim() || '';
	const schema = record(params.requestedSchema);
	const props = record(schema?.properties);
	const requiredSet = new Set(
		Array.isArray(schema?.required)
			? schema.required.filter((item): item is string => typeof item === 'string')
			: [],
	);
	const fields: ElicitationField[] = [];
	if (props) {
		for (const [id, rawProp] of Object.entries(props)) {
			const prop = record(rawProp);
			if (!prop) continue;
			const type = string(prop.type);
			const title = string(prop.title)?.trim() || undefined;
			const description = string(prop.description)?.trim() || undefined;
			const required = requiredSet.has(id);

			if (type === 'boolean') {
				fields.push({
					id,
					kind: 'boolean',
					title,
					description,
					required,
					defaultValue: typeof prop.default === 'boolean' ? prop.default : undefined,
				});
				continue;
			}
			if (type === 'number' || type === 'integer') {
				fields.push({
					id,
					kind: type,
					title,
					description,
					required,
					minimum: finiteNumber(prop.minimum),
					maximum: finiteNumber(prop.maximum),
					defaultValue: finiteNumber(prop.default),
				});
				continue;
			}
			if (type === 'array') {
				const items = record(prop.items);
				const titled = parseTitledOptions(items?.anyOf ?? items?.oneOf);
				const options = titled.length ? titled : parseEnumOptions(items?.enum, items?.enumNames);
				if (options.length) {
					fields.push({
						id,
						kind: 'multi-select',
						title,
						description,
						required,
						options,
						minItems: finiteNumber(prop.minItems),
						maxItems: finiteNumber(prop.maxItems),
						defaultValue: Array.isArray(prop.default)
							? prop.default.filter((item): item is string => typeof item === 'string')
							: undefined,
					});
					continue;
				}
			}
			const oneOfOptions = parseTitledOptions(prop.oneOf);
			const enumOptions = oneOfOptions.length ? oneOfOptions : parseEnumOptions(prop.enum, prop.enumNames);
			if (enumOptions.length) {
				fields.push({
					id,
					kind: 'single-select',
					title,
					description,
					required,
					options: enumOptions,
					defaultValue: string(prop.default),
				});
				continue;
			}
			fields.push({
				id,
				kind: 'text',
				title,
				description,
				required,
				minLength: finiteNumber(prop.minLength),
				maxLength: finiteNumber(prop.maxLength),
				defaultValue: string(prop.default),
			});
		}
	}
	const mode: 'form' | 'url' = rawMode === 'url' || (rawMode !== 'form' && Boolean(url) && fields.length === 0) ? 'url' : 'form';
	return { mode, message, url: mode === 'url' ? url : undefined, fields: mode === 'form' ? mergeElicitationOtherFields(fields) : [] };
}

export function elicitationApprovalView(key: string, agentLabel: string, params: Record<string, unknown>): QuestionApprovalView {
	const parsed = parseElicitationParams(params);
	const lines: string[] = [];
	if (parsed.message) lines.push(parsed.message);
	if (parsed.url) lines.push(parsed.url);
	for (const field of parsed.fields) {
		const heading = field.title && field.description && field.title !== field.description
			? `${field.title}: ${field.description}`
			: (field.title || field.description || field.id);
		if (heading) lines.push(heading);
		if (field.kind === 'single-select' || field.kind === 'multi-select') {
			for (const option of field.options) {
				const suffix = option.description ? ` — ${option.description}` : '';
				lines.push(`• ${option.label}${suffix}`);
			}
		}
	}
	let decisions: QuestionApprovalDecision[];
	if (parsed.mode === 'url' && parsed.url) {
		decisions = [
			{ id: 'openUrl', label: 'Open URL & Accept' },
			{ id: 'decline', label: 'Decline' },
		];
	} else if (parsed.fields.length === 1 && parsed.fields[0].kind === 'single-select'
		&& parsed.fields[0].options.length > 0 && parsed.fields[0].options.length <= 4) {
		decisions = parsed.fields[0].options.map((option, index) => ({ id: `option:${index}`, label: option.label }));
		if (parsed.fields[0].otherField) {
			decisions.push({ id: 'custom', label: 'Other…' });
		}
		decisions.push({ id: 'decline', label: 'Dismiss' });
	} else if (parsed.fields.length === 1 && parsed.fields[0].kind === 'boolean') {
		decisions = [
			{ id: 'bool:true', label: 'Yes' },
			{ id: 'bool:false', label: 'No' },
			{ id: 'decline', label: 'Dismiss' },
		];
	} else {
		decisions = [
			{ id: 'answer', label: parsed.fields.length ? 'Answer' : 'Accept' },
			{ id: 'decline', label: 'Dismiss' },
		];
	}
	const formFields: ApprovalFormField[] = parsed.fields.map(field => {
		switch (field.kind) {
			case 'text':
				return {
					id: field.id,
					kind: 'text',
					title: field.title,
					description: field.description,
					required: field.required,
					min: field.minLength,
					max: field.maxLength,
					allowEmpty: !field.minLength,
					defaultValue: field.defaultValue,
				};
			case 'number':
			case 'integer':
				return {
					id: field.id,
					kind: field.kind,
					title: field.title,
					description: field.description,
					required: field.required,
					min: field.minimum,
					max: field.maximum,
					defaultValue: field.defaultValue,
				};
			case 'boolean':
				return {
					id: field.id,
					kind: 'boolean',
					title: field.title,
					description: field.description,
					required: field.required,
					allowCustom: false,
					defaultValue: field.defaultValue,
				};
			case 'single-select':
				return {
					id: field.id,
					kind: 'single-select',
					title: field.title,
					description: field.description,
					required: field.required,
					allowCustom: Boolean(field.otherField),
					options: field.options.map(option => ({
						value: option.value,
						label: option.label,
						description: option.description,
					})),
					defaultValue: field.defaultValue,
				};
			case 'multi-select':
				return {
					id: field.id,
					kind: 'multi-select',
					title: field.title,
					description: field.description,
					required: field.required,
					allowCustom: Boolean(field.otherField),
					options: field.options.map(option => ({
						value: option.value,
						label: option.label,
						description: option.description,
					})),
					min: field.minItems,
					max: field.maxItems,
					defaultValue: field.defaultValue,
				};
		}
	});
	const form: ApprovalForm = {
		source: agentLabel || undefined,
		message: parsed.message || undefined,
		url: parsed.url,
		fields: formFields,
		submitLabel: parsed.mode === 'url' && parsed.url ? 'Open in browser' : (formFields.length ? 'Submit' : 'Accept'),
		dismissLabel: parsed.mode === 'url' && parsed.url ? 'Decline' : 'Dismiss',
	};
	const singleTitle = parsed.fields.length === 1 ? parsed.fields[0].title : undefined;
	return {
		key,
		title: singleTitle || `${agentLabel} needs input`,
		detail: lines.join('\n'),
		decisions,
		form,
	};
}

export async function resolveElicitationSubmission(
	params: Record<string, unknown>,
	submission: ApprovalFormSubmission,
): Promise<ElicitationOutcome> {
	if (submission.action === 'decline' || submission.action === 'cancel') {
		return { action: submission.action };
	}
	const parsed = parseElicitationParams(params);
	const form = elicitationApprovalView('', '', params).form!;
	const answers = validateApprovalFormSubmission(form, submission);
	if (parsed.mode === 'url') {
		if (submission.action !== 'openUrl' || !parsed.url) throw new Error('The request does not contain an actionable URL.');
		await openApprovalUrl(parsed.url);
		return { action: 'accept' };
	}
	const content: Record<string, unknown> = {};
	const fieldById = new Map(parsed.fields.map(field => [field.id, field]));
	for (const [id, answer] of Object.entries(answers)) {
		const field = fieldById.get(id);
		if (!field) continue;
		if ((field.kind === 'single-select' || field.kind === 'multi-select') && field.otherField) {
			if (answer.custom !== undefined) {
				const customLength = [...answer.custom].length;
				if ((field.otherField.minLength !== undefined && customLength < field.otherField.minLength)
					|| (field.otherField.maxLength !== undefined && customLength > field.otherField.maxLength)) {
					const label = field.otherField.title || field.otherField.description || field.otherField.id;
					throw new Error(`Check the answer for “${label}”.`);
				}
				content[field.otherField.id] = answer.custom;
			}
			if (field.kind === 'single-select') {
				if (answer.value !== undefined) {
					content[id] = answer.value;
				}
			} else {
				const selected = Array.isArray(answer.value) ? answer.value : [];
				if (selected.length > 0 || answer.custom === undefined || field.required) {
					content[id] = selected;
				}
			}
			continue;
		}
		content[id] = answer.value;
	}
	return { action: 'accept', content };
}

async function promptElicitationField(
	field: ElicitationField,
	prefix: string,
	contextMessage: string,
	token: vscode.CancellationToken,
): Promise<{ skipped: boolean; value?: unknown; otherValue?: string } | undefined> {
	const title = prefix + (field.title || field.id);
	const prompt = field.description || contextMessage || field.title || field.id;
	switch (field.kind) {
		case 'text': {
			const value = await vscode.window.showInputBox({
				title,
				prompt,
				value: field.defaultValue,
				placeHolder: field.required ? undefined : 'Optional (leave empty to skip)',
				validateInput: text => {
					if (!text.trim() && field.required) return 'This field is required.';
					if (text && field.minLength !== undefined && text.length < field.minLength) return `Minimum length is ${field.minLength}.`;
					if (text && field.maxLength !== undefined && text.length > field.maxLength) return `Maximum length is ${field.maxLength}.`;
					return undefined;
				},
			}, token);
			if (value === undefined) return undefined;
			if (!value.trim() && !field.required) return { skipped: true };
			return { skipped: false, value };
		}
		case 'number':
		case 'integer': {
			const value = await vscode.window.showInputBox({
				title,
				prompt,
				value: field.defaultValue !== undefined ? String(field.defaultValue) : undefined,
				placeHolder: field.required ? undefined : 'Optional (leave empty to skip)',
				validateInput: text => {
					const trimmed = text.trim();
					if (!trimmed) return field.required ? 'Enter a number.' : undefined;
					const parsed = Number(trimmed);
					if (!Number.isFinite(parsed)) return 'Enter a valid number.';
					if (field.kind === 'integer' && !Number.isInteger(parsed)) return 'Enter a whole number.';
					if (field.minimum !== undefined && parsed < field.minimum) return `Must be at least ${field.minimum}.`;
					if (field.maximum !== undefined && parsed > field.maximum) return `Must be at most ${field.maximum}.`;
					return undefined;
				},
			}, token);
			if (value === undefined) return undefined;
			if (!value.trim() && !field.required) return { skipped: true };
			return { skipped: false, value: Number(value.trim()) };
		}
		case 'boolean': {
			const items: (vscode.QuickPickItem & { value?: boolean; skip?: boolean })[] = [
				{ label: 'Yes', value: true, description: field.defaultValue === true ? 'Default' : undefined },
				{ label: 'No', value: false, description: field.defaultValue === false ? 'Default' : undefined },
			];
			if (!field.required) items.push({ label: 'Skip', skip: true });
			const choice = await vscode.window.showQuickPick(items, { title, placeHolder: prompt }, token);
			if (!choice) return undefined;
			if (choice.skip) return { skipped: true };
			return { skipped: false, value: Boolean(choice.value) };
		}
		case 'single-select': {
			const items: (vscode.QuickPickItem & { optionValue?: string; other?: boolean; skip?: boolean })[] = field.options.map(option => ({
				label: option.label,
				description: option.value === field.defaultValue ? 'Default' : undefined,
				detail: option.description,
				optionValue: option.value,
			}));
			if (field.otherField) items.push({ label: 'Enter a different answer…', other: true });
			if (!field.required) items.push({ label: 'Skip', skip: true });
			const choice = await vscode.window.showQuickPick(items, { title, placeHolder: prompt, matchOnDetail: true }, token);
			if (!choice) return undefined;
			if (choice.skip) return { skipped: true };
			if (choice.other && field.otherField) {
				const custom = await promptElicitationField({ ...field.otherField, required: true }, prefix, contextMessage, token);
				if (!custom || custom.skipped || typeof custom.value !== 'string') return undefined;
				return { skipped: false, otherValue: custom.value };
			}
			return { skipped: false, value: choice.optionValue };
		}
		case 'multi-select': {
			const defaults = new Set(field.defaultValue ?? []);
			const items: (vscode.QuickPickItem & { optionValue: string })[] = field.options.map(option => ({
				label: option.label,
				detail: option.description,
				picked: defaults.has(option.value),
				optionValue: option.value,
			}));
			const picked = await vscode.window.showQuickPick(items, {
				title,
				placeHolder: prompt,
				canPickMany: true,
				matchOnDetail: true,
			}, token);
			if (!picked) return undefined;
			const values = picked.map(item => item.optionValue);
			let otherValue: string | undefined;
			if (field.otherField) {
				const custom = await promptElicitationField(field.otherField, prefix, contextMessage, token);
				if (!custom) return undefined;
				if (!custom.skipped && typeof custom.value === 'string' && custom.value.trim()) {
					otherValue = custom.value.trim();
				}
			}
			if (!values.length && !otherValue && !field.required) return { skipped: true };
			return {
				skipped: false,
				value: values.length > 0 || !otherValue || field.required ? values : undefined,
				...(otherValue ? { otherValue } : {}),
			};
		}
	}
}

export async function resolveElicitationDecision(
	params: Record<string, unknown>,
	decision: string,
	token: vscode.CancellationToken,
): Promise<ElicitationOutcome | undefined> {
	const parsed = parseElicitationParams(params);
	if (decision === 'decline' || decision === 'cancel') {
		return { action: decision };
	}
	if (decision === 'openUrl' && parsed.mode === 'url' && parsed.url) {
		await openApprovalUrl(parsed.url);
		return { action: 'accept' };
	}
	if (decision.startsWith('option:') && parsed.fields.length === 1 && parsed.fields[0].kind === 'single-select') {
		const index = Number(decision.slice('option:'.length));
		const option = Number.isInteger(index) ? parsed.fields[0].options[index] : undefined;
		if (!option) return undefined;
		return { action: 'accept', content: { [parsed.fields[0].id]: option.value } };
	}
	if (decision === 'custom' && parsed.fields.length === 1 && parsed.fields[0].kind === 'single-select' && parsed.fields[0].otherField) {
		const otherField = parsed.fields[0].otherField;
		const answered = await promptElicitationField({ ...otherField, required: true }, '', parsed.message, token);
		if (!answered || answered.skipped) return undefined;
		return { action: 'accept', content: { [otherField.id]: answered.value } };
	}
	if ((decision === 'bool:true' || decision === 'bool:false') && parsed.fields.length === 1 && parsed.fields[0].kind === 'boolean') {
		return { action: 'accept', content: { [parsed.fields[0].id]: decision === 'bool:true' } };
	}
	if (parsed.mode === 'url') return undefined;
	const content: Record<string, unknown> = {};
	for (let i = 0; i < parsed.fields.length; i++) {
		if (token.isCancellationRequested) return undefined;
		const field = parsed.fields[i];
		const prefix = parsed.fields.length > 1 ? `(${i + 1}/${parsed.fields.length}) ` : '';
		const answered = await promptElicitationField(field, prefix, parsed.message, token);
		if (!answered) return undefined;
		if (!answered.skipped) {
			if (answered.value !== undefined) {
				content[field.id] = answered.value;
			}
			if (answered.otherValue !== undefined && (field.kind === 'single-select' || field.kind === 'multi-select') && field.otherField) {
				content[field.otherField.id] = answered.otherValue;
			}
		}
	}
	return { action: 'accept', content };
}

export function parseCodexUserInputQuestions(value: unknown): CodexUserInputQuestion[] {
	const questions: CodexUserInputQuestion[] = [];
	for (const raw of Array.isArray(value) ? value : []) {
		const q = record(raw);
		const id = string(q?.id);
		const question = string(q?.question);
		if (!id || !question) continue;
		const options: { label: string; description?: string }[] = [];
		for (const item of Array.isArray(q?.options) ? q.options : []) {
			const option = record(item);
			const label = string(option?.label);
			if (label) {
				options.push({ label, description: string(option?.description)?.trim() || undefined });
			}
		}
		questions.push({
			id,
			header: string(q?.header)?.trim() || undefined,
			question,
			isOther: q?.isOther === true,
			isSecret: q?.isSecret === true,
			options,
		});
	}
	return questions;
}

export function codexUserInputApprovalView(key: string, value: unknown): QuestionApprovalView {
	const questions = parseCodexUserInputQuestions(value);
	const lines: string[] = [];
	for (const question of questions) {
		const heading = question.header && question.header !== question.question
			? `${question.header}: ${question.question}`
			: question.question;
		lines.push(heading);
		for (const option of question.options) {
			const suffix = option.description ? ` — ${option.description}` : '';
			lines.push(`• ${option.label}${suffix}`);
		}
	}
	let decisions: QuestionApprovalDecision[];
	if (questions.length === 1 && !questions[0].isSecret && questions[0].options.length > 0 && questions[0].options.length <= 4) {
		decisions = questions[0].options.map((option, index) => ({
			id: `option:${index}`,
			label: option.label,
		}));
		if (questions[0].isOther) {
			decisions.push({ id: 'custom', label: 'Other…' });
		}
		decisions.push({ id: 'decline', label: 'Dismiss' });
	} else {
		decisions = [
			{ id: 'answer', label: 'Answer' },
			{ id: 'decline', label: 'Dismiss' },
		];
	}
	const formFields: ApprovalFormField[] = questions.map(question => {
		if (question.options.length > 0 && !question.isSecret) {
			return {
				id: question.id,
				kind: 'single-select',
				title: question.header || question.question,
				description: question.header && question.header !== question.question ? question.question : undefined,
				required: true,
				allowCustom: question.isOther,
				options: question.options.map(option => ({
					value: option.label,
					label: option.label,
					description: option.description,
				})),
			};
		}
		return {
			id: question.id,
			kind: 'text',
			title: question.header || question.question,
			description: question.header && question.header !== question.question ? question.question : undefined,
			required: true,
			secret: question.isSecret,
		};
	});
	const singleTitle = questions.length === 1 ? questions[0].header : undefined;
	return {
		key,
		title: singleTitle || 'Codex needs input',
		detail: lines.join('\n'),
		decisions,
		form: {
			fields: formFields,
			submitLabel: 'Submit',
			dismissLabel: 'Dismiss',
		},
	};
}

export function resolveCodexUserInputSubmission(
	value: unknown,
	submission: ApprovalFormSubmission,
): Record<string, { answers: string[] }> {

	if (submission.action === 'decline' || submission.action === 'cancel') return {};
	const form = codexUserInputApprovalView('', value).form!;
	const answers = validateApprovalFormSubmission(form, submission);
	return Object.fromEntries(Object.entries(answers).flatMap(([id, answer]) => {
		const text = answer.custom ?? answer.value;
		return typeof text === 'string' ? [[id, { answers: [text] }]] : [];
	}));
}

export async function resolveCodexUserInputDecision(
	value: unknown,
	decision: string,
	token: vscode.CancellationToken,
): Promise<Record<string, { answers: string[] }> | undefined> {
	if (decision === 'decline') {
		return {};
	}
	const questions = parseCodexUserInputQuestions(value);
	if (decision.startsWith('option:') && questions.length === 1) {
		const index = Number(decision.slice('option:'.length));
		const option = Number.isInteger(index) ? questions[0].options[index] : undefined;
		if (!option) return undefined;
		return { [questions[0].id]: { answers: [option.label] } };
	}
	const answers: [string, { answers: string[] }][] = [];
	const forceFreeform = decision === 'custom';
	for (let i = 0; i < questions.length; i++) {
		if (token.isCancellationRequested) return undefined;
		const question = questions[i];
		const prefix = questions.length > 1 ? `(${i + 1}/${questions.length}) ` : '';
		const title = prefix + (question.header || question.question);
		let answer: string | undefined;
		if ((forceFreeform && i === 0) || !question.options.length) {
			answer = await vscode.window.showInputBox({
				title,
				prompt: question.question,
				password: question.isSecret,
			}, token);
		} else {
			const items: (vscode.QuickPickItem & { other?: boolean })[] = question.options.map(option => ({
				label: option.label,
				detail: option.description,
			}));
			if (question.isOther) {
				items.push({ label: 'Enter a different answer…', other: true });
			}
			const choice = await vscode.window.showQuickPick(items, {
				title,
				placeHolder: question.question,
				matchOnDetail: true,
			}, token);
			if (!choice) return undefined;
			answer = choice.other
				? await vscode.window.showInputBox({ title, prompt: question.question, password: question.isSecret }, token)
				: choice.label;
		}
		if (answer === undefined) return undefined;
		answers.push([question.id, { answers: [answer] }]);
	}
	return Object.fromEntries(answers);
}
