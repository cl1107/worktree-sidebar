import { codexFileSnapshots, FileSnapshot } from './chatActions';
import { readChatImageDataUrl } from './chatImages';
import { ChatTurnActivity } from './chatTurnActivity';
import { record } from './stdioRpc';

export type Row = {
	id: string; label: string; text: string; detail?: string; folded?: boolean; status?: string;
	turnId?: string; hasDiff?: boolean; images?: string[]; imagePaths?: string[]; localImages?: string[];
	phase?: string; activityKind?: string;
};
type Delta = { id: string; text?: string; detail?: string };

export const string = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined;
const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((part): part is string => typeof part === 'string') : [];
const outputLimit = 24000;
const omitted = '\n[Output truncated]';

function preview(text: string | undefined): string | undefined {
	return text && text.length > outputLimit ? text.slice(0, outputLimit) + omitted : text;
}

export function toRow(turnId: string, value: unknown): Row | undefined {
	const item = record(value);
	const itemId = string(item?.id);
	if (!item || !itemId) {
		return;
	}
	const id = JSON.stringify([turnId, itemId]);
	const status = string(item.status);
	switch (item.type) {
		case 'userMessage': {
			const inputs = Array.isArray(item.content) ? item.content : [];
			const textParts: string[] = [];
			const images: string[] = [];
			const localImages: string[] = [];
			for (const input of inputs) {
				const part = record(input);
				if (part?.type === 'text') {
					const value = string(part.text);
					if (value) {
						textParts.push(value);
					}
				} else if (part?.type === 'image') {
					const source = readChatImageDataUrl(part.url);
					if (source) {
						images.push(source);
					}
				} else if (part?.type === 'localImage') {
					const localPath = string(part.path)?.trim();
					if (localPath) {
						localImages.push(localPath);
					}
				}
			}
			const text = textParts.join('\n');
			return {
				id, label: 'You', text, turnId, images,
				...(localImages.length ? { localImages } : {}),
			};
		}
		case 'agentMessage':
			return { id, label: 'Codex', text: string(item.text) ?? '', turnId, phase: string(item.phase) };
		case 'plan':
			return { id, label: 'Plan', text: string(item.text) ?? '', turnId };
		case 'reasoning':
			return { id, label: 'Reasoning', text: '', detail: preview(strings(item.summary).join('\n\n')), folded: true };
		case 'commandExecution': {
			const actions = Array.isArray(item.commandActions) ? item.commandActions : [];
			return { id, label: 'Command', text: string(item.command) ?? '', detail: preview(string(item.aggregatedOutput)), folded: true, status,
				activityKind: actions.length === 1 ? string(record(actions[0])?.type) : undefined };
		}
		case 'fileChange': {
			const changes = Array.isArray(item.changes) ? item.changes.map(record) : [];
			return { id, label: 'File changes', text: changes.map(change => string(change?.path)).filter(Boolean).join('\n'),
				detail: preview(changes.map(change => string(change?.diff)).filter(Boolean).join('\n')), folded: true, status };
		}
		case 'collabAgentToolCall': {
			const agents = record(item.agentsStates);
			const states = Object.entries(agents ?? {}).map(([id, entry]) => `${id} · ${string(record(entry)?.status) ?? 'unknown'}`);
			return { id, label: 'Agents', text: string(item.tool) ?? '', detail: preview(states.join('\n')), folded: true, status };
		}
		case 'mcpToolCall':
		case 'dynamicToolCall':
			return { id, label: 'Tool', text: [string(item.server), string(item.tool)].filter(Boolean).join(' · '), folded: true, status };
		case 'webSearch':
			return { id, label: 'Web search', text: string(item.query) ?? '', folded: true };
	}
}

const streams = new Map<string, { label: string; field: 'text' | 'detail' }>([
	['item/agentMessage/delta', { label: 'Codex', field: 'text' }],
	['item/plan/delta', { label: 'Plan', field: 'text' }],
	['item/reasoning/summaryTextDelta', { label: 'Reasoning', field: 'detail' }],
	['item/commandExecution/outputDelta', { label: 'Command', field: 'detail' }],
]);

export class CodexTranscript {
	readonly activity = new ChatTurnActivity();
	private readonly live = new Map<string, Row>();
	private readonly history: Row[][] = [];
	private readonly items = new Map<string, Row>();
	private readonly changed = new Map<string, Row>();
	private readonly deltas = new Map<string, Delta>();
	private readonly snapshots = new Map<string, FileSnapshot[]>();

	clear(): void {
		this.activity.clear();
		this.live.clear();
		this.history.length = 0;
		this.items.clear();
		this.changed.clear();
		this.deltas.clear();
		this.snapshots.clear();
	}

	diff(id: string): FileSnapshot[] {
		return this.snapshots.get(id) ?? [];
	}

