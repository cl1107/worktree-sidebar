export type TurnActivity = {
	id: string;
	status: string;
	startedAt?: number;
	durationMs?: number;
};

function nonnegative(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export class ChatTurnActivity {
	private readonly turns = new Map<string, TurnActivity>();
	private readonly changed = new Set<string>();

	clear(): void {
		this.turns.clear();
		this.changed.clear();
	}

	start(id: string, native?: Record<string, unknown>): void {
		if (!this.turns.has(id)) {
			this.update(id, 'inProgress', native, Date.now());
		}
	}

	finish(id: string, status: string, native?: Record<string, unknown>): void {
		this.update(id, status, native, undefined, Date.now());
	}

	load(id: string, status: string, native?: Record<string, unknown>): void {
		if (!this.turns.has(id)) {
			this.update(id, status, native);
		}
	}

	private update(id: string, status: string, native?: Record<string, unknown>, start?: number, end?: number): void {
		const previous = this.turns.get(id);
		const nativeStart = nonnegative(native?.startedAt);
		const nativeEnd = nonnegative(native?.completedAt);
		const startedAt = nativeStart === undefined ? previous?.startedAt ?? start : nativeStart * 1000;
		const completedAt = nativeEnd === undefined ? end : nativeEnd * 1000;
		const durationMs = nonnegative(native?.durationMs) ?? previous?.durationMs
			?? (startedAt !== undefined && completedAt !== undefined ? Math.max(0, completedAt - startedAt) : undefined);
		this.turns.set(id, { id, status, startedAt, durationMs });
		this.changed.add(id);
	}

	drain(reset: boolean): TurnActivity[] {
		const turns = reset ? [...this.turns.values()] : [...this.changed].flatMap(id => this.turns.get(id) ?? []);
		this.changed.clear();
		return turns;
	}
}
