import { createEffect, createSignal, For } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { CloseIcon, QueueArrowDownIcon, QueueArrowUpIcon } from '../icons';
import { useChat } from '../store/chatStore';
import type { QueuedItem } from '../types';

function QueuedRow(props: { item: QueuedItem; index: number; total: number }): JSX.Element {
	const chat = useChat();
	const [editing, setEditing] = createSignal(false);
	const [draft, setDraft] = createSignal('');
	let textareaEl: HTMLTextAreaElement | undefined;

	// Sync external server text when not currently editing
	createEffect(
		() => ({ text: props.item.text, isEditing: editing() }),
		({ text, isEditing }) => {
			if (!isEditing) {
				setDraft(text);
			}
		},
	);

	function startEdit(): void {
		setDraft(props.item.text);
		setEditing(true);
		chat.queueAction('editStart', props.item.id, props.item.text);
		queueMicrotask(() => textareaEl?.focus());
	}

	function saveEdit(): void {
		const value = draft();
		if (!value.trim()) {
			return;
		}
		setEditing(false);
		chat.queueAction('edit', props.item.id, value);
	}

	function cancelEdit(): void {
		setEditing(false);
		setDraft(props.item.text);
		chat.queueAction('editCancel', props.item.id, props.item.text);
	}

	return (
		<div class="queued-message">
			<span class="queued-badge" data-tone={props.item.failed ? 'error' : undefined}>
				{props.item.failed ? 'Paused' : 'Queued'}
			</span>
			<textarea
				ref={(el) => { textareaEl = el; }}
				class="queued-text"
				rows={1}
				readonly={!editing()}
				aria-label={`Queued message ${props.index + 1}`}
				value={draft()}
				onInput={(event) => setDraft(event.currentTarget.value)}
				onKeyDown={(event) => {
					if (editing() && event.key === 'Escape') {
						event.preventDefault();
						cancelEdit();
					}
				}}
			/>
			<div class="queued-actions">
				<button
					type="button"
					class="ghost"
					title="Edit queued message"
					aria-label="Edit queued message"
					onClick={() => (editing() ? saveEdit() : startEdit())}
				>
					{editing() ? 'Save' : 'Edit'}
				</button>
				<button
					type="button"
					class="ghost"
					title="Cancel queued edit"
					aria-label="Cancel queued edit"
					hidden={!editing()}
					onClick={cancelEdit}
				>
					Cancel
				</button>
				<button
					type="button"
					class="ghost icon-btn"
					title="Move earlier"
					aria-label="Move earlier"
					disabled={props.index === 0}
					onClick={() => chat.queueAction('up', props.item.id, draft())}
				>
					<QueueArrowUpIcon />
				</button>
				<button
					type="button"
					class="ghost icon-btn"
					title="Move later"
					aria-label="Move later"
					disabled={props.index >= props.total - 1}
					onClick={() => chat.queueAction('down', props.item.id, draft())}
				>
					<QueueArrowDownIcon />
				</button>
				<button
					type="button"
					class="ghost icon-btn"
					title="Remove queued message"
					aria-label="Remove queued message"
					onClick={() => chat.queueAction('remove', props.item.id, draft())}
				>
					<CloseIcon />
				</button>
				<button
					type="button"
					class="ghost"
					title="Resume queued message"
					aria-label="Resume queued message"
					hidden={!props.item.failed}
					onClick={() => chat.queueAction('retry', props.item.id, draft())}
				>
					Resume
				</button>
			</div>
		</div>
	);
}

export function QueuedList(): JSX.Element {
	const chat = useChat();

	return (
		<div id="queued" aria-label="Queued messages" hidden={!chat.store.queue.length}>
			<For each={chat.store.queue} keyed={item => item.id}>
				{(item, index) => (
					<QueuedRow item={item()} index={index()} total={chat.store.queue.length} />
				)}
			</For>
		</div>
	);
}
