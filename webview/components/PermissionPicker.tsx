import { createEffect, createMemo, createSignal, For, onSettled, Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { CheckIcon, ChevronDownIcon, ShieldIcon } from '../icons';
import type { PermissionPickerState } from '../types';

type Props = {
	id: string;
	picker?: PermissionPickerState;
	disabled?: boolean;
	open: boolean;
	home?: boolean;
	fallbackLabel?: string;
	openMenu: () => void;
	closeMenu: () => void;
	choose: (mode: string, confirmed?: boolean) => void;
};

export function PermissionPicker(props: Props): JSX.Element {
	const options = () => props.picker?.options ?? [];
	const label = createMemo(() => options().find(option => option.value === props.picker?.selected)?.label ?? props.fallbackLabel ?? 'Permissions');
	const disabled = () => Boolean(props.disabled || props.picker?.busy || !options().length);
	const [pendingMode, setPendingMode] = createSignal<string | undefined>();
	const pendingOption = () => options().find(option => option.value === pendingMode());
	let container: HTMLDivElement | undefined;
	let trigger: HTMLButtonElement | undefined;
	let menu: HTMLDivElement | undefined;

	function close(restoreFocus = false): void {
		props.closeMenu();
		setPendingMode(undefined);
		menu?.style.removeProperty('--menu-shift');
		if (restoreFocus && trigger?.isConnected) trigger.focus();
	}

	function position(): void {
		if (props.home || !menu || menu.hidden) return;
		// Measure untransformed geometry so an opening animation or prior resize
		// never feeds the existing translation back into the next calculation.
		const parent = menu.offsetParent;
		if (!parent) return;
		const left = parent.getBoundingClientRect().left + menu.offsetLeft;
		const right = left + menu.offsetWidth;
		const margin = 8;
		const shift = left < margin ? margin - left :
			right > window.innerWidth - margin ? window.innerWidth - margin - right : 0;
		menu.style.setProperty('--menu-shift', `${Math.round(shift)}px`);
	}

	function focusCurrent(): void {
		requestAnimationFrame(() => {
			if (!props.open || menu?.hidden) return;
			position();
			const option = menu?.querySelector<HTMLElement>('[aria-selected="true"]')
				?? menu?.querySelector<HTMLElement>('[role="option"]');
			option?.focus({ preventScroll: true });
		});
	}

	function toggle(): void {
		if (props.open) {
			close(true);
		} else if (!disabled()) {
			props.openMenu();
			focusCurrent();
		}
	}

	function commit(mode: string, confirmed = false): void {
		const option = options().find(item => item.value === mode);
		if (!option || disabled() || (option.requiresConfirmation && !confirmed && mode !== props.picker?.selected)) return;
		close(true);
		if (mode !== props.picker?.selected) props.choose(mode, option.requiresConfirmation && confirmed ? true : undefined);
	}

	function select(mode: string): void {
		const option = options().find(item => item.value === mode);
		if (mode !== props.picker?.selected && option?.requiresConfirmation) {
			setPendingMode(mode);
			requestAnimationFrame(() => menu?.querySelector<HTMLButtonElement>('.permission-cancel')?.focus());
		} else {
			commit(mode);
		}
	}

	function cancelConfirmation(): void {
		setPendingMode(undefined);
		focusCurrent();
	}

	function handleKeys(event: KeyboardEvent): void {
		if (event.isComposing || event.keyCode === 229) return;
		if (event.key === 'Escape') {
			event.preventDefault();
			event.stopPropagation();
			if (pendingMode()) {
				cancelConfirmation();
			} else {
				close(true);
			}
			return;
		}
		if (pendingMode()) return;
		const entries = Array.from(menu?.querySelectorAll<HTMLButtonElement>('[role="option"]') ?? []);
		if (!entries.length) return;
		const index = entries.indexOf(event.target as HTMLButtonElement);
		let next: number;
		switch (event.key) {
			case 'ArrowDown': next = (index + 1) % entries.length; break;
			case 'ArrowUp': next = (index < 0 ? entries.length - 1 : index + entries.length - 1) % entries.length; break;
			case 'Home': next = 0; break;
			case 'End': next = entries.length - 1; break;
			default: return;
		}
		event.preventDefault();
		event.stopPropagation();
		entries[next]?.focus();
	}

	createEffect(
		() => ({ open: props.open, disabled: disabled(), options: options().length }),
		(state) => {
			if (!state.open) setPendingMode(undefined);
			else if (state.disabled || !state.options) close();
		},
	);

	onSettled(() => {
		const onOutside = (event: PointerEvent) => {
			if (props.open && !container?.contains(event.target as Node)) close();
		};
		const onEscape = (event: KeyboardEvent) => {
			// If an option just unmounted, focus can be on the document for one frame.
			if (props.open && event.key === 'Escape' && !event.defaultPrevented) handleKeys(event);
		};
		document.addEventListener('pointerdown', onOutside);
		document.addEventListener('keydown', onEscape);
		window.addEventListener('resize', position, { passive: true });
		return () => {
			document.removeEventListener('pointerdown', onOutside);
			document.removeEventListener('keydown', onEscape);
			window.removeEventListener('resize', position);
		};
	});

	return <Show when={options().length || props.fallbackLabel || props.home}>
		<div
			class="picker permission-picker"
			ref={el => { container = el; }}
			onFocusOut={event => {
				if (props.open && event.relatedTarget instanceof Node && !container?.contains(event.relatedTarget)) close();
			}}
		>
			<button
				id={props.id}
				type="button"
				ref={el => { trigger = el; }}
				class="ghost picker-trigger picker-permission-trigger"
				aria-label={`Permissions: ${label()}`}
				title={props.picker?.unavailableReason ?? (options().length ? `Permissions: ${label()}` : 'Permission choices are not available for this agent.')}
				aria-haspopup="dialog"
				aria-expanded={props.open ? 'true' : 'false'}
				aria-controls={`${props.id}-menu`}
				disabled={disabled()}
				onClick={toggle}
				onKeyDown={event => {
					if (!props.open && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
						event.preventDefault();
						toggle();
					} else if (props.open && event.key === 'Escape') {
						event.preventDefault();
						event.stopPropagation();
						close(true);
					}
				}}
			>
				<ShieldIcon />
				<span class="picker-label">{label()}</span>
				<ChevronDownIcon />
			</button>
			<div
				id={`${props.id}-menu`}
				ref={el => { menu = el; }}
				class={["picker-menu permission-menu", { "home-picker-menu": props.home }]}
				role="dialog"
				aria-label="Choose permissions"
				hidden={!props.open}
				onKeyDown={handleKeys}
			>
				<div class="picker-header">Permissions</div>
				<Show when={!pendingOption()} fallback={
					<div class="permission-confirm">
						<strong>Use {pendingOption()?.label}?</strong>
						<p>The agent may take actions without asking. Use this mode only in a worktree you trust.</p>
						<div class="permission-confirm-actions">
							<button type="button" class="ghost permission-cancel" onClick={cancelConfirmation}>Cancel</button>
							<button
								type="button"
								class="permission-confirm-button"
								onClick={() => {
									const mode = pendingMode();
									if (mode) commit(mode, true);
								}}
							>
								Confirm
							</button>
						</div>
					</div>
				}>
					<div class="picker-list" role="listbox" aria-label="Permission modes">
						<For each={options()} keyed={option => option.value}>
							{option => (
								<button
									type="button"
									class="picker-option"
									role="option"
									tabindex={-1}
									aria-selected={option().value === props.picker?.selected ? 'true' : 'false'}
									onClick={() => select(option().value)}
								>
									<span class="picker-option-body">
										<span class="picker-option-title">{option().label}</span>
										<Show when={option().description}>
											<span class="picker-option-desc">{option().description}</span>
										</Show>
									</span>
									<span class="picker-check-slot">
										<Show when={option().value === props.picker?.selected}><CheckIcon /></Show>
									</span>
								</button>
							)}
						</For>
					</div>
				</Show>
			</div>
		</div>
	</Show>;
}
