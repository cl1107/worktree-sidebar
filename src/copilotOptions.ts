import type { AgentInfo, ConfigPropertySchema, ModelSelection, SessionModelInfo, SessionState } from '@microsoft/agent-host-protocol' with { 'resolution-mode': 'import' };

function choices(schema?: ConfigPropertySchema) {
	if (!schema || schema.readOnly) return [];
	return schema.enum?.flatMap((value, index) => typeof value === 'string' ? [{
		value, label: schema.enumLabels?.[index] ?? value, description: schema.enumDescriptions?.[index],
		default: value === schema.default,
	}] : []) ?? [];
}

export function copilotPermissionPicker(config?: SessionState['config'], busy = false) {
	const schema = config?.schema.properties.autoApprove;
	const allowed = config?.values.availableApprovalModes;
	const options = !schema?.sessionMutable ? [] : choices(schema)
		.filter(item => !Array.isArray(allowed) || allowed.includes(item.value))
		.map(item => ({ ...item, requiresConfirmation: !['default', 'manual', 'ask', 'prompt'].includes(item.value) }));
	const current = config?.values.autoApprove;
	const selected = typeof current === 'string' ? current : options.find(item => item.default)?.value ?? '';
	return { selected, options, busy };
}

export class CopilotOptions {
	private models: SessionModelInfo[] = [];
	private model?: SessionModelInfo;
	private effort?: string;
	session?: SessionState;

	catalog(agents: AgentInfo[]) {
		this.models = agents.find(agent => agent.provider === 'copilotcli')?.models.filter(item => item.policyState !== 'disabled') ?? [];
		this.model = this.models.find(item => item.id === this.model?.id);
		if (!this.efforts.some(item => item.value === this.effort)) this.effort = undefined;
	}

	get hasModels() {
		return this.models.length > 0;
	}

	restore(model: string, effort?: string) {
		if (!this.models.some(item => item.id === model)) return;
		this.selectModel(model);
		if (effort && this.efforts.some(item => item.value === effort)) this.selectEffort(effort);
	}

	selectModel(id: string) {
		const model = this.models.find(item => item.id === id);
		if (!model) throw new Error('This Copilot model is no longer available.');
		if (model !== this.model) this.effort = undefined;
		this.model = model;
	}

	selectEffort(value: string) {
		if (!this.efforts.some(item => item.value === value)) throw new Error('Unsupported Copilot effort level.');
		this.effort = value;
	}

	private get thinking() {
		return this.model?.configSchema?.properties.thinkingLevel;
	}

	private get efforts() {
		return choices(this.thinking);
	}

	get preference() {
		return this.model && { model: this.model.id, effort: this.effort };
	}

	get selection(): ModelSelection | undefined {
		if (!this.model) return undefined;
		return { id: this.model.id, config: this.effort ? { thinkingLevel: this.effort } : undefined };
	}

	get canImages() {
		return this.model?.supportsVision === true;
	}

	picker(loading: boolean) {
		const models = this.models.map(({ id, name, vendor }) => ({ value: id, label: name, description: vendor }));
		const efforts = this.efforts;
		const effort = efforts.find(item => item.value === (this.effort ?? this.thinking?.default));
		return {
			loading, busy: false, models, efforts, effortLabel: this.thinking?.title,
			model: models.find(item => item.value === this.model?.id),
			effort: effort ?? (efforts.length ? { value: '', label: 'Default' } : undefined),
		};
	}

	get approvals() {
		return this.permissionPicker(false).options;
	}

	permissionPicker(busy: boolean) {
		return copilotPermissionPicker(this.session?.config, busy);
	}

	get permission() {
		return this.approvals.find(item => item.value === this.session?.config?.values.autoApprove)?.label;
	}

	get skills() {
		return this.session?.customizations?.flatMap(container => {
			if (container.type !== 'directory' && container.type !== 'plugin') return [];
			if (container.type === 'directory' && !container.enabled) return [];
			if (container.type === 'plugin' && container.enablement?.[0]?.enabled === false) return [];
			return container.children?.flatMap(child => child.type === 'skill' && child.enabled !== false && !child.disableUserInvocation
				? [{ kind: 'skill' as const, id: child.id, label: child.name, detail: child.description }] : []) ?? [];
		}) ?? [];
	}
}
