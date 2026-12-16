import { createSignal, For, onSettled, Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { type CompletionToken, useChat } from '../store/chatStore';
import type { CompletionItem, CompletionKind, HostMessage } from '../types';

const MARKERS = { reference: '@', skill: '/' } as const;

const GLYPHS: Record<CompletionKind, string> = {
	file: '▤',
	symbol: '◇',
	directory: '▱',
	skill: '✦',
	command: '/',
};

function validCompletionItem(value: unknown): value is CompletionItem {
	if (!value || typeof value !== 'object') {
		return false;
	}
	const item = value as Partial<CompletionItem>;
	return (
		typeof item.kind === 'string'
		&& Object.hasOwn(GLYPHS, item.kind)
		&& typeof item.id === 'string'
		&& typeof item.label === 'string'
		&& (item.detail === undefined || typeof item.detail === 'string')
	);
}

function tokenAtCaret(prompt: HTMLTextAreaElement, dollarSkills: boolean): CompletionToken | undefined {
	if (prompt.selectionStart !== prompt.selectionEnd) {
		return undefined;
	}
	const caret = prompt.selectionEnd;
	const before = prompt.value.slice(0, caret);
	const after = prompt.value.slice(caret);
	const reference = /(?:^|\s)@([^\s@]*)$/.exec(before);
	if (reference) {
		const tail = /^[^\s@]*/.exec(after)?.[0] ?? '';
		return {
			kind: 'reference',
			query: reference[1],
			start: caret - reference[1].length - 1,
			end: caret + tail.length,
		};
	}
	const skillRe = dollarSkills ? /(?:^|\s)[/$]([\p{L}\p{N}_-]*)$/u : /(?:^|\s)\/([\p{L}\p{N}_-]*)$/u;
	const skill = skillRe.exec(before);
	if (skill && !/^[/.]/.test(after)) {
		const tail = /^[\p{L}\p{N}_-]*/u.exec(after)?.[0] ?? '';
		return {
			kind: 'skill',
			query: skill[1],
			start: caret - skill[1].length - 1,
			end: caret + tail.length,
		};
	}
	return undefined;
}

function sameToken(a: CompletionToken | undefined, b: CompletionToken | undefined): boolean {
	return Boolean(a && b && a.kind === b.kind && a.start === b.start && a.end === b.end && a.query === b.query);
}

export type CompletionController = {
	handleKeyDown: (event: KeyboardEvent) => boolean;
	handleInput: () => void;
	handleBlur: () => void;
	handleCompositionStart: () => void;
	handleCompositionEnd: () => void;
};

export function CompletionPopup(props: {
	getPromptEl: () => HTMLTextAreaElement | undefined;
	onReady: (controller: CompletionController) => void;
}): JSX.Element {
	const chat = useChat();
	const dollarSkills = () => chat.activeAgentId() === 'codex';

	const [open, setOpen] = createSignal(false);
	const [title, setTitle] = createSignal('');
	const [items, setItems] = createSignal<CompletionItem[]>([]);
	const [status, setStatus] = createSignal('');
	const [activeIndex, setActiveIndex] = createSignal(0);

	let listEl: HTMLDivElement | undefined;
	let activeRequest: { request: string; token: CompletionToken } | undefined;
	let pendingSelect: { request: string; token: CompletionToken; draft: string } | undefined;
	let dismissed: CompletionToken | undefined;
	let composing = false;
	let timer: ReturnType<typeof setTimeout> | undefined;

	function isEnabled(): boolean {
		const state = chat.store.serverState;
		return Boolean(state && !chat.isComposeBlocked());
	}

	function close(): void {
		if (timer !== undefined) {
			clearTimeout(timer);
			timer = undefined;
		}
		activeRequest = undefined;
		setOpen(false);
		setItems([]);
		setStatus('');
		props.getPromptEl()?.removeAttribute('aria-activedescendant');
	}

	function highlight(index: number, scroll: boolean): void {
		const currentItems = items();
		if (!currentItems.length) {
			return;
		}
		const clamped = Math.max(0, Math.min(index, currentItems.length - 1));
		setActiveIndex(clamped);
		const prompt = props.getPromptEl();
		if (prompt) {
			prompt.setAttribute('aria-activedescendant', `chat-completion-list-${clamped}`);
		}
		if (scroll && listEl) {
			listEl.children[clamped]?.scrollIntoView({ block: 'nearest' });
		}
	}

	function replaceRange(start: number, end: number, text: string): void {
		const prompt = props.getPromptEl();
		if (!prompt) {
			return;
		}
		prompt.setRangeText(text, start, end, 'end');
		chat.updatePromptText(prompt.value, true);
		prompt.dispatchEvent(new Event('input', { bubbles: true }));
	}

	function choose(item: CompletionItem): void {
		const prompt = props.getPromptEl();
		if (!prompt || !activeRequest || !isEnabled() || !sameToken(activeRequest.token, tokenAtCaret(prompt, dollarSkills()))) {
			close();
			return;
		}
		const request = crypto.randomUUID();
		pendingSelect = { request, token: activeRequest.token, draft: prompt.value };
		chat.setCompletionPending(true);
		close();
		chat.postMessage({ type: 'completionSelect', request, kind: item.kind, id: item.id });
	}

	function update(): void {
		const prompt = props.getPromptEl();
		if (!prompt) {
			return;
		}
		const token = tokenAtCaret(prompt, dollarSkills());
		if (pendingSelect || composing || document.activeElement !== prompt || !token || !isEnabled()) {
			close();
			return;
		}
		if (sameToken(token, dismissed) || sameToken(token, activeRequest?.token)) {
			return;
		}
		dismissed = undefined;
		if (timer !== undefined) {
			clearTimeout(timer);
		}
		const request = crypto.randomUUID();
		activeRequest = { request, token };
		setTitle(token.kind === 'reference' ? 'Worktree files and folders' : 'Skills and commands');
		setItems([]);
		setStatus('Loading…');
		setActiveIndex(0);
		setOpen(true);
		prompt.removeAttribute('aria-activedescendant');
		timer = setTimeout(() => {
			chat.postMessage({ type: 'completionSearch', request, kind: token.kind, query: token.query });
		}, token.query ? 70 : 0);
	}

	function openTrigger(kind: 'reference' | 'skill'): void {
		const prompt = props.getPromptEl();
		if (!prompt || pendingSelect || !isEnabled()) {
			return;
		}
		prompt.focus();
		dismissed = undefined;
		if (tokenAtCaret(prompt, dollarSkills())?.kind === kind) {
			update();
			return;
		}
		const start = prompt.selectionStart;
		const end = prompt.selectionEnd;
		const leading = start > 0 && !/\s/.test(prompt.value[start - 1]) ? ' ' : '';
		const trailing = end < prompt.value.length && !/\s/.test(prompt.value[end]) ? ' ' : '';
		replaceRange(start, end, leading + MARKERS[kind] + trailing);
		if (trailing) {
			const caret = start + leading.length + 1;
			prompt.setSelectionRange(caret, caret);
			update();
		}
	}

	function receive(message: HostMessage): boolean {
		if (message.type === 'completionResults') {
			if (activeRequest?.request === message.request) {
				const valid = Array.isArray(message.items) ? message.items.filter(validCompletionItem) : [];
				const empty = activeRequest.token.kind === 'reference'
					? 'No matching worktree paths'
					: 'No matching skills or commands';
				setItems(valid);
				setStatus(typeof message.error === 'string' ? message.error : valid.length ? '' : empty);
				setActiveIndex(0);
				const prompt = props.getPromptEl();
				if (prompt) {
					if (valid.length) {
						prompt.setAttribute('aria-activedescendant', 'chat-completion-list-0');
					} else {
						prompt.removeAttribute('aria-activedescendant');
					}
				}
			}
			return true;
		}
		if (message.type === 'completionSelected') {
			if (pendingSelect?.request === message.request) {
				const { token, draft } = pendingSelect;
				pendingSelect = undefined;
				chat.setCompletionPending(false);
				const prompt = props.getPromptEl();
				if (
					prompt
					&& typeof message.inserted === 'string'
					&& prompt.value === draft
					&& sameToken(token, tokenAtCaret(prompt, dollarSkills()))
				) {
					const removeExtraSpace = !message.inserted && draft[token.start - 1] === ' ' && draft[token.end] === ' ';
					replaceRange(token.start, token.end + Number(removeExtraSpace), message.inserted);
				} else {
					dismissed = token;
					update();
				}
			}
			return true;
		}
		return false;
	}

	function handleKeyDown(event: KeyboardEvent): boolean {
		if (event.isComposing || composing || event.keyCode === 229 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) {
			return false;
		}
		if (pendingSelect && event.key === 'Enter') {
			event.preventDefault();
			return true;
		}
		if (!activeRequest || !open()) {
			return false;
		}
		const currentItems = items();
		switch (event.key) {
			case 'Escape':
				dismissed = activeRequest.token;
				close();
				break;
			case 'ArrowDown':
			case 'ArrowUp': {
				if (!currentItems.length) {
					return false;
				}
				const delta = event.key === 'ArrowDown' ? 1 : -1;
				highlight((activeIndex() + delta + currentItems.length) % currentItems.length, true);
				break;
			}
			case 'Enter':
			case 'Tab': {
				const item = currentItems[activeIndex()];
				if (item) {
					choose(item);
					break;
				}
				if (event.key === 'Tab') {
					return false;
				}
				break;
			}
			default:
				return false;
		}
		event.preventDefault();
		return true;
	}

	onSettled(() => {
		chat.hooks.setCompletionHooks({
			receive,
			close,
			open: openTrigger,
		});

		props.onReady({
			handleKeyDown,
			handleInput: () => {
				dismissed = undefined;
				update();
			},
			handleBlur: close,
			handleCompositionStart: () => {
				composing = true;
				close();
			},
			handleCompositionEnd: () => {
				composing = false;
				update();
			},
		});

		const onSelectionChange = () => update();
		document.addEventListener('selectionchange', onSelectionChange);

		return () => {
			document.removeEventListener('selectionchange', onSelectionChange);
			if (timer !== undefined) {
				clearTimeout(timer);
			}
		};
	});

	return (
		<div class="chat-completion" hidden={!open()}>
			<div class="chat-completion-title">{title()}</div>
			<div
				id="chat-completion-list"
				ref={(el) => { listEl = el; }}
				class="chat-completion-list"
				role="listbox"
				aria-label={title()}
				hidden={items().length === 0}
			>
				<For each={items()} keyed={item => `${item.kind}:${item.id}`}>
					{(item, index) => (
						<div
							id={`chat-completion-list-${index()}`}
							class="chat-completion-item"
							role="option"
							aria-selected={activeIndex() === index() ? 'true' : 'false'}
							title={item().detail}
							onMouseMove={() => highlight(index(), false)}
							onMouseDown={(event) => event.preventDefault()}
							onClick={() => choose(item())}
						>
							<span class="chat-completion-icon" aria-hidden="true">
								{GLYPHS[item().kind]}
							</span>
							<span class="chat-completion-label">{item().label}</span>
							<Show when={item().detail && item().detail !== item().label}>
								<span class="chat-completion-detail">{item().detail}</span>
							</Show>
						</div>
					)}
				</For>
			</div>
			<div class="chat-completion-status" role="status" hidden={!status()}>
				{status()}
			</div>
		</div>
	);
}