	private saveSnapshots(row: Row, item: unknown): void {
		if (row.label === 'File changes') {
			const snapshots = codexFileSnapshots(item);
			if (snapshots.length) {
				this.snapshots.set(row.id, snapshots);
				row.hasDiff = true;
			}
		}
	}

	all(): Row[] {
		return [...this.history.flat(), ...this.live.values()];
	}

	get(id: string): Row | undefined {
		return this.items.get(id);
	}

	markChanged(row: Row): void {
		if (this.items.get(row.id) === row) {
			this.changed.set(row.id, row);
			this.deltas.delete(row.id);
		}
	}

	drain(): { rows: Row[]; deltas: Delta[] } {
		const result = { rows: [...this.changed.values()], deltas: [...this.deltas.values()] };
		this.changed.clear();
		this.deltas.clear();
		return result;
	}

	prepend(turnsNewestFirst: readonly unknown[]): Row[] {
		const rows: Row[] = [];
		for (const value of turnsNewestFirst.slice().reverse()) {
			const turn = record(value);
			const id = string(turn?.id);
			if (!id || !Array.isArray(turn?.items)) {
				continue;
			}
			this.activity.load(id, string(turn.status) ?? 'completed', turn);
			for (const item of turn.items) {
				const row = toRow(id, item);
				if (row && !this.items.has(row.id)) {
					row.turnId = id;
					this.saveSnapshots(row, item);
					this.items.set(row.id, row);
					rows.push(row);
				}
			}
		}
		this.history.unshift(rows);
		return rows;
	}

	event(method: string, params: Record<string, unknown>): boolean {
		const turnId = string(params.turnId);
		if (!turnId) {
			return false;
		}
		if (method === 'item/autoApprovalReview/started' || method === 'item/autoApprovalReview/completed') {
			const reviewId = string(params.reviewId);
			const review = record(params.review);
			const status = string(review?.status);
			if (!reviewId || !status) {
				return false;
			}
			this.upsert({
				id: JSON.stringify([turnId, 'review', reviewId]),
				label: 'Approval review',
				text: string(review?.rationale) ?? '',
				folded: true,
				status, turnId,
			});
			return true;
		}
		if (method === 'turn/plan/updated') {
			const plan = Array.isArray(params.plan) ? params.plan : [];
			const text = plan.flatMap(value => {
				const step = record(value);
				return typeof step?.step === 'string' ? [`${string(step.status) ?? 'pending'} · ${step.step}`] : [];
			}).join('\n');
			this.upsert({ id: JSON.stringify([turnId, 'task-plan']), label: 'Plan progress', text,
				detail: string(params.explanation), folded: true, turnId });
			return true;
		}
		if (method === 'item/started' || method === 'item/completed') {
			const row = toRow(turnId, params.item);
			if (!row) {
				return false;
			}
			row.turnId = turnId;
			if (row.folded && !row.status) {
				row.status = method === 'item/started' ? 'inProgress' : 'completed';
			}
			if (row.folded && row.detail === undefined) {
				row.detail = this.items.get(row.id)?.detail;
			}
			this.saveSnapshots(row, params.item);
			this.upsert(row);
			return true;
		}

		const stream = streams.get(method);
		const itemId = string(params.itemId);
		const text = string(params.delta);
		if (!stream || !itemId || !text) {
			return false;
		}
		const id = JSON.stringify([turnId, itemId]);
		const row = this.items.get(id);
		if (!row) {
			this.upsert({ id, label: stream.label, text: stream.field === 'text' ? text : '', folded: stream.field === 'detail',
				detail: stream.field === 'detail' ? preview(text) : undefined, turnId,
				status: stream.field === 'detail' ? 'inProgress' : undefined });
			return true;
		}
		const current = row[stream.field] ?? '';
		const addition = stream.field === 'detail'
			? current.length >= outputLimit ? '' : preview(current + text)?.slice(current.length) ?? ''
			: text;
		if (!addition) {
			return false;
		}
		row[stream.field] = current + addition;
		if (!this.changed.has(id)) {
			const delta = this.deltas.get(id) ?? { id };
			delta[stream.field] = (delta[stream.field] ?? '') + addition;
			this.deltas.set(id, delta);
		}
		return true;
	}

	private upsert(row: Row): void {
		const previous = this.items.get(row.id);
		const current = previous ? Object.assign(previous, row) : row;
		if (!previous) {
			this.items.set(row.id, current);
			this.live.set(row.id, current);
		}
		this.changed.set(row.id, current);
		this.deltas.delete(row.id);
	}

	fileChange(turnId: string, itemId: string): string | undefined {
		const row = this.items.get(JSON.stringify([turnId, itemId]));
		return row?.label === 'File changes' ? [row.text, row.detail].filter(Boolean).join('\n') : undefined;
	}
}
