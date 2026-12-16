import { createEffect, createMemo, createSignal, For, onSettled, Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { AgentBrandIcon, CheckIcon, ChevronDownIcon } from '../icons';
import { useChat } from '../store/chatStore';
import type { AgentOption } from '../types';

function positionMenu(menu: HTMLDivElement | undefined): void {
	if (!menu || menu.hidden) {
		return;
	}
	menu.style.setProperty('--menu-shift', '0px');
	const rect = menu.getBoundingClientRect();
	const margin = 10;
	let shift = 0;
	if (rect.left < margin) {
		shift = margin - rect.left;
	} else if (rect.right > window.innerWidth - margin) {
		shift = window.innerWidth - margin - rect.right;
	}
	if (shift !== 0) {
		menu.style.setProperty('--menu-shift', `${Math.round(shift)}px`);
	}
}

export function AgentPicker(): JSX.Element {
	const chat = useChat();
	const [activeIndex, setActiveIndex] = createSignal(-1);

	let pickerEl: HTMLDivElement | undefined;
	let btnEl: HTMLButtonElement | undefined;
	let menuEl: HTMLDivElement | undefined;
	let listEl: HTMLDivElement | undefined;

	const options = createMemo<AgentOption[]>(() => chat.availableAgents());
	const currentId = createMemo(() => chat.activeAgentId());
	const currentLabel = createMemo(() => chat.activeAgentLabel());
	const hasConversation = createMemo(() => chat.hasConversation());
	const visible = createMemo(() => options().length > 1);
	const disabled = createMemo(() => !chat.canChooseAgent());

	function close(restoreFocus = false): void {
		const wasOpen = chat.openMenu() === 'agent';
		if (wasOpen) {
			chat.setOpenMenu(null);
		}
		setActiveIndex(-1);
		menuEl?.style.removeProperty('--menu-shift');
		if (restoreFocus && wasOpen) {
			btnEl?.focus();
		}
	}

	function toggle(): void {
		if (chat.openMenu() === 'agent') {
			close(true);
			return;
		}
		chat.hooks.closeCompletion();
		chat.setOpenMenu('agent');
		const idx = options().findIndex(item => item.id === currentId());
		setActiveIndex(idx >= 0 ? idx : 0);
		requestAnimationFrame(() => {
			positionMenu(menuEl);
			menuEl?.focus({ preventScroll: true });
		});
	}

	function handleKeyDown(event: KeyboardEvent): void {
		if (chat.openMenu() !== 'agent') return;
		if (event.key === 'Escape') {
			event.preventDefault();
			close(true);
			return;
		}
		const items = options();
		if (!items.length) return;
		const cur = activeIndex();
		if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
			event.preventDefault();
			const delta = event.key === 'ArrowDown' ? 1 : -1;
			const next = cur < 0 ? 0 : (cur + delta + items.length) % items.length;
			setActiveIndex(next);
			listEl?.querySelectorAll<HTMLButtonElement>('.picker-option')[next]?.focus();
		} else if (event.key === 'Enter' && cur >= 0 && cur < items.length) {
			event.preventDefault();
			chat.chooseAgent(items[cur].id);
		}
	}

	createEffect(
		() => ({ disabled: disabled(), open: chat.openMenu() }),
		({ disabled: isDisabled, open }) => {
			if (isDisabled && open === 'agent') {
				close(false);
			}
		},
	);

	onSettled(() => {
		const onPointerDown = (event: PointerEvent) => {
			if (chat.openMenu() !== 'agent') return;
			const target = event.target as Node | null;
			if (pickerEl?.contains(target)) return;
			close(false);
		};
		const onKeyDown = (event: KeyboardEvent) => {
			if (chat.openMenu() === 'agent' && event.key === 'Escape') {
				event.preventDefault();
				close(true);
			}
		};
		const onResize = () => {
			if (chat.openMenu() === 'agent') positionMenu(menuEl);
		};
		document.addEventListener('pointerdown', onPointerDown);
		document.addEventListener('keydown', onKeyDown);
		window.addEventListener('resize', onResize, { passive: true });
		return () => {
			document.removeEventListener('pointerdown', onPointerDown);
			document.removeEventListener('keydown', onKeyDown);
			window.removeEventListener('resize', onResize);
		};
	});

	return (
		<Show when={visible()}>
			<div class="picker" id="agent-picker" ref={(el) => { pickerEl = el; }}>
				<button
					id="agent"
					ref={(el) => { btnEl = el; }}
					class="ghost picker-trigger picker-agent-trigger"
					type="button"
					aria-haspopup="listbox"
					aria-expanded={chat.openMenu() === 'agent' ? 'true' : 'false'}
					aria-controls="agent-menu"
					aria-label="Choose agent"
					title={hasConversation() ? `${currentLabel()} — switch agent via /handoff` : `Agent: ${currentLabel()}`}
					disabled={disabled()}
					onClick={(event) => {
						event.stopPropagation();
						toggle();
					}}
				>
					<AgentBrandIcon agent={currentId()} />
					<span id="agent-label" class="picker-label">{currentLabel()}</span>
					<ChevronDownIcon />
				</button>
				<div
					id="agent-menu"
					ref={(el) => { menuEl = el; }}
					class="picker-menu picker-menu-compact"
					role="dialog"
					aria-label="Choose agent"
					tabindex={-1}
					hidden={chat.openMenu() !== 'agent'}
					onKeyDown={handleKeyDown}
				>
					<div class="picker-header">
						{hasConversation() ? 'Handoff to another agent' : 'Agent'}
					</div>
					<div
						id="agent-list"
						ref={(el) => { listEl = el; }}
						class="picker-list"
						role="listbox"
						aria-label="Agents"
					>
						<For each={options()} keyed={item => item.id}>
							{(item, index) => {
								const isSelected = createMemo(() => item().id === currentId());
								return (
									<button
										type="button"
										class="picker-option picker-option-compact"
										role="option"
										aria-selected={isSelected() ? 'true' : 'false'}
										data-value={item().id}
										data-highlighted={String(activeIndex() === index())}
										onPointerEnter={() => setActiveIndex(index())}
										onMouseDown={(event) => event.preventDefault()}
										onClick={() => chat.chooseAgent(item().id)}
									>
										<span class="picker-option-body">
											<span class="picker-option-title-row">
												<AgentBrandIcon agent={item().id} />
												<span class="picker-option-title">{item().label}</span>
												<Show when={hasConversation() && !isSelected()}>
													<span class="picker-badge">/handoff</span>
												</Show>
											</span>
										</span>
										<span class="picker-check-slot">
											<Show when={isSelected()}>
												<CheckIcon />
											</Show>
										</span>
									</button>
								);
							}}
						</For>
					</div>
				</div>
			</div>
		</Show>
	);
}
