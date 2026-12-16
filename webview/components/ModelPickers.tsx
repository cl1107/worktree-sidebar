import { createEffect, createMemo, createSignal, For, onSettled, Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { CheckIcon, ChevronDownIcon, SearchIcon, ThinkingIcon } from '../icons';
import { useChat } from '../store/chatStore';
import type { PickerOption } from '../types';
import { normalizeEffortTier } from '../utils';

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

export function ModelPickers(props: { disabled: boolean }): JSX.Element {
	const chat = useChat();
	const [modelQuery, setModelQuery] = createSignal('');
	const [activeIndex, setActiveIndex] = createSignal(-1);

	let modelPickerEl: HTMLDivElement | undefined;
	let effortPickerEl: HTMLDivElement | undefined;
	let modelBtnEl: HTMLButtonElement | undefined;
	let effortBtnEl: HTMLButtonElement | undefined;
	let modelMenuEl: HTMLDivElement | undefined;
	let effortMenuEl: HTMLDivElement | undefined;
	let modelSearchEl: HTMLInputElement | undefined;
	let modelListEl: HTMLDivElement | undefined;
	let effortListEl: HTMLDivElement | undefined;

	const picker = () => chat.pickerState();
	const pickerDisabled = createMemo(() => props.disabled || Boolean(picker().busy));

	const activeModel = createMemo(() => chat.displayedModel());
	const activeEffort = createMemo(() => chat.displayedEffort());

	const modelLabel = createMemo(() => activeModel()?.label ?? (picker().loading ? 'Loading…' : 'Model'));
	const modelTitle = createMemo(() => {
		const current = activeModel();
		return current ? `${current.label} (${current.value})` : 'Choose model';
	});

	const hasEfforts = createMemo(() => picker().efforts.length > 0);
	const effortHidden = createMemo(() => !hasEfforts() && !activeEffort());
	const effortText = createMemo(() => activeEffort()?.label ?? picker().efforts[0]?.label ?? '');
	const effortTier = createMemo(() => normalizeEffortTier(activeEffort()?.value ?? picker().efforts[0]?.value));
	const effortHeading = createMemo(() => picker().effortLabel || 'Reasoning effort');
	const effortTitle = createMemo(() => (effortText() ? `${effortHeading()}: ${effortText()}` : effortHeading()));

	const showModelSearch = createMemo(() => picker().models.length >= 7);

	const filteredModels = createMemo<PickerOption[]>(() => {
		const models = picker().models;
		const query = showModelSearch() ? modelQuery().trim().toLowerCase() : '';
		if (!query) {
			return models;
		}
		return models.filter(item =>
			item.label.toLowerCase().includes(query)
			|| item.value.toLowerCase().includes(query)
			|| (item.description ?? '').toLowerCase().includes(query),
		);
	});

	const modelEmptyText = createMemo(() => {
		if (picker().loading && !picker().models.length) {
			return 'Loading models…';
		}
		if (!filteredModels().length) {
			return picker().models.length ? 'No matching models' : 'No models available';
		}
		return '';
	});

	function closePickers(restoreFocus = false): void {
		const previous = chat.openMenu();
		if (previous === 'model' || previous === 'effort') {
			chat.setOpenMenu(null);
		}
		setActiveIndex(-1);
		modelMenuEl?.style.removeProperty('--menu-shift');
		effortMenuEl?.style.removeProperty('--menu-shift');
		if (restoreFocus) {
			if (previous === 'model') {
				modelBtnEl?.focus();
			} else if (previous === 'effort') {
				effortBtnEl?.focus();
			}
		}
	}

	function toggleMenu(kind: 'model' | 'effort'): void {
		if (chat.openMenu() === kind) {
			closePickers(true);
			return;
		}
		chat.hooks.closeCompletion();
		if (kind === 'model') {
			setModelQuery('');
			if (!picker().models.length && !picker().loading) {
				chat.postMessage({ type: 'loadModels' });
			}
			chat.setOpenMenu('model');
			const currentVal = activeModel()?.value;
			const idx = filteredModels().findIndex(item => item.value === currentVal);
			setActiveIndex(idx >= 0 ? idx : 0);
			requestAnimationFrame(() => {
				positionMenu(modelMenuEl);
				if (showModelSearch() && modelSearchEl) {
					modelSearchEl.focus();
				} else {
					modelMenuEl?.focus({ preventScroll: true });
				}
			});
		} else if (kind === 'effort' && hasEfforts()) {
			chat.setOpenMenu('effort');
			const currentVal = activeEffort()?.value;
			const idx = picker().efforts.findIndex(item => item.value === currentVal);
			setActiveIndex(idx >= 0 ? idx : 0);
			requestAnimationFrame(() => {
				positionMenu(effortMenuEl);
				effortMenuEl?.focus({ preventScroll: true });
			});
		}
	}

	function highlightOption(list: HTMLDivElement | undefined, index: number, scrollIntoView = false): void {
		const items = chat.openMenu() === 'model' ? filteredModels() : picker().efforts;
		if (!items.length) {
			setActiveIndex(-1);
			return;
		}
		const clamped = Math.max(0, Math.min(index, items.length - 1));
		setActiveIndex(clamped);
		if (scrollIntoView && list) {
			const option = list.querySelectorAll<HTMLButtonElement>('.picker-option')[clamped];
			option?.scrollIntoView({ block: 'nearest' });
		}
	}

	function handleMenuKeyDown(event: KeyboardEvent): void {
		const open = chat.openMenu();
		if (!open) {
			return;
		}
		if (event.key === 'Escape') {
			event.preventDefault();
			closePickers(true);
			return;
		}
		const list = open === 'model' ? modelListEl : effortListEl;
		const options = open === 'model' ? filteredModels() : picker().efforts;
		if (!options.length) {
			return;
		}
		const cur = activeIndex();
		if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
			event.preventDefault();
			const delta = event.key === 'ArrowDown' ? 1 : -1;
			const next = cur < 0 ? 0 : (cur + delta + options.length) % options.length;
			highlightOption(list, next, true);
			if (document.activeElement !== modelSearchEl) {
				list?.querySelectorAll<HTMLButtonElement>('.picker-option')[next]?.focus();
			}
		} else if (event.key === 'Home') {
			event.preventDefault();
			highlightOption(list, 0, true);
			if (document.activeElement !== modelSearchEl) {
				list?.querySelectorAll<HTMLButtonElement>('.picker-option')[0]?.focus();
			}
		} else if (event.key === 'End') {
			event.preventDefault();
			highlightOption(list, options.length - 1, true);
			if (document.activeElement !== modelSearchEl) {
				list?.querySelectorAll<HTMLButtonElement>('.picker-option')[options.length - 1]?.focus();
			}
		} else if (event.key === 'Enter' && cur >= 0 && cur < options.length) {
			event.preventDefault();
			const chosen = options[cur];
			if (open === 'model') {
				chat.chooseModel(chosen);
			} else {
				chat.chooseEffort(chosen);
			}
		}
	}

	// Close menu when disabled
	createEffect(
		() => ({ disabled: pickerDisabled(), open: chat.openMenu() }),
		({ disabled, open }) => {
			if (disabled && (open === 'model' || open === 'effort')) {
				closePickers(false);
			}
		},
	);

	// Reposition open menu when options change (e.g. models finished loading or search filtered)
	createEffect(
		() => ({ open: chat.openMenu(), modelsCount: filteredModels().length, effortsCount: picker().efforts.length }),
		({ open }) => {
			if (open === 'model') {
				requestAnimationFrame(() => positionMenu(modelMenuEl));
			} else if (open === 'effort') {
				requestAnimationFrame(() => positionMenu(effortMenuEl));
			}
		},
	);

	onSettled(() => {
		const onPointerDown = (event: PointerEvent) => {
			const open = chat.openMenu();
			if (open !== 'model' && open !== 'effort') {
				return;
			}
			const target = event.target as Node | null;
			if (modelPickerEl?.contains(target) || effortPickerEl?.contains(target)) {
				return;
			}
			closePickers(false);
		};
		const onKeyDown = (event: KeyboardEvent) => {
			const open = chat.openMenu();
			if ((open === 'model' || open === 'effort') && event.key === 'Escape') {
				event.preventDefault();
				closePickers(true);
			}
		};
		const onResize = () => {
			if (chat.openMenu() === 'model') {
				positionMenu(modelMenuEl);
			} else if (chat.openMenu() === 'effort') {
				positionMenu(effortMenuEl);
			}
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
		<>
			<div class="picker" id="model-picker" ref={(el) => { modelPickerEl = el; }}>
				<button
					id="model"
					ref={(el) => { modelBtnEl = el; }}
					class="ghost picker-trigger"
					type="button"
					aria-haspopup="listbox"
					aria-expanded={chat.openMenu() === 'model' ? 'true' : 'false'}
					aria-controls="model-menu"
					aria-label="Choose model"
					title={modelTitle()}
					disabled={pickerDisabled()}
					data-busy={String(Boolean(picker().busy))}
					onClick={(event) => {
						event.stopPropagation();
						toggleMenu('model');
					}}
				>
					<span id="model-label" class="picker-label">{modelLabel()}</span>
					<ChevronDownIcon />
				</button>
				<div
					id="model-menu"
					ref={(el) => { modelMenuEl = el; }}
					class="picker-menu"
					role="dialog"
					aria-label="Choose model"
					tabindex={-1}
					hidden={chat.openMenu() !== 'model'}
					onKeyDown={handleMenuKeyDown}
				>
					<div id="model-search-wrap" class="picker-search-wrap" hidden={!showModelSearch()}>
						<SearchIcon />
						<input
							id="model-search"
							ref={(el) => { modelSearchEl = el; }}
							class="picker-search"
							type="text"
							placeholder="Search models…"
							autocomplete="off"
							spellcheck={false}
							aria-label="Search models"
							value={modelQuery()}
							onInput={(event) => {
								setModelQuery(event.currentTarget.value);
								setActiveIndex(0);
							}}
						/>
					</div>
					<div
						id="model-list"
						ref={(el) => { modelListEl = el; }}
						class="picker-list"
						role="listbox"
						aria-label="Models"
						hidden={Boolean(modelEmptyText())}
					>
						<For each={filteredModels()} keyed={item => item.value}>
							{(item, index) => {
								const isSelected = createMemo(() => item().value === activeModel()?.value);
								return (
									<button
										type="button"
										class="picker-option"
										role="option"
										aria-selected={isSelected() ? 'true' : 'false'}
										data-value={item().value}
										data-highlighted={String(activeIndex() === index())}
										onPointerEnter={() => setActiveIndex(index())}
										onMouseDown={(event) => event.preventDefault()}
										onClick={() => chat.chooseModel(item())}
									>
										<span class="picker-option-body">
											<span class="picker-option-title-row">
												<span class="picker-option-title">{item().label}</span>
												<Show when={item().default}>
													<span class="picker-badge">Default</span>
												</Show>
											</span>
											<Show when={item().description}>
												{desc => <span class="picker-option-desc">{desc()}</span>}
											</Show>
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
					<div id="model-empty" class="picker-empty" hidden={!modelEmptyText()}>
						{modelEmptyText()}
					</div>
				</div>
			</div>

			<div class="picker" id="effort-picker" ref={(el) => { effortPickerEl = el; }} hidden={effortHidden()}>
				<button
					id="effort"
					ref={(el) => { effortBtnEl = el; }}
					class="ghost picker-trigger picker-effort-trigger"
					type="button"
					aria-haspopup="listbox"
					aria-expanded={chat.openMenu() === 'effort' ? 'true' : 'false'}
					aria-controls="effort-menu"
					aria-label={effortTitle()}
					title={effortTitle()}
					data-tier={effortTier()}
					disabled={pickerDisabled() || !hasEfforts()}
					onClick={(event) => {
						event.stopPropagation();
						toggleMenu('effort');
					}}
				>
					<ThinkingIcon />
					<span id="effort-label" class="picker-label">{effortText()}</span>
					<ChevronDownIcon />
				</button>
				<div
					id="effort-menu"
					ref={(el) => { effortMenuEl = el; }}
					class="picker-menu picker-menu-compact"
					role="dialog"
					aria-label="Choose reasoning effort"
					tabindex={-1}
					hidden={chat.openMenu() !== 'effort'}
					onKeyDown={handleMenuKeyDown}
				>
					<div id="effort-header" class="picker-header">{effortHeading()}</div>
					<div
						id="effort-list"
						ref={(el) => { effortListEl = el; }}
						class="picker-list"
						role="listbox"
						aria-label="Reasoning effort"
					>
						<For each={picker().efforts} keyed={item => item.value}>
							{(item, index) => {
								const isSelected = createMemo(() => item().value === activeEffort()?.value);
								const tier = createMemo(() => normalizeEffortTier(item().value));
								return (
									<button
										type="button"
										class="picker-option picker-option-compact"
										role="option"
										aria-selected={isSelected() ? 'true' : 'false'}
										data-value={item().value}
										data-highlighted={String(activeIndex() === index())}
										onPointerEnter={() => setActiveIndex(index())}
										onMouseDown={(event) => event.preventDefault()}
										onClick={() => chat.chooseEffort(item())}
									>
										<span class="picker-option-body">
											<span class="picker-option-title-row">
												<span class="effort-dot" data-tier={tier() || undefined} />
												<span class="picker-option-title">{item().label}</span>
												<Show when={item().default}>
													<span class="picker-badge">Default</span>
												</Show>
											</span>
											<Show when={item().description}>
												{desc => <span class="picker-option-desc">{desc()}</span>}
											</Show>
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
		</>
	);
}
