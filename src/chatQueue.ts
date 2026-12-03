import { record } from './stdioRpc';

export type QueuedPrompt<Input> = { id: string; text: string; input: Input; failed?: boolean; imageBytes?: number };

export class ChatQueue<Input> {
	private readonly items: QueuedPrompt<Input>[] = [];
	private readonly editing = new Set<string>();

	constructor(
		saved: readonly QueuedPrompt<Input>[] = [],
		private readonly onChange?: (items: readonly QueuedPrompt<Input>[]) => void,
	) {
		this.items.push(...saved.slice(0, 20));
		if (this.items[0]) {
			this.items[0] = { ...this.items[0], failed: true };
		}
	}

	private changed(): void {
		this.onChange?.(this.items.map(item => ({ ...item })));
	}

	add(item: QueuedPrompt<Input>): boolean {
		const imageBytes = this.items.reduce((total, existing) => total + (existing.imageBytes ?? 0), item.imageBytes ?? 0);
		if (this.items.length >= 20 || imageBytes > 24 * 1024 * 1024 || this.items.some(existing => existing.id === item.id)) {
			return false;
		}
		this.items.push(item);
		this.changed();
		return true;
	}

	hasReady(): boolean {
		const first = this.items[0];
		return Boolean(first && !first.failed && !this.editing.has(first.id));
	}

	next(): QueuedPrompt<Input> | undefined {
		const first = this.items[0];
		if (first && !first.failed && !this.editing.has(first.id)) {
			this.items.shift();
			this.changed();
			return first;
		}
	}

	fail(item: QueuedPrompt<Input>): void {
		this.items.unshift({ ...item, failed: true });
		this.changed();
	}

	pause(): void {
		if (this.items[0]) {
			this.items[0].failed = true;
			this.changed();
		}
	}

	cancelEdits(): void {
		this.editing.clear();
	}

	change(value: unknown): boolean {
		const action = record(value);
		const index = this.items.findIndex(item => item.id === action?.id);
		if (!action || index < 0) {
			return false;
		}
		const item = this.items[index];
		switch (action.action) {
			case 'remove':
				this.editing.delete(item.id);
				this.items.splice(index, 1);
				break;
			case 'editStart':
				this.editing.add(item.id);
				return true;
			case 'editCancel':
				this.editing.delete(item.id);
				return true;
			case 'edit':
				if (typeof action.text !== 'string' || !action.text.trim()) {
					return false;
				}
				item.text = action.text;
				this.editing.delete(item.id);
				break;
			case 'up':
				if (index > 0) {
					this.items.splice(index, 1);
					this.items.splice(index - 1, 0, item);
				}
				break;
			case 'down':
				if (index < this.items.length - 1) {
					this.items.splice(index, 1);
					this.items.splice(index + 1, 0, item);
				}
				break;
			case 'retry':
				item.failed = false;
				break;
			default:
				return false;
		}
		this.changed();
		return true;
	}

	view(): { id: string; text: string; failed?: boolean }[] {
		return this.items.map(({ id, text, failed }) => ({ id, text, failed }));
	}
}
